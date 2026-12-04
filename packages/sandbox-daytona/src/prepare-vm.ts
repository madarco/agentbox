/**
 * The `linux-vm` half of `agentbox prepare --provider daytona`.
 *
 * The container path builds its base with Daytona's declarative builder
 * (`Image.fromDockerfile` + layered seed commands). **That is not available for
 * VMs** — Daytona builds a VM snapshot only from a prebuilt registry image
 * (verified 2026-07-12: passing an `Image` with `sandboxClass: LINUX_VM` fails
 * with `build snapshot: rpc error: code = Unauthenticated`). So the VM bake is
 * shaped like Hetzner's and Vercel's instead — boot once, provision in-place,
 * snapshot the result:
 *
 *   1. `snapshot.create` a VM snapshot straight from the published GHCR box
 *      image (`ghcr.io/madarco/agentbox/box:sha-<docker-context-sha>`), which
 *      CI already builds and publishes. ~66s, vs ~7 min for a Dockerfile build.
 *   2. Boot one throwaway sandbox from it and, in-place:
 *        a. repair `sudo` (see below),
 *        b. seed the host's agent static config + the daytona CLAUDE.md overlay.
 *   3. Stop it and cold-snapshot it as the real base, then delete it.
 *
 * ## Why sudo needs repairing
 *
 * Converting the container image into a VM rootfs strips setuid bits: `sudo`
 * lands as mode 0755 and cannot escalate ("must be owned by uid 0 and have the
 * setuid bit set"). Only mount/umount/su keep theirs. That breaks the seed
 * (installing `/etc/claude-code/CLAUDE.md` needs root) and breaks the
 * passwordless sudo the in-box agent is told it has. `create({ user: 'root' })`
 * is not a way out — the sandbox then fails to start.
 *
 * The escape hatch is the docker socket, which the image already gives us:
 * dockerd runs at boot and `vscode` is in the `docker` group, so a privileged
 * container can write the host VM's filesystem. The repair persists into the
 * snapshot, so every box booted from this base has working sudo from the start.
 */
import { createHash } from 'node:crypto';
import type { BakeResourceEvent, CloudBackend, CloudHandle } from '@agentbox/core';
import type { Daytona } from '@daytona/sdk';
import { SandboxClass } from '@daytona/sdk';
import { seedAgentStaticIntoCloudBox } from '@agentbox/sandbox-cloud';
import {
  BOX_IMAGE_REGISTRY,
  registryRefForSha,
  renderPackageInstall,
  renderInstallRecipe,
  resolveAgentInstall,
  renderAgentSettingEnv,
  type AgentSettingsMap,
  resolveAgentSpec,
} from '@agentbox/sandbox-core';
import { waitForSnapshotActive } from './snapshot-wait.js';
import {
  DAYTONA_DEFAULT_RESOURCES,
  isResourceLimitError,
  sizeOverQuotaMessage,
} from './backend.js';

/**
 * Restore sudo's setuid bit (and quiet its hostname warning) from inside the
 * box, by borrowing root from the docker daemon. Exported for the unit test.
 *
 * `--privileged -v /:/host` is what lets an unprivileged `vscode` write a
 * root-owned file: the container runs as root and sees the VM's rootfs at
 * /host. This is not a privilege escalation we are introducing — `vscode` is
 * already in the `docker` group, which is root-equivalent by construction.
 */
export function buildSudoRepairCommand(): string {
  return (
    'docker run --rm --privileged -v /:/host alpine sh -c ' +
    `'chown root:root /host/usr/bin/sudo && chmod 4755 /host/usr/bin/sudo && ` +
    // sudo emits "unable to resolve host <name>" on every call when the box's
    // hostname has no /etc/hosts entry. Noisy, and it costs a DNS timeout.
    `grep -q "\\b$(cat /host/etc/hostname)\\b" /host/etc/hosts || ` +
    `echo "127.0.0.1 $(cat /host/etc/hostname)" >> /host/etc/hosts'`
  );
}

