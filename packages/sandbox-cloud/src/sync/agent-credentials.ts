/**
 * Cloud-provider **credentials volume** management — the per-create half of
 * the agent state split. The other half (static config: plugins, skills,
 * settings, marketplaces, codex `config.toml`, opencode `config/`) is
 * layered into the published Daytona snapshot at
 * `agentbox prepare --provider daytona` time via the documented
 * `daytona.snapshot.create({ name, image })` API + `Image.fromDockerfile(...)
 * .addLocalFile(...).runCommands(...)` (see
 * `packages/sandbox-daytona/src/prepare.ts`).
 *
 * What lives here is the runtime side: credentials (`.credentials.json` for
 * claude, `auth.json` for codex/opencode) live on a single per-org
 * `agentbox-credentials` Daytona volume, mounted three times via `subpath`
 * at `/home/vscode/.agentbox-creds/{claude,codex,opencode}/`. Symlinks
 * baked into the box image route the agent-expected paths
 * (`~/.claude/.credentials.json` etc.) through to the volume.
 *
 * `seedAgentVolumesIfFresh` runs at every create on a backend with a volume
 * primitive (`ensureVolume`): it probes the per-agent marker file in the
 * credentials volume and uploads a tiny credentials-only tarball when
 * missing. Re-seeding is **explicit only** — vanilla create never
 * overwrites credentials it already finds; `force: true` refreshes after a
 * host re-auth. No built-in backend has volumes since Daytona v2 (a box
 * with a volume cannot pause there); they all upload per create.
 */

import type { AccountEnvAuthority } from '../agent-env-file.js';
import {
  accountEnvClears,
  accountEnvPolicy,
  accountSuppressKeys,
  AGENT_SYNC_SPECS,
  credentialIdentityMatch,
  readAccountSecret,
  applyAccountEnv,
  clearAccountCredential,
  ensureAgentInstalled,
  readAccounts,
  stageSingleFileTarball,
  STATE_DIR,
  extractCredentials,
  isRealAgentCredential,
  pushCredentialToBox,
  readCredentialBackup,
  resolveAgentSpec,
  runDockerCredentialRefresh,
  shouldAcceptCredentialBlob,
  shouldAcceptCredentialUpdate,
  credentialIdentityMismatch,
  writeCredentialBackup,
  SEED_MARKER,
  type StageResult,
} from '@agentbox/sandbox-core';
import {
  accountCloudSubpath,
  accountSecretPath,
  namedAccounts,
  DEFAULT_ACCOUNT_ID,
  findAccount,
  isDefaultAccount,
  type AgentId,
  type CloudBackend,
  type CloudHandle,
  type CloudVolumeMount,
  type SyncTransport,
} from '@agentbox/core';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { agentCloudModule } from './agent-cloud-module.js';
import { createCloudSyncTransport } from './sync-transport.js';

/** Identifier for one of the three agents we sync into cloud sandboxes. */
export type CloudAgentKind = AgentId;

/**
 * The unprivileged user every cloud box runs its agent as. All the box images /
 * snapshots bake `/home/vscode`, so credentials must land owned by this user.
 * Passed to `backend.exec({ user })` so the extract runs as vscode without an
 * in-box `sudo` (which the docker image doesn't grant — see `seedCredentialsOne`).
 */
const CLOUD_BOX_USER = 'vscode';

/**
 * Single per-org volume that holds all three agents' credentials. Mounted
 * three times via `subpath` so each agent's tokens get their own dir without
 * the volumes-API churn of registering three separate volumes.
 */
const CREDENTIALS_VOLUME = 'agentbox-credentials';

/**
 * Per-agent metadata, DERIVED from the registry row rather than hand-listed.
 *
 * This was a hardcoded three-row table, and every consumer below does
 * `agentSpecs().filter(...)` — so an agent that was not one of those three got
 * no credentials mount, no static mount and no seed, silently. `CloudAgentKind`
 * is `AgentId`, which is an open string, so that included both a newly shipped
 * agent and any installed from a package.
 *
 * All three fields are already on the spec, exactly:
 *   staticMountPath      == staticPaths[0].boxDir
 *   credentialsMountPath == credential.cloudMountPath
 *   credentialsSubpath   == credential.cloudSubpath
 *
 * The staging closures are the genuinely per-agent part and come from the
 * agent's own cloud module. An agent with no module still gets its mounts — it
 * simply has nothing to seed into them, which is the right answer for one whose
 * config is purely declarative.
 */
interface AgentSpec {
  kind: CloudAgentKind;
  /** Where stage*Static tarballs extract (sandbox FS, snapshot-captured). */
  staticMountPath: string;
  /**
   * Where the credentials-volume subpath gets mounted at runtime, or undefined
   * when the agent declares no `credential`. Both fields move together: a mount
   * is a reserved slot in a volume shared by the whole org, and an agent with no
   * host-side credential would never have anything to put in it.
   */
  credentialsMountPath?: string;
  /** Subdir of the shared credentials volume for this agent. */
  credentialsSubpath?: string;
  stageStatic?: (opts: { hostWorkspace?: string }) => Promise<StageResult>;
  stageCredentials?: () => Promise<StageResult>;
}