/** Poll until dockerd answers — it starts at boot, but not instantly. */
export function buildDockerWaitCommand(): string {
  return 'for i in $(seq 1 30); do docker info >/dev/null 2>&1 && exit 0; sleep 2; done; exit 1';
}

export interface VmBaseBakeOptions {
  client: Daytona;
  backend: CloudBackend;
  /** Region the VM snapshot is registered in — only us-east-1 has VM runners. */
  regionId: string;
  /** Final base-snapshot name, pinned into `box.imageDaytona`. */
  snapshotName: string;
  /** Raw docker build-context sha — names the published GHCR image. */
  dockerBaseSha: string;
  /** Registry override (`box.imageRegistry`); empty = the public default. */
  registry?: string;
  /**
   * Explicit base image (`box.daytonaVmBaseImage`), bypassing the
   * fingerprint-tagged lookup. The escape hatch for a build context with no
   * published image — chiefly a locally modified `Dockerfile.box`, i.e. anyone
   * developing on the monorepo, since a local `pnpm build` regenerates
   * `packages/ctl/dist/bin.cjs` and shifts the context sha off CI's.
   */
  baseImage?: string;
  resources?: { cpu: number; memory: number; disk: number };
  hostWorkspace?: string;
  /** Host path to the daytona `/etc/claude-code/CLAUDE.md` overlay. */
  claudeMdOverlay: string;
  onLog?: (line: string) => void;
  /** Resource ledger hook; the caller stamps the region. */
  onResource?: (event: BakeResourceEvent) => void;
}

/**
 * Thrown when the GHCR image the VM base must boot from doesn't exist for this
 * build context — a locally edited `Dockerfile.box`, or an npm Claude install
 * (CI publishes only the native variant). The caller degrades to the container
 * class rather than dead-ending the user.
 */
export class VmBaseImageUnavailableError extends Error {}

/** Does the registry actually have this tag? Anonymous HEAD — no docker needed. */
export async function ghcrTagExists(ref: string): Promise<boolean> {
  // ghcr.io/<owner>/<path>:<tag>
  const m = /^ghcr\.io\/(.+):([^:]+)$/.exec(ref);
  if (!m) return true; // non-GHCR registry: don't pretend to know; let the bake try.
  const [, repo, tag] = m;
  try {
    const tokenRes = await fetch(
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    );
    if (!tokenRes.ok) return false;
    const { token } = (await tokenRes.json()) as { token?: string };
    if (!token) return false;
    const res = await fetch(`https://ghcr.io/v2/${repo}/manifests/${tag}`, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: [
          'application/vnd.oci.image.index.v1+json',
          'application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.list.v2+json',
          'application/vnd.docker.distribution.manifest.v2+json',
        ].join(','),
      },
    });
    return res.ok;
  } catch {
    // Network trouble is not "the tag is missing" — let the bake surface the
    // real error rather than silently downgrading the user to a container.
    return true;
  }
}

/**
 * The image's declared environment (`ENV` in Dockerfile.box, plus PATH), read
 * from its config blob in the registry.
 *
 * A container inherits `ENV` from the image's *metadata*. A linux-vm does not:
 * the conversion turns the image into a rootfs, and metadata is not a file, so
 * every `ENV` silently disappears — `DISPLAY=:1` above all, which is why the
 * in-box browser died with "Missing X server or $DISPLAY" on a VM box while
 * working fine on docker and container-class daytona. (Same family as the
 * setuid-stripping the sudo repair works around.)
 *
 * Read rather than hardcoded: Dockerfile.box owns these values, and a copy here
 * would rot the first time someone adds an ENV. The config blob is a few hundred
 * bytes — no image pull.
 *
 * Returns null when the env can't be read (non-GHCR override, network trouble):
 * the caller warns and bakes anyway rather than failing the whole prepare.
 */
export async function fetchImageEnv(ref: string): Promise<string[] | null> {
  const m = /^ghcr\.io\/(.+):([^:]+)$/.exec(ref);
  if (!m) return null;
  const [, repo, tag] = m;
  const accept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(',');
  try {
    const tokenRes = await fetch(
      `https://ghcr.io/token?scope=repository:${repo}:pull&service=ghcr.io`,
    );
    if (!tokenRes.ok) return null;
    const { token } = (await tokenRes.json()) as { token?: string };
    if (!token) return null;
    const headers = { Authorization: `Bearer ${token}`, Accept: accept };

    const get = async (r: string): Promise<Record<string, unknown> | null> => {
      const res = await fetch(`https://ghcr.io/v2/${repo}/${r}`, { headers });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    };

    let manifest = await get(`manifests/${tag}`);
    // Multi-arch index -> pick the linux/amd64 child (Daytona is x86_64 only).
    const children = manifest?.manifests as
      | Array<{ digest: string; platform?: { os?: string; architecture?: string } }>
      | undefined;
    if (children) {
      const amd64 = children.find(
        (c) => c.platform?.os === 'linux' && c.platform.architecture === 'amd64',
      );
      if (!amd64) return null;
      manifest = await get(`manifests/${amd64.digest}`);
    }
    const configDigest = (manifest?.config as { digest?: string } | undefined)?.digest;
    if (!configDigest) return null;
    const config = await get(`blobs/${configDigest}`);
    const env = (config?.config as { Env?: unknown } | undefined)?.Env;
    if (!Array.isArray(env)) return null;
    return env.filter((e): e is string => typeof e === 'string' && e.includes('='));
  } catch {
    return null;
  }
}

/**
 * Put the image's `ENV` back on disk in the VM, where a rootfs can carry it.
 *
 * Two files, because two kinds of process need it and neither reads the other's:
 *   - `/etc/profile.d/` — login shells (the ssh attach, any `bash -lc`).
 *   - `/etc/environment` — PAM, and it's the conventional home for these.
 *
 * The values are also handed to `create` as sandbox env vars (see the backend),
 * which is what covers plain non-login `exec` — the path `agent-browser` runs on.
 */