function agentSpecs(): AgentSpec[] {
  const out: AgentSpec[] = [];
  for (const spec of AGENT_SYNC_SPECS) {
    const boxDir = spec.staticPaths[0]?.boxDir;
    // An agent with no static path has nothing to mount here at all.
    if (!boxDir) continue;
    const mod = agentCloudModule(spec.id);
    out.push({
      kind: spec.id,
      staticMountPath: boxDir,
      ...(spec.credential
        ? {
            credentialsMountPath: spec.credential.cloudMountPath,
            credentialsSubpath: spec.credential.cloudSubpath,
          }
        : {}),
      ...(mod?.stageStatic ? { stageStatic: (o) => mod.stageStatic!(o) } : {}),
      ...(mod?.stageCredentials ? { stageCredentials: () => mod.stageCredentials!() } : {}),
    });
  }
  return out;
}

/** Result of `ensureAgentVolumesForCloud` — pass `.mounts` straight into `provision({ volumes })`. */
export interface EnsureAgentVolumesResult {
  /** Volume mounts ready for `CloudProvisionRequest.volumes`. */
  mounts: CloudVolumeMount[];
  /**
   * Env vars to merge into the sandbox env at provision time. The `boxRunEnv`
   * each selected agent declares (OpenCode: `OPENCODE_CONFIG_DIR` so the in-box
   * opencode reads its config from the snapshot-baked `config/` subdir of its
   * data dir, plus `XDG_STATE_HOME`) and any forwarded provider API keys present
   * in the host env.
   */
  env: Record<string, string>;
  /**
   * Agents we successfully reserved credentials mounts for. Pass back into
   * `seedAgentVolumesIfFresh` so it doesn't redo the kind list.
   */
  agents: CloudAgentKind[];
}

/**
 * Reserve the shared `agentbox-credentials` volume and return three subpath
 * mounts ready to thread into `CloudProvisionRequest.volumes`. Backends that
 * don't implement `ensureVolume` get an empty mount list (and a one-line log)
 * — the in-box agents fall back to interactive login.
 *
 * Idempotent: every call is a fast lookup for the already-created volume.
 * Safe to call on every `create`.
 */
/**
 * Whether a box of this sandbox class can actually USE a mounted volume.
 *
 * Daytona's `linux-vm` accepts a volume mount and even echoes it back in the
 * sandbox DTO — the path simply never appears in the guest. So the provision-time
 * reservation and the credential seed must answer this the same way; when they
 * disagreed, a VM box reserved no volume and then seeded as though it had one.
 *
 * One definition, used by both, so they cannot drift apart again.
 */
export function cloudVolumesUsable(sandboxClass: string | undefined): boolean {
  return sandboxClass !== 'linux-vm';
}

export async function ensureAgentVolumesForCloud(
  backend: CloudBackend,
  opts: {
    onLog?: (line: string) => void;
    volumesUsable?: boolean;
    /**
     * Which agents this box is FOR. When set, only these get a credential
     * mount, a forwarded env key, or a seed — so a `agentbox claude` cloud box
     * carries no codex/opencode tokens. Absent = every agent, the historical
     * behaviour, so an un-migrated caller keeps working.
     *
     * This is the single narrowing point: the returned `agents` feeds
     * `seedAgentVolumesIfFresh` and `makeCloudSync({ agents })`, both of which
     * already filter on it.
     */
    agents?: readonly string[];
    /**
     * Named LLM account per agent (llm-accounts Phase 3). Such an agent mounts
     * its account's SIBLING subpath (`accountCloudSubpath`) and its forwarded
     * env follows the account.
     */
    accounts?: Readonly<Record<string, string>>;
  } = {},
): Promise<EnsureAgentVolumesResult> {
  const log = opts.onLog ?? (() => {});
  const wanted = opts.agents ? new Set<string>(opts.agents) : undefined;
  const accounts = opts.accounts ?? {};
  const all = agentSpecs();
  const specs = wanted ? all.filter((s) => wanted.has(s.kind)) : all;
  const allAgents = specs.map((s) => s.kind);
  // `volumesUsable: false` means the backend has a volume API but this
  // particular sandbox shape can't use it. Daytona's linux-vm class *accepts* a
  // volume mount and even echoes it back in the sandbox DTO — the path just
  // never appears in the guest. Silently mounting nothing would leave the agent
  // credential-less with no diagnostic, so route these boxes down the same
  // per-create upload path hetzner/vercel/e2b already use.
  if (opts.volumesUsable === false) {
    log(
      `cloud backend '${backend.name}' cannot mount volumes for this sandbox class — agent credentials seeded per-create only`,
    );
    return { mounts: [], env: await buildForwardedEnv(allAgents, accounts), agents: allAgents };
  }
  if (typeof backend.ensureVolume !== 'function') {
    // Non-volume backends (e2b, vercel, hetzner) still get credentials seeded
    // per-create — `seedAgentVolumesIfFresh` falls back to a direct upload+
    // extract into the box-baked `~/.agentbox-creds/<agent>/` dirs. The mounts
    // list stays empty (nothing to persist across boxes) but the agent list is
    // populated so the seed actually runs.
    log(
      `cloud backend '${backend.name}' has no volume primitive — agent credentials seeded per-create only`,
    );
    return { mounts: [], env: await buildForwardedEnv(allAgents, accounts), agents: allAgents };
  }

  let volumeId: string;
  try {
    const ensured = await backend.ensureVolume(CREDENTIALS_VOLUME);
    volumeId = ensured.volumeId;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`ensureVolume(${CREDENTIALS_VOLUME}) failed (skipping credentials seed): ${msg}`);
    return { mounts: [], env: await buildForwardedEnv([], accounts), agents: [] };
  }

  // `flatMap`, not `map`: an agent with no declared credential gets no mount at
  // all rather than a mount at `undefined`. Nor does one whose credential lives
  // in its config dir itself (antigravity): the mount would hide that dir and
  // collect its static config into the org-wide volume. Its seed still extracts
  // the token in place, on the box's own disk.
  const mounts: CloudVolumeMount[] = specs.flatMap((spec) =>
    spec.credentialsMountPath !== undefined &&
    spec.credentialsSubpath !== undefined &&
    spec.credentialsMountPath !== spec.staticMountPath
      ? [
          {
            volumeId,
            mountPath: spec.credentialsMountPath,
            // A named account's own sibling subpath: never the default's, and
            // never nested inside it (a default box mounts all of `claude/`).
            subpath: accountCloudSubpath(
              spec.credentialsSubpath,
              accounts[spec.kind] ?? DEFAULT_ACCOUNT_ID,
            ),
          },
        ]
      : [],
  );
  return { mounts, env: await buildForwardedEnv(allAgents, accounts), agents: allAgents };
}