export function buildEnvRestoreCommand(env: string[]): string {
  const shQuote = (v: string): string => `'${v.replace(/'/g, `'\\''`)}'`;
  const profile = env
    .map((e) => {
      const i = e.indexOf('=');
      return `export ${e.slice(0, i)}=${shQuote(e.slice(i + 1))}`;
    })
    .join('\n');
  const envFile = env.join('\n');
  const b64 = (s: string): string => Buffer.from(`${s}\n`, 'utf8').toString('base64');
  // base64 through a pipe: the values contain quotes and colons, and this command
  // is itself shipped through a shell.
  return (
    `printf %s '${b64(profile)}' | base64 -d | sudo tee /etc/profile.d/agentbox-image-env.sh >/dev/null && ` +
    `sudo chmod 644 /etc/profile.d/agentbox-image-env.sh && ` +
    `printf %s '${b64(envFile)}' | base64 -d | sudo tee -a /etc/environment >/dev/null`
  );
}

/** What a VM bake produced: the snapshot, and the image env it had to restore. */
export interface VmBaseBakeResult {
  snapshotName: string;
  /**
   * The image's `ENV`, recorded so `create` can also hand it to the sandbox.
   * The on-disk copy covers login shells; sandbox env vars cover the plain
   * non-login `exec` that `agent-browser` (and every other host-driven command)
   * runs on. Empty when the registry couldn't be read.
   */
  env: string[];
}

/** What a derived VM bake needs on top of an existing agentless base snapshot. */
export interface VmVariantBakeOptions {
  client: Daytona;
  backend: CloudBackend;
  /** The AGENTLESS base snapshot to boot. Already provisioned, sudo-repaired, env-restored. */
  baseSnapshot: string;
  /** Final variant-snapshot name stem; a `nonce()` is appended. */
  snapshotName: string;
  /** Agents to install, normalized and sorted. */
  agents: readonly string[];
  /** Each agent's declared settings — selects its recipe, not whether to install. */
  agentSettings?: AgentSettingsMap;
  onLog?: (line: string) => void;
  /** Resource ledger hook; the caller stamps the region. */
  onResource?: (event: BakeResourceEvent) => void;
}

/**
 * Bake a per-agent linux-vm snapshot on top of the agentless base.
 *
 * Deliberately much shorter than `bakeDaytonaVmBase`: the base already did the
 * expensive and fiddly parts (the ~2 GB image pull, the setuid `sudo` repair,
 * the image-ENV restore, the host static config), and all of that is in the
 * snapshot we boot. A variant adds one thing — the agent binary — from the same
 * `AGENT_SYNC_SPECS` recipes the docker derived layer, the hetzner derived
 * snapshot and `ensureAgentInstalled` use, so however an agent reaches a box it
 * is installed identically.
 *
 * Static agent config is NOT re-seeded here: the base carries all three agents'
 * config already (it is config, not credentials), so a variant inherits it and a
 * runtime-installed agent still finds its plugins.
 */
export async function bakeDaytonaVmVariant(
  opts: VmVariantBakeOptions,
): Promise<{ snapshotName: string }> {
  const log = opts.onLog ?? (() => {});
  log(`booting the agentless base '${opts.baseSnapshot}' to add ${opts.agents.join(', ')}…`);
  const sandbox = await opts.client.create({ snapshot: opts.baseSnapshot }, { timeout: 900 });
  opts.onResource?.({ type: 'created', resource: { kind: 'sandbox', id: sandbox.id } });
  const handle: CloudHandle = { sandboxId: sandbox.id, sandboxClass: 'linux-vm' };
  try {
    for (const id of opts.agents) {
      const spec = resolveAgentSpec(id);
      const install = resolveAgentInstall(spec.install, opts.agentSettings?.[spec.id]);
      log(`installing ${spec.id} into the derived snapshot…`);
      const steps: string[] = [];
      if (install.packages && install.packages.length > 0) {
        steps.push(`sudo sh -c ${shellSingleQuote(renderPackageInstall(install.packages))}`);
      }
      const settingEnv = renderAgentSettingEnv(opts.agentSettings?.[spec.id]);
      const recipe = settingEnv + renderInstallRecipe(install.recipe);
      // `runAs: 'box-user'` is load-bearing: the native installers write into
      // the INVOKING user's ~/.local/bin, so as root the binary lands in /root
      // and the box user never sees it. `exec` already runs as the box user, so
      // a box-user recipe needs no pivot — only a root one does.
      steps.push(install.runAs === 'root' ? `sudo sh -c ${shellSingleQuote(recipe)}` : recipe);
      if (install.postInstall) {
        steps.push(`sudo sh -c ${shellSingleQuote(settingEnv + install.postInstall)}`);
      }
      // Prove it landed on the BOX USER's PATH. An installer that exits 0
      // without producing a usable binary is a real failure mode, and finding
      // out here beats a box that attaches to a session that died instantly.
      steps.push(`command -v ${spec.binary} >/dev/null`);
      const res = await opts.backend.exec(handle, `set -e; ${steps.join('\n')}`);
      if (res.exitCode !== 0) {
        throw new Error(
          `daytona: installing ${spec.id} into the derived snapshot failed ` +
            `(exit ${String(res.exitCode)}): ${`${res.stdout}${res.stderr}`.trim().slice(-600)}`,
        );
      }
    }

    // Cold snapshot: filesystem only, and Daytona requires the sandbox STOPPED.
    // It does not stop for you.
    log('stopping the sandbox to capture a cold snapshot…');
    await sandbox.stop();
    // Never reuse a name — Daytona's delete is async and a recreated name can
    // report `active` yet fail to boot. Same rule as the base bake.
    const finalName = `${opts.snapshotName}-${nonce()}`;
    log(`capturing variant snapshot '${finalName}'…`);
    // Released by the caller once the snapshot is recorded in prepared state.
    opts.onResource?.({ type: 'created', resource: { kind: 'snapshot', id: finalName } });
    await sandbox._experimental_createSnapshot(finalName, 900);
    await waitForSnapshotActive(opts.client, finalName);
    log(`snapshot '${finalName}' is active`);
    return { snapshotName: finalName };
  } finally {
    try {
      await sandbox.delete(120);
      opts.onResource?.({ type: 'released', resource: { kind: 'sandbox', id: sandbox.id } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`warning: could not delete the temporary bake sandbox ${sandbox.id}: ${msg}`);
    }
  }
}

/** Wrap a shell snippet in single quotes for safe nesting inside `sudo sh -c`. */
function shellSingleQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * Bake the linux-vm base snapshot.
 */
export async function bakeDaytonaVmBase(opts: VmBaseBakeOptions): Promise<VmBaseBakeResult> {
  const log = opts.onLog ?? (() => {});
  let imageEnv: string[] = [];
  const override = opts.baseImage?.trim();
  const registry = opts.registry && opts.registry.length > 0 ? opts.registry : BOX_IMAGE_REGISTRY;
  const imageRef = override || registryRefForSha(opts.dockerBaseSha, registry);

  // An explicit override is the user's problem to get right — if it doesn't
  // exist, Daytona's own error is clearer than a guess from us, and silently
  // downgrading them to a container would ignore what they asked for.
  if (!override && !(await ghcrTagExists(imageRef))) {
    throw new VmBaseImageUnavailableError(
      `the linux-vm base needs a published box image, and '${imageRef}' isn't in the registry.`,
    );
  }
  if (override) log(`using box.daytonaVmBaseImage override: ${imageRef}`);

  // Tier 1: the plain box image as a VM snapshot. Content-addressed by the
  // docker sha, so a re-bake with different agent config reuses it (this is the
  // expensive step — it pulls a ~2 GB image). An overridden image gets its own
  // name so it can't collide with a fingerprint-derived one.
  const vmBaseStem = override
    ? `agentbox-vmbase-x${sha12(override)}`
    : `agentbox-vmbase-${opts.dockerBaseSha.slice(0, 12)}`;

  let vmBaseName = vmBaseStem;
  if (await snapshotIsActive(opts.client, vmBaseName)) {
    log(`reusing linux-vm base image snapshot '${vmBaseName}'`);
  } else {
    vmBaseName = await createVmBaseSnapshot(opts, vmBaseStem, imageRef, log);
  }

  // Tier 2: boot it, provision in-place, snapshot the result.
  log('booting a throwaway sandbox to seed the base…');
  let sandbox;
  try {
    sandbox = await opts.client.create({ snapshot: vmBaseName }, { timeout: 900 });
  } catch {
    // A snapshot recreated under a recently-deleted name reports `active` but
    // cannot boot ("Sandbox failed to start: internal error") — Daytona's delete
    // is async and racing it corrupts the new snapshot. Nothing distinguishes
    // this from a healthy snapshot until you try to boot it, so treat a boot
    // failure as "the base is poisoned", rebuild under a name that has never
    // existed, and retry once.
    log(`linux-vm base '${vmBaseName}' failed to boot; rebuilding it under a fresh name…`);
    await deleteSnapshotQuietly(opts.client, vmBaseName);
    vmBaseName = await createVmBaseSnapshot(opts, `${vmBaseStem}-${nonce()}`, imageRef, log);
    sandbox = await opts.client.create({ snapshot: vmBaseName }, { timeout: 900 });
  }
  opts.onResource?.({ type: 'created', resource: { kind: 'sandbox', id: sandbox.id } });
  const handle: CloudHandle = { sandboxId: sandbox.id, sandboxClass: 'linux-vm' };
  try {
    // These two run BEFORE the repair, so they must stay as root. `exec`
    // otherwise drops to the box user via `sudo -n -u vscode`, and sudo is
    // exactly what is broken here: the rootfs conversion left it non-setuid, so
    // it refuses to run at all — even for root — until the repair below. Asking
    // sudo to fix sudo would deadlock the bake.
    const asRoot = { user: 'root' } as const;
    const wait = await opts.backend.exec(handle, buildDockerWaitCommand(), asRoot);
    if (wait.exitCode !== 0) {
      throw new Error(
        'dockerd never came up in the VM base, so sudo cannot be repaired ' +
          '(the repair borrows root from the docker socket).',
      );
    }
    log('repairing sudo (the VM rootfs conversion strips setuid bits)…');
    const repair = await opts.backend.exec(handle, buildSudoRepairCommand(), asRoot);
    if (repair.exitCode !== 0) {
      throw new Error(
        `failed to restore sudo in the VM base (exit ${String(repair.exitCode)}): ` +
          `${repair.stdout}${repair.stderr}`,
      );
    }

    // The conversion drops the image's ENV along with the setuid bits. Put it
    // back on disk (needs the sudo we just repaired). Without it a VM box has no
    // DISPLAY, and the in-box browser dies with "Missing X server or $DISPLAY".
    imageEnv = (await fetchImageEnv(imageRef)) ?? [];
    if (imageEnv.length > 0) {
      log(
        `restoring the image's ${String(imageEnv.length)} env vars (the VM conversion drops them)…`,
      );
      const envFix = await opts.backend.exec(handle, buildEnvRestoreCommand(imageEnv));
      if (envFix.exitCode !== 0) {
        throw new Error(
          `failed to restore the image environment in the VM base (exit ${String(envFix.exitCode)}): ` +
            `${envFix.stdout}${envFix.stderr}`,
        );
      }
    } else {
      log(
        `warning: could not read the environment of '${imageRef}' from the registry — ` +
          `a VM box may come up without DISPLAY (no in-box browser).`,
      );
    }

    await seedAgentStaticIntoCloudBox(opts.backend, handle, {
      hostWorkspace: opts.hostWorkspace,
      claudeMdOverlay: opts.claudeMdOverlay,
      onLog: log,
    });

    // Cold snapshot: filesystem only, and Daytona requires the sandbox STOPPED.
    // It does not stop for you.
    log('stopping the sandbox to capture a cold snapshot…');
    await sandbox.stop();
    // Never reuse a name (see the boot-failure comment above): a re-bake gets a
    // fresh one and the snapshot it replaces is deleted afterwards. The name
    // doesn't need to be deterministic — prepared state records whatever we
    // pinned, and that's what the skip-rebuild check reads.
    const finalName = `${opts.snapshotName}-${nonce()}`;
    log(`capturing base snapshot '${finalName}'…`);
    opts.onResource?.({ type: 'created', resource: { kind: 'snapshot', id: finalName } });
    await sandbox._experimental_createSnapshot(finalName, 900);
    await waitForSnapshotActive(opts.client, finalName);
    log(`snapshot '${finalName}' is active`);
    return { snapshotName: finalName, env: imageEnv };
  } finally {
    // Always reap the throwaway — an orphan VM bills by the hour.
    try {
      await sandbox.delete(120);
      opts.onResource?.({ type: 'released', resource: { kind: 'sandbox', id: sandbox.id } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`warning: could not delete the temporary bake sandbox ${sandbox.id}: ${msg}`);
    }
  }
}

/** Stable 12-hex digest of an image ref, for a collision-free snapshot name. */
function sha12(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
}

/** Short, monotonic, never-reused token for a snapshot name. */
export function nonce(): string {
  return Math.floor(Date.now() / 1000).toString(36);
}

async function createVmBaseSnapshot(
  opts: VmBaseBakeOptions,
  name: string,
  imageRef: string,
  log: (line: string) => void,
): Promise<string> {
  // Always explicit: a snapshot with no `resources` gets Daytona's 1 vCPU /
  // 1 GiB / 3 GiB default, and the box image does not fit in 3 GiB — the build
  // dies mid-pull with a bare "internal error".
  const resources = opts.resources ?? { ...DAYTONA_DEFAULT_RESOURCES };
  log(`creating linux-vm base image snapshot '${name}' from ${imageRef}…`);
  try {
    await opts.client.snapshot.create(
      {
        name,
        image: imageRef,
        sandboxClass: SandboxClass.LINUX_VM,
        regionId: opts.regionId,
        resources,
      },
      { onLogs: (c: string) => log(String(c).split('\n').filter(Boolean).join(' ')) },
    );
  } catch (err) {
    if (isRegionNotFound(err)) {
      throw new Error(vmRegionUnavailableMessage(opts.regionId));
    }
    if (isResourceLimitError(err)) {
      throw new Error(sizeOverQuotaMessage(resources, err));
    }
    throw err;
  }
  return name;
}