/**
 * The run-env the selected agents declare (`boxRunEnv`), merged.
 *
 * PER AGENT, not the union of all of them: a claude-only box has no business
 * being told where OpenCode keeps its config.
 *
 * Read from the registry rather than restated. This used to hardcode
 * `OPENCODE_CONFIG_DIR` alone and silently omit `XDG_STATE_HOME`, which the
 * docker provider did set — so a cloud box kept OpenCode's `model.json` outside
 * the dir the snapshot captures and lost the selected model across a resume.
 */
export function buildCloudBoxRunEnv(agents: readonly CloudAgentKind[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const agent of agents) Object.assign(env, resolveAgentSpec(agent).boxRunEnv);
  return env;
}

/**
 * The account keys a cloud box's env file sets or unsets over the sandbox env:
 * each agent on a named account gets its token (a pasted account) and loses
 * the other `accountEnv` keys. An agent on its default account adds nothing,
 * unless it was switched there (hub settings 3c, `switched`): the sandbox env
 * may still hold the token it was created with, so its account keys become
 * what the host forwards now (`forwarded`) and the rest are unset.
 */
export async function cloudAccountAuthority(
  agents: readonly string[] | undefined,
  accounts: Readonly<Record<string, string>> = {},
  opts: { switched?: readonly string[]; forwarded?: Readonly<Record<string, string>> } = {},
): Promise<AccountEnvAuthority> {
  const out: AccountEnvAuthority = { set: {}, unset: [] };
  const unset = (k: string): void => {
    if (!out.unset.includes(k)) out.unset.push(k);
  };
  const named = new Set<string>();
  for (const [agent, account] of Object.entries(accounts)) {
    if (agents && !agents.includes(agent)) continue;
    if (!account || isDefaultAccount(account)) continue;
    named.add(agent);
    const policy = await accountEnvPolicy(resolveAgentSpec(agent), account);
    Object.assign(out.set, policy.inject);
    for (const k of accountEnvClears(policy)) unset(k);
  }
  for (const agent of opts.switched ?? []) {
    if (named.has(agent) || (agents && !agents.includes(agent))) continue;
    for (const k of Object.values(resolveAgentSpec(agent).accountEnv ?? {})) {
      if (typeof k !== 'string' || k in out.set) continue;
      const v = opts.forwarded?.[k];
      if (v) out.set[k] = v;
      else unset(k);
    }
  }
  return out;
}

/**
 * The full env a box's agents run with: run-env, the host's forwarded keys and
 * any named account's own auth. The same map create hands `provision`, rebuilt
 * from the box record (`agents`, `accounts`) wherever a box is woken, since a
 * VPS only gets it through the 0600 agent env file. Absent `agents` = every
 * agent, as for a pre-selection box.
 */
export async function buildCloudAgentEnv(
  agents: readonly string[] | undefined,
  accounts: Readonly<Record<string, string>> = {},
): Promise<Record<string, string>> {
  const wanted = agents ? new Set<string>(agents) : undefined;
  const kinds = agentSpecs()
    .filter((s) => !wanted || wanted.has(s.kind))
    .map((s) => s.kind);
  return buildForwardedEnv(kinds, accounts);
}