/**
 * Daytona's "region not found" for the region the linux-vm class requires.
 *
 * `us-east-1` is a *dedicated* region, so it exists only for organizations that
 * have one provisioned — every other account sees just the shared `us`/`eu`.
 * The raw SDK error is a bare `DaytonaNotFoundError` with a stack, which reads
 * as "AgentBox is broken" rather than "this class needs a region your org does
 * not have".
 *
 * Match on the two words, NOT on `Region <id> not found`: the API returns the id
 * for some regions and a bare `Region not found` for others (both observed on
 * 2026-08-29, same SDK, different keys), so pinning the id let the bare form
 * fall through to the stack trace this exists to replace. `region` + `not found`
 * together still can't collide with the neighbouring `Snapshot not found`.
 */
export function isRegionNotFound(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bregion\b/i.test(msg) && /\bnot found\b/i.test(msg);
}

/**
 * Name the real constraint, and do NOT dress the container class up as the fix.
 *
 * `box.daytonaClass=container` is the only other value, but container sandboxes
 * support neither snapshots nor base images, so a user sent down that path gets
 * a Daytona that cannot bake or checkpoint — a worse dead end than this error,
 * reached one long bake later. The honest answer is that this provider needs an
 * organization with a VM region.
 *
 * `curl -H "Authorization: Bearer $DAYTONA_API_KEY" https://app.daytona.io/api/regions`
 * is the check for what an account actually has; the SDK exposes no region API,
 * so we point at the endpoint rather than guessing.
 */
export function vmRegionUnavailableMessage(regionId: string): string {
  return (
    `your Daytona organization has no '${regionId}' region, and linux-vm boxes run only there.\n` +
    `  A VM region is *dedicated* — it is not enabled for every account — so a key from an\n` +
    `  organization with only the shared 'us'/'eu' regions cannot bake a Daytona base at all.\n` +
    `  Check what yours has:\n` +
    `    curl -H "Authorization: Bearer $DAYTONA_API_KEY" https://app.daytona.io/api/regions\n` +
    `  Use an API key from an organization that has a VM region (or ask Daytona to enable one). If\n` +
    `  Daytona has since added a VM region for your org, name it with\n` +
    `  \`agentbox config set box.daytonaRegion <id>\`.`
  );
}

async function snapshotIsActive(client: Daytona, name: string): Promise<boolean> {
  try {
    const snap = await client.snapshot.get(name);
    return snap?.state === 'active';
  } catch {
    return false;
  }
}

/** Best-effort delete — used to reap a superseded or poisoned snapshot. */
export async function deleteSnapshotQuietly(client: Daytona, name: string): Promise<void> {
  try {
    const snap = await client.snapshot.get(name);
    await client.snapshot.delete(snap);
  } catch {
    /* already gone, or never existed */
  }
}