async function buildForwardedEnv(
  agents: CloudAgentKind[],
  accounts: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  const env: Record<string, string> = buildCloudBoxRunEnv(agents);
  // Forward provider API keys from the host process env into the sandbox.
  // For agents authenticated via env-var (ANTHROPIC_API_KEY etc.) rather
  // than a stored auth file, this is the only way the in-box agent finds
  // its credentials. Mirrors the Docker provider's per-agent forwarding.
  //
  // PER AGENT, not the union: an env-var login is a credential like any other,
  // so a claude-only box must not inherit the host's OPENAI_API_KEY. Unioning
  // all three here would quietly undo the file-and-mount isolation for exactly
  // the agents that authenticate this way.
  const forwardedKeys = new Set<string>(
    agents.flatMap((a) => resolveAgentSpec(a).forwardedEnvKeys),
  );
  for (const k of forwardedKeys) {
    const v = process.env[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  // A named account gets exactly its own auth: the host's keys for that agent
  // are dropped (llm-accounts Phase 3). A pasted account's token is NOT added
  // here: this map becomes the sandbox's create env, which the provider's
  // console and API show. The token reaches the agent only through the 0600
  // agent env file (`cloudAccountAuthority` → `writeCloudAgentEnvFile`), which
  // every launcher sources.
  let out = env;
  for (const agent of agents) {
    const account = accounts[agent];
    if (!account || isDefaultAccount(account)) continue;
    out = applyAccountEnv(out, {
      inject: {},
      suppress: accountSuppressKeys(resolveAgentSpec(agent)),
    });
  }
  return out;
}

export interface SeedAgentVolumesOptions {
  /** Which agents to consider seeding. Defaults to all three. */
  agents?: CloudAgentKind[];
  /**
   * The host-absolute workspace path being mounted at `/workspace` inside
   * the box. Currently unused by the credentials-only seed (no `_claude.json`
   * involved), but kept on the interface for symmetry with the bake step
   * and forward compat with future credential-side rewrites.
   */
  hostWorkspace?: string;
  /**
   * When true, ignore the in-volume seed marker and re-upload. Used by the
   * host-login flow. Default: false
   * (vanilla create never overwrites a seeded volume).
   */
  force?: boolean;
  onLog?: (line: string) => void;
  /** Named LLM account per agent: its secret is staged instead of the legacy backup. */
  accounts?: Readonly<Record<string, string>>;
}

/**
 * For each enabled agent: probe the credentials-subpath
 * `<credentialsMountPath>/.agentbox-seeded-at` marker via `backend.exec`. If
 * absent (or `force: true`), stage a credentials-only tarball, upload via
 * `backend.uploadFile`, extract inside the sandbox into the credentials
 * mount.
 *
 * Idempotent and safe to call on every `create`. Warnings from staging (e.g.
 * codex Keychain landmine) are forwarded via `onLog`. The payload is a
 * single small file per agent, so the FUSE-volume pathology that plagues
 * the static seed is irrelevant here.
 */
export async function seedAgentVolumesIfFresh(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: SeedAgentVolumesOptions = {},
): Promise<void> {
  const log = opts.onLog ?? (() => {});
  const all = agentSpecs();
  const wanted = new Set<CloudAgentKind>(opts.agents ?? all.map((s) => s.kind));
  const specs = await Promise.all(
    all.filter((s) => wanted.has(s.kind)).map((s) => withAccountStager(s, opts.accounts, log)),
  );
  // Best-effort per agent: one agent's seed failure (transient SDK error,
  // missing host creds for that agent) must never sink `agentbox create`.
  // Matches the prior vercel/hetzner custom pushers, which caught + warned.
  // The in-box agent then falls back to interactive login.
  await Promise.allSettled(
    specs.map((spec) =>
      seedCredentialsOne(backend, handle, spec, opts).catch((err) => {
        log(
          `${spec.kind}: credentials seed failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
        );
      }),
    ),
  );
}

/**
 * Force the agent static-config home dirs (`~/.codex`, `~/.claude`,
 * `~/.local/share/opencode`) to be owned by `vscode` on the live box.
 *
 * Why this exists: the agent runs as `vscode`, but a cloud base template can
 * bake these dirs with the wrong owner (E2B's base image ships a `node` user,
 * and the root `npm install -g @openai/codex` step has been observed leaving
 * `~/.codex` as `node:node`). Once we stopped seeding Codex's `state_*.sqlite`
 * index, Codex *creates* it at startup — which fails with EACCES when the dir
 * isn't vscode-writable. A cheap, idempotent chown at create time fixes
 * existing prepared templates without forcing a re-bake.
 *
 * Best-effort: `chown` is rejected on Daytona's S3-backed FUSE volumes, so the
 * command tolerates failure. `chown -R` does not dereference symlinks, so the
 * baked `~/.codex/auth.json -> ~/.agentbox-creds/codex/auth.json` credential
 * symlink (and its peers) are unaffected.
 */
export async function ensureAgentHomeDirsOwned(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: { onLog?: (line: string) => void; agents?: readonly string[] } = {},
): Promise<void> {
  const log = opts.onLog ?? (() => {});
  const wanted = opts.agents ? new Set<string>(opts.agents) : undefined;
  const all = agentSpecs();
  const specs = wanted ? all.filter((s) => wanted.has(s.kind)) : all;
  if (specs.length === 0) return;
  const paths = specs.map((s) => s.staticMountPath).join(' ');
  try {
    await backend.exec(handle, `sudo -n chown -R vscode:vscode ${paths} 2>/dev/null || true`);
  } catch (err) {
    log(
      `agent home-dir ownership normalize failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Refresh the host-side credential backups (`~/.agentbox/{claude,codex,opencode}-credentials.json`)
 * from the live docker shared volumes BEFORE cloud creates seed from them.
 *
 * Why this exists: `agentbox create --provider <cloud>` reads the host backups
 * to seed cloud boxes, but only the docker create path keeps them current. Without
 * this refresh, cloud creates push whatever access token the docker volume last
 * extracted — often expired by the time the user actually attaches → in-box
 * `claude` says "401 Invalid authentication credentials" even though the box's
 * `.credentials.json` is present.
 *
 * The docker round-trip itself lives behind the `@agentbox/sandbox-core`
 * `credential-refresh` seam (Step 12), so this cloud path never imports docker
 * machinery: the CLI installs `dockerCredentialRefresh` at startup, and a
 * docker-free host runs a no-op (the seed uses the existing backup). Best-effort
 * throughout — the seed proceeds regardless.
 */
export async function refreshAgentCredentialsBackup(
  opts: {
    onLog?: (line: string) => void;
  } = {},
): Promise<void> {
  await runDockerCredentialRefresh({ onLog: opts.onLog });
}

async function seedCredentialsOne(
  backend: CloudBackend,
  handle: CloudHandle,
  spec: AgentSpec,
  opts: SeedAgentVolumesOptions,
): Promise<void> {
  const log = opts.onLog ?? (() => {});

  // No declared credential at all: no mount was reserved and there is no
  // host-side blob, so there is nothing to probe or seed. Checked before the
  // stager so the box is never touched on this agent's behalf.
  const credentialsMountPath = spec.credentialsMountPath;
  if (credentialsMountPath === undefined) return;

  // Before anything touches the box: an agent whose cloud module supplies no
  // credential stager has nothing to send, so probing its marker would be a
  // round-trip for a seed that cannot happen. Its MOUNTS still exist, so an
  // in-box interactive login lands in the right place — which is the point of
  // deriving the agent list from the registry rather than a hardcoded three.
  if (!spec.stageCredentials) {
    log(`${spec.kind}: no host credential stager; mounting only`);
    return;
  }

  // Non-volume backends (e2b, vercel, hetzner) have an ephemeral per-box FS:
  // the `.agentbox-seeded-at` marker can't survive across boxes, and the host
  // tokens are renewable, so we just push fresh every create. Volume backends
  // (daytona) keep the marker-based idempotency so they don't re-upload into
  // a volume already carrying credentials from a previous box.
  //
  // "Has a volume API" is NOT the same question as "this box has a volume":
  // Daytona's linux-vm has the API and no mount, and answering the capability
  // question sent VM boxes down the volume branch — which extracts as root with
  // no `--no-same-owner` and then `cp -r`, landing root:root 0600 credentials
  // the box user cannot read.
  const hasVolume =
    typeof backend.ensureVolume === 'function' && cloudVolumesUsable(handle.sandboxClass);

  if (hasVolume && !opts.force) {
    const probe = await backend.exec(handle, `test -f ${credentialsMountPath}/${SEED_MARKER}`);
    if (probe.exitCode === 0) {
      // A NAMED login's subpath was seeded by an earlier box and may hold an
      // older login than the store (a re-login since, a refresh from another
      // provider). Reconcile newest-wins with the account's own copy instead of
      // trusting the marker; the default keeps the marker (its fan-out and the
      // wake reconcile cover it).
      const account = opts.accounts?.[spec.kind];
      if (account && !isDefaultAccount(account)) {
        const plan = await accountReconcilePlan({ [spec.kind]: account });
        if (plan.backups[spec.kind]) {
          await reconcileAgentCredentials(backend, handle, {
            agents: [spec.kind],
            backups: plan.backups,
            accountBackups: true,
            onLog: (l) => log(`${spec.kind}: ${l}`),
          });
          log(
            `${spec.kind}: account '${account}' already seeded — reconciled with its stored login`,
          );
          return;
        }
      }
      log(`${spec.kind}: credentials already seeded — mounting only`);
      return;
    }
  }

  log(`${spec.kind}: staging host credentials`);
  const staged = await spec.stageCredentials();
  for (const w of staged.warnings) log(w);
  try {
    if (staged.tarballPath === null) {
      log(`${spec.kind}: no credentials to seed`);
      return;
    }

    let tarSize = 0;
    try {
      const { statSync } = await import('node:fs');
      tarSize = statSync(staged.tarballPath).size;
    } catch {
      /* best-effort */
    }
    const sizeKB = (tarSize / 1024).toFixed(1);
    log(`${spec.kind}: uploading ${sizeKB} KB credentials tarball`);
    const t0 = Date.now();
    const remoteTar = `/tmp/agentbox-${spec.kind}-creds.tar.gz`;
    try {
      await backend.uploadFile(handle, staged.tarballPath, remoteTar);
    } catch (err) {
      // Match the per-agent best-effort the old vercel/hetzner pushers had:
      // a single agent's upload failure (transient SDK error, network blip)
      // must not sink `agentbox create`. Log and fall through; the in-box
      // agent then falls back to interactive login.
      const msg =
        `${spec.kind}: credentials upload failed (${err instanceof Error ? err.message : String(err)}); ` +
        `agent falls back to interactive login`;
      log(msg);
      return;
    }
    const upDt = ((Date.now() - t0) / 1000).toFixed(1);
    log(`${spec.kind}: upload done in ${upDt}s`);

    const extractCmd = hasVolume
      ? // Daytona volumes are S3-backed FUSE and reject chmod/utime. The
        // credentials payload is one small file, so we extract straight into
        // the mount with `cp` (not tar — tar would chmod the parent dir during
        // delayed-set-stat and abort with EPERM). Two-step: tar into a local-fs
        // staging dir, then cp the file across. Marker tracks idempotency.
        (() => {
          const stageDir = `/tmp/agentbox-creds-stage-${spec.kind}`;
          return (
            `set -e; ` +
            `rm -rf ${stageDir}; ` +
            `mkdir -p ${stageDir}; ` +
            `tar -xzf ${remoteTar} -C ${stageDir}; ` +
            `cp -r ${stageDir}/. ${credentialsMountPath}/; ` +
            `rm -rf ${stageDir}; ` +
            `date -u +%FT%TZ > ${credentialsMountPath}/${SEED_MARKER}; ` +
            `rm -f ${remoteTar}`
          );
        })()
      : // Ephemeral FS: extract straight into the box-baked `~/.agentbox-creds/
        // <agent>/` dir, running the extract AS the box user via `backend.exec`'s
        // `user` option — NOT an in-shell `sudo -u vscode`. Every non-volume
        // backend resolves `user: vscode` through its own mechanism (docker `-u`,
        // ssh-as-vscode, vercel/e2b SDK), so the files land vscode-owned WITHOUT
        // relying on an in-box passwordless-sudo policy. That distinction matters:
        // the shared docker image (remote-docker) does NOT grant vscode sudo, so
        // an in-shell `sudo -u vscode` fails there ("user vscode is not allowed to
        // execute … as vscode"), leaving the box credential-less. The
        // `--no-same-permissions --no-same-owner -m` flags mirror what
        // vercel/hetzner did in their old custom pushers.
        `set -e; ` +
        `mkdir -p ${credentialsMountPath}; ` +
        `tar -xzf ${remoteTar} -C ${credentialsMountPath} --no-same-permissions --no-same-owner -m; ` +
        `rm -f ${remoteTar}`;
    const extract = hasVolume
      ? await backend.exec(handle, extractCmd)
      : await backend.exec(handle, extractCmd, { user: CLOUD_BOX_USER });
    if (extract.exitCode !== 0) {
      const msg =
        `${spec.kind}: credentials extract failed (exit ${String(extract.exitCode)}); ` +
        `agent falls back to interactive login. ` +
        `stdout: ${extract.stdout.slice(-200)} stderr: ${extract.stderr.slice(-200)}`;
      log(msg);
      return;
    }
    log(`${spec.kind}: credentials seeded`);
  } finally {
    await staged.cleanup();
  }
}

/**
 * Spec for a single agent — for callers that need the mount path or volume
 * name outside the create flow.
 */
export function agentSpecsForCloud(): Array<{
  kind: CloudAgentKind;
  staticMountPath: string;
  /** Absent for an agent that declares no `credential` — it gets no mount. */
  credentialsMountPath?: string;
  credentialsSubpath?: string;
}> {
  return agentSpecs().map((s) => ({
    kind: s.kind,
    staticMountPath: s.staticMountPath,
    ...(s.credentialsMountPath !== undefined
      ? { credentialsMountPath: s.credentialsMountPath }
      : {}),
    ...(s.credentialsSubpath !== undefined ? { credentialsSubpath: s.credentialsSubpath } : {}),
  }));
}

/**
 * Put the box's agents on PATH, installing any the snapshot doesn't carry.
 *
 * Cloud bases are agentless and only SOME agent sets have a derived snapshot
 * baked, so a box can legitimately boot without its agent — and the failure is
 * silent and confusing: tmux launches `claude`, the binary isn't there, the
 * session dies immediately, and attach reports `no server running on
 * /tmp/tmux-1000/default`. Installing here turns that into either a working box
 * or a loud, specific install error.
 *
 * Runs BEFORE credential seeding: each agent's `install.postInstall` creates
 * `~/.agentbox-creds/<agent>/` and the symlinks the seeded credential lands on.
 * A box booted from a matching derived snapshot pays one `command -v` probe.
 */
export async function ensureAgentsInstalledForCloud(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: {
    agents?: readonly string[];
    onLog?: (line: string) => void;
    /** Named LLM account per agent: an install seeds that account's login, never the default's. */
    accounts?: Readonly<Record<string, string>>;
  } = {},
): Promise<void> {
  const agents = opts.agents ?? [];
  if (agents.length === 0) return;
  const transport = createCloudSyncTransport({ backend, handle });
  for (const agent of agents) {
    const account = opts.accounts?.[agent];
    await ensureAgentInstalled(transport, agent, {
      ...(opts.onLog ? { onProgress: opts.onLog } : {}),
      ...(account && !isDefaultAccount(account) ? { account } : {}),
    });
  }
}

/**
 * A pasted-kind account's box must hold no login file at all — a checkpoint or
 * an earlier install can have carried the owner's — or the agent would use it
 * instead of the account's token. So must a box on a named LOGIN whose stored
 * secret is missing or not a real login: nothing was seeded over the file a
 * checkpoint carried (an agent whose login lives on the box disk, antigravity),
 * and the agent would run on that login under the account's name. Idempotent;
 * runs after the credential seed.
 */
export async function clearPastedAccountCredentials(
  backend: CloudBackend,
  handle: CloudHandle,
  accounts: Readonly<Record<string, string>> | undefined,
): Promise<string[]> {
  const cleared: string[] = [];
  const named = namedAccounts(accounts) ?? {};
  if (Object.keys(named).length === 0) return cleared;
  const file = await readAccounts();
  const transport = createCloudSyncTransport({ backend, handle });
  for (const [agent, account] of Object.entries(named)) {
    const spec = resolveAgentSpec(agent);
    if (findAccount(file, spec.id, account)?.kind === 'login') {
      const secret = await readAccountSecret(spec.id, account).catch(() => null);
      if (secret !== null && isRealAgentCredential(spec.id, secret)) continue;
    }
    await clearAccountCredential(transport, spec);
    cleared.push(agent);
  }
  return cleared;
}

/**
 * Extract the agent login credentials from a running cloud box back to the
 * host backups under `~/.agentbox/`, so the next box (seeded by the cloud
 * push) inherits the login. The cloud analogue of docker's
 * `syncClaudeCredentials` extract direction, generalized to codex/opencode —
 * cloud has no shared volume, so a login captured inside a box would otherwise
 * be lost on destroy.
 *
 * Thin wrapper: the provider-neutral `extractCredentials` concern
 * (`@agentbox/sandbox-core`) does the box→host work against the
 * `SyncTransport.readText` seam (registry-driven box paths + host backups + the
 * `isRealAgentCredential` guard); this just injects the `CloudSyncTransport`.
 * `CloudSyncTransport.readText` is `cat <path> 2>/dev/null` with `noRetry`,
 * byte-identical to the extract this used to inline. Best-effort per agent
 * (never throws). Returns the list of agents whose backup was updated.
 */
export async function extractCloudAgentCredentials(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: {
    onLog?: (line: string) => void;
    /** Override host backup paths per agent (tests). Defaults to the ~/.agentbox constants. */
    backups?: Partial<Record<CloudAgentKind, string>>;
    /** Agents on a named account: their login is never extracted over the default's. */
    skip?: readonly string[];
  } = {},
): Promise<CloudAgentKind[]> {
  const transport = createCloudSyncTransport({ backend, handle });
  return extractCredentials(transport, {
    onLog: opts.onLog,
    backups: opts.backups,
    ...(opts.skip ? { skip: opts.skip } : {}),
  });
}

/**
 * Reconcile a just-woken cloud box's agent credentials with the host backups.
 * A resumed box carries whatever blobs it had at pause — if another box
 * rotated the claude refresh token meanwhile, the resumed copy is dead
 * (claude's OAuth refresh invalidates every other copy).
 *
 * Per agent, per the fan-out ordering rules (`shouldAcceptCredentialUpdate`):
 *  - claude: `expiresAt` decides both directions — host newer → push into the
 *    box; box newer (it refreshed right before pause and the fan-out missed
 *    it) → capture to the host backup (the box's own ctl watcher re-posts on
 *    daemon start, which fans it out to the rest of the fleet);
 *  - codex/opencode: host-wins on resume (the box was frozen, so the host
 *    backup is at least as fresh) — push when the content differs;
 *  - a missing host backup is captured from a real box blob for any agent.
 *
 * Best-effort per agent: a reconcile failure never fails resume/start.
 */
export async function reconcileAgentCredentials(
  backend: CloudBackend,
  handle: CloudHandle,
  opts: ReconcileAgentCredentialsOptions = {},
): Promise<void> {
  return reconcileAgentCredentialsViaTransport(createCloudSyncTransport({ backend, handle }), opts);
}

export interface ReconcileAgentCredentialsOptions {
  onLog?: (line: string) => void;
  /** Override host backup paths per agent (tests). Defaults to the registry `hostBackup`. */
  backups?: Partial<Record<CloudAgentKind, string>>;
  /**
   * `backups` are NAMED accounts' secrets (`accountReconcilePlan`): a box
   * login that is the default login is then never stored as an account's.
   */
  accountBackups?: boolean;
  /** Override the DEFAULT login's backup path per agent, for that check (tests). */
  defaultBackups?: Partial<Record<CloudAgentKind, string>>;
  /**
   * Which agents this box is FOR. Absent = all, the historical behaviour.
   *
   * Load-bearing on the RESUME path: this runs on every start, so without the
   * filter a claude-only box re-acquires codex and opencode credentials the
   * first time it resumes, silently undoing the create-time isolation.
   */
  agents?: readonly string[];
}

/** Transport-seam core of {@link reconcileAgentCredentials} (unit-testable). */
export async function reconcileAgentCredentialsViaTransport(
  transport: SyncTransport,
  opts: ReconcileAgentCredentialsOptions = {},
): Promise<void> {
  const log = opts.onLog ?? (() => {});
  const wanted = opts.agents ? new Set<string>(opts.agents) : undefined;
  for (const spec of AGENT_SYNC_SPECS) {
    if (wanted && !wanted.has(spec.id)) continue;
    // No host-side credential to reconcile in either direction.
    if (!spec.credential) continue;
    const backupPath = opts.backups?.[spec.id];
    try {
      const hostText = await readCredentialBackup(spec.id, { backupPath });
      const boxText = await transport.readText(spec.credential.boxAbsPath);
      const hostReal = hostText !== null && isRealAgentCredential(spec.id, hostText);
      const boxReal =
        boxText !== null && boxText.length > 0 && isRealAgentCredential(spec.id, boxText);
      if (!hostReal && !boxReal) continue;
      if (!hostReal && boxReal) {
        // A named account with no login of its own must not adopt the
        // DEFAULT login a checkpoint carried into the box under its name.
        if (opts.accountBackups === true && backupPath !== undefined) {
          const defaultText = await readCredentialBackup(spec.id, {
            backupPath: opts.defaultBackups?.[spec.id],
          }).catch(() => null);
          if (
            defaultText !== null &&
            credentialIdentityMatch(spec, boxText, defaultText) === true
          ) {
            log(
              `box holds the default ${spec.id} login, not its account's; not stored as the account's`,
            );
            continue;
          }
        }
        await writeCredentialBackup(spec.id, boxText, { backupPath });
        log(`captured ${spec.id} credential from box (no host backup)`);
        continue;
      }
      // The box holds another login than its account's. It never replaces the
      // account's copy. When the account's copy is the newer one, the account
      // changed while the box was down (a switch, or a re-login of the account),
      // so it goes in. Otherwise a person signed a newer login in inside the
      // box, which it keeps.
      if (boxReal && hostReal && credentialIdentityMismatch(spec.id, boxText, hostText)) {
        if (
          shouldAcceptCredentialBlob(spec.credential.freshness?.jsonPath, hostText, boxText).accept
        ) {
          await pushCredentialToBox(transport, spec.id, hostText);
          log(`box held another ${spec.id} login; put its account's newer one in`);
        } else {
          log(`box holds another, newer ${spec.id} login than its account's; left as it is`);
        }
        continue;
      }
      // Box->host capture needs an ORDERING to be safe, or a resumed box's
      // older blob overwrites a newer host backup. Gated on the agent declaring
      // one (`credential.freshness`) rather than on it being claude — the same
      // rule `shouldAcceptCredentialUpdate` applies, so the two cannot disagree.
      if (
        boxReal &&
        spec.credential.freshness !== undefined &&
        shouldAcceptCredentialUpdate(spec.id, boxText, hostText).accept
      ) {
        await writeCredentialBackup(spec.id, boxText, { backupPath });
        log(`captured newer ${spec.id} credential from box`);
        continue;
      }
      if (!boxReal || shouldAcceptCredentialUpdate(spec.id, hostText!, boxText).accept) {
        await pushCredentialToBox(transport, spec.id, hostText!);
        log(`refreshed ${spec.id} credential in box from host backup`);
      }
    } catch (err) {
      log(
        `WARN: ${spec.id} credential reconcile failed (${err instanceof Error ? err.message : String(err)}) — skipping`,
      );
    }
  }
}

/**
 * The spec to seed for an agent on a NAMED account: stage the account's own
 * secret (a `login`), or nothing at all (a pasted kind authenticates by env, so
 * its credential slot must stay empty). The default account keeps the agent's
 * own stager — today's legacy backup.
 */
async function withAccountStager(
  spec: AgentSpec,
  accounts: Readonly<Record<string, string>> | undefined,
  log: (line: string) => void,
): Promise<AgentSpec> {
  const account = accounts?.[spec.kind];
  if (!account || isDefaultAccount(account)) return spec;
  const registry = resolveAgentSpec(spec.kind);
  const cred = registry.credential;
  const row = findAccount(await readAccounts(), registry.id, account);
  if (!cred || row?.kind !== 'login') {
    log(`${spec.kind}: account '${account}' authenticates by env; no credential file to seed`);
    const rest: AgentSpec = { ...spec };
    delete rest.stageCredentials;
    return rest;
  }
  const secret = accountSecretPath(registry, account, STATE_DIR);
  const own = agentCloudModule(spec.kind)?.stageAccountCredentials;
  return {
    ...spec,
    // The agent's own stager decides even when the secret is missing: it may
    // still have files to send (antigravity's onboarding state).
    stageCredentials: () =>
      own && secret
        ? own(secret)
        : secret && existsSync(secret)
          ? stageSingleFileTarball(`${spec.kind}-acct-creds`, secret, cred.boxRelPath)
          : Promise.resolve({ tarballPath: null, cleanup: () => Promise.resolve(), warnings: [] }),
  };
}

/**
 * How a box's named accounts change the newest-wins reconcile (llm-accounts
 * Phase 4): a named LOGIN reconciles against its account's own secret (both
 * directions, like the default), and a pasted kind is left out entirely — its
 * secret is a token, never a login file to place or read back.
 */
export async function accountReconcilePlan(
  accounts: Readonly<Record<string, string>> | undefined,
): Promise<{ backups: Record<string, string>; skip: string[] }> {
  const backups: Record<string, string> = {};
  const skip: string[] = [];
  const named = namedAccounts(accounts) ?? {};
  if (Object.keys(named).length === 0) return { backups, skip };
  const file = await readAccounts().catch(() => null);
  for (const [agent, account] of Object.entries(named)) {
    // Per agent and never throwing: one odd record (an agent since removed, a
    // store that cannot be read) must not stop the DEFAULT agents' reconcile.
    try {
      const spec = resolveAgentSpec(agent);
      const path = accountSecretPath(spec, account, STATE_DIR);
      if (file && path && findAccount(file, spec.id, account)?.kind === 'login') {
        // A first capture may create the account dir: owner-only, like the store's.
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        backups[agent] = path;
      } else {
        skip.push(agent);
      }
    } catch {
      skip.push(agent);
    }
  }
  return { backups, skip };
}
