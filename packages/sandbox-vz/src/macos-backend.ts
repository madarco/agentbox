/**
 * The vz-macos `CloudBackend`: one macOS VM per box, owned by its agentbox-vz helper, cloned from
 * the base `prepare --provider vz-macos` baked (plan §6). Everything a running box does (exec,
 * files, forwards, attach, pause, state, destroy) is the Linux vz backend's, over the same
 * per-box key and ControlMaster; what differs is here:
 *
 * - provision: `clonefile` the base's disk and `aux.img`, copy its `hardware-model`, and leave out
 *   `machine-id` and `mac` so the helper mints new ones (a clone then boots with its own serial
 *   number and hardware UUID). The box key and host name reach the guest on a seed disk its
 *   `agentbox-seed` LaunchDaemon reads.
 * - every boot takes one of the Mac's two macOS slots, counted across boxes under a lock
 *   (macos-slots.ts).
 * - stop is `shutdown -h` over SSH: VZ's stop request does not stop a macOS guest.
 * - no in-box Portless and no `find -printf` (BSD userland).
 * - optionally the host's Xcode, shared read-only and mounted at every boot (macos-xcode.ts).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CloudBackend,
  CloudFileEntry,
  CloudHandle,
  CloudProvisionRequest,
} from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import { loadGlobalConfigValues } from '@agentbox/config';
import { looksLikeOwnBaseName, staleBasePinWarning } from '@agentbox/sandbox-cloud';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import { isSandboxId, makeVzBackend, newSandboxId, parseVzSize, VZ_USER } from './backend.js';
import { readHelperLogTail, type HelperClient } from './helper-client.js';
import {
  currentMacosBase,
  readMacosPreparedState,
  type PreparedVzMacosBase,
} from './macos-prepared-state.js';
import { writeMacosSeedIso, type MacosSeedFiles } from './macos-seed.js';
import { macosNovncAuthPatchCommand } from './macos-novnc.js';
import { macosSlotHolders, VZ_MACOS_ID_PREFIX, withMacosSlot } from './macos-slots.js';
import { macosPaths } from './macos.js';
import {
  guestXcodeSetupScript,
  readHostXcodeLicence,
  resolveHostXcode,
  xcodeShare,
  type XcodeLicence,
} from './macos-xcode.js';
import { macosCleanScript } from './macos-clean.js';
import { vzBoxDir, vzBoxesDir, vzHome } from './paths.js';
import { defaultVzDeps, type VzDeps } from './transport.js';
import { writeVmConfig } from './vm-config.js';

export const VZ_MACOS_DEFAULT_CPUS = 4;
export const VZ_MACOS_DEFAULT_MEMORY_GB = 8;
/** The install's sparse disk; a box keeps its base's size (APFS does not grow into a longer file). */
export const VZ_MACOS_DISK_GB = 64;
/** What `VZMacOSRestoreImage` asks for at least (26B131: 2 CPUs, 4 GB). */
const MIN_CPUS = 2;
const MIN_MEMORY_GB = 4;
const SCAFFOLDING_FALLBACK_IMAGE = 'agentbox/box:dev';
const HELPER_READY_MS = 120_000;
const IP_WAIT_MS = 120_000;
const SSH_WAIT_MS = 240_000;
const BOX_META = 'box.json';
const XCODE_SETUP_MS = 15 * 60_000;
const LICENCE_NOTED = 'macos-licence-noted';
export const VZ_MACOS_LICENCE_NOTE =
  "vz-macos: Apple's macOS licence allows macOS VMs for development and testing on your own Mac, two at a time. AgentBox never shares or hosts them.";

/** Plan §6.1: the licence binds the user, so the first macOS create says so, once. */
async function noteLicenceOnce(home: string, log: (line: string) => void): Promise<void> {
  const marker = join(vzHome(home), LICENCE_NOTED);
  if (existsSync(marker)) return;
  log(VZ_MACOS_LICENCE_NOTE);
  await writeFile(marker, `${new Date().toISOString()}\n`, { mode: 0o600 }).catch(() => undefined);
}

/** Which base a create boots: our own, whatever name pins it, or a clear refusal. */
export function resolveMacosBase(
  req: Pick<CloudProvisionRequest, 'image' | 'snapshot' | 'onLog'>,
  base: PreparedVzMacosBase | null,
): PreparedVzMacosBase {
  if (req.snapshot) {
    throw new UserFacingError(
      `vz-macos: checkpoint '${req.snapshot}' cannot be restored: vz-macos boxes have no checkpoints yet. ` +
        'Create the box without --snapshot (or unset box.defaultCheckpointVzMacos).',
    );
  }
  if (!base) {
    throw new UserFacingError(
      'no vz-macos base found on this Mac. Run `agentbox prepare --provider vz-macos` first (it ' +
        "downloads Apple's macOS restore image, about 25 GB, installs it and bakes the base, " +
        'about 15 minutes after the download).',
    );
  }
  const ref = req.image?.trim() ?? '';
  if (ref === '' || ref === SCAFFOLDING_FALLBACK_IMAGE || ref === base.description) return base;
  if (looksLikeOwnBaseName(ref)) {
    req.onLog?.(
      staleBasePinWarning({
        provider: 'vz-macos',
        configKey: 'box.imageVzMacos',
        pinned: ref,
        current: base.description,
      }),
    );
    return base;
  }
  throw new UserFacingError(
    `vz-macos: image '${ref}' is not a vz-macos base. Unset box.imageVzMacos / --image to boot the ` +
      `prepared base (${base.description}).`,
  );
}

/** `--size <cpus>x<memGB>`, at least what macOS needs. */
export function parseVzMacosSize(size: string | undefined): { cpus: number; memoryGB: number } {
  const s = size?.trim() ?? '';
  if (s === '') return { cpus: VZ_MACOS_DEFAULT_CPUS, memoryGB: VZ_MACOS_DEFAULT_MEMORY_GB };
  if (/x.*x/i.test(s)) {
    throw new UserFacingError(
      `vz-macos: size '${s}' is <cpus>x<memGB>; the disk is the prepared base's (${String(VZ_MACOS_DISK_GB)} GB)`,
    );
  }
  const { cpus, memoryGB } = parseVzSize(s);
  const r = { cpus, memoryGB };
  if (r.cpus < MIN_CPUS || r.memoryGB < MIN_MEMORY_GB) {
    throw new UserFacingError(
      `vz-macos: size '${s}' is below what macOS needs (${String(MIN_CPUS)} vCPUs, ${String(MIN_MEMORY_GB)} GB)`,
    );
  }
  return r;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface VzMacosBackendOptions {
  deps?: VzDeps;
  /** Writes the seed disk; tests replace it (it shells out to `hdiutil`). */
  writeSeed?: (isoPath: string, files: MacosSeedFiles) => Promise<void>;
  /** `box.vzMacosXcode` from the GLOBAL config (a project config must not share host folders). */
  configuredXcode?: () => Promise<string | undefined>;
  /** `box.vzMacosClean` from the GLOBAL config. */
  configuredClean?: () => Promise<boolean>;
  /** This Mac's Xcode licence acceptance. */
  hostXcodeLicence?: () => Promise<XcodeLicence>;
}

async function globalCleanSetting(): Promise<boolean> {
  return (await loadGlobalConfigValues()).box?.vzMacosClean === true;
}

async function globalXcodeSetting(): Promise<string | undefined> {
  return (await loadGlobalConfigValues()).box?.vzMacosXcode;
}

export function makeVzMacosBackend(options: VzMacosBackendOptions = {}): CloudBackend {
  const deps = options.deps ?? defaultVzDeps();
  const writeSeed = options.writeSeed ?? writeMacosSeedIso;
  const configuredXcode = options.configuredXcode ?? globalXcodeSetting;
  const configuredClean = options.configuredClean ?? globalCleanSetting;
  const hostXcodeLicence = options.hostXcodeLicence ?? readHostXcodeLicence;
  const inner = makeVzBackend({ deps, idPrefix: VZ_MACOS_ID_PREFIX });
  const boxDir = (id: string): string => vzBoxDir(id, deps.home());
  const sshDir = (id: string): string => join(boxDir(id), 'ssh');

  function checkId(id: string): void {
    if (!isSandboxId(id, VZ_MACOS_ID_PREFIX)) {
      throw new Error(`vz-macos: invalid sandbox id '${id}'`);
    }
  }

  function targetFor(id: string, ip: string): SshTargetArgs {
    return {
      host: ip,
      user: VZ_USER,
      identity: join(sshDir(id), 'id_ed25519'),
      knownHosts: join(sshDir(id), 'known_hosts'),
    };
  }

  /** Cold-boot the box (taking a macOS slot), wait for its address and sshd, open the master. */
  async function boot(id: string, log: (l: string) => void): Promise<void> {
    const dir = boxDir(id);
    const started = Date.now();
    const binary = await deps.helperBinary('vz-macos', log);
    const client: HelperClient = await withMacosSlot(deps.home(), deps.probeHelper, dir, () =>
      deps.spawnHelper({ binary, boxDir: dir, cold: true, readyTimeoutMs: HELPER_READY_MS }),
    );
    log(`vz-macos: VM started (helper pid ${String(client.pid)})`);
    const r = await client.ip(IP_WAIT_MS);
    if (!r.ip) {
      const tail = await readHelperLogTail(dir, 10);
      throw new Error(
        `vz-macos: the guest got no address within ${String(IP_WAIT_MS / 1000)} s` +
          (tail ? `\n--- helper.log ---\n${tail}` : ''),
      );
    }
    log(`vz-macos: guest address ${r.ip} after ${secs(started)}`);
    // The seed daemon installs the box key a few seconds into the boot; until then auth fails
    // and waitReady retries.
    if (!(await deps.ssh.waitReady(targetFor(id, r.ip), SSH_WAIT_MS))) {
      throw new Error(
        `vz-macos: ssh on ${r.ip} did not accept the box key within ${String(SSH_WAIT_MS / 1000)} s ` +
          '(the guest reads it from its seed disk at boot: /var/log/agentbox-seed.log in the guest)',
      );
    }
    log(`vz-macos: ssh up after ${secs(started)}`);
    await deps.tunnels.refresh({
      boxId: id,
      host: r.ip,
      user: VZ_USER,
      identity: join(sshDir(id), 'id_ed25519'),
      boxSshDir: sshDir(id),
    });
    // Best-effort: without it the web viewer stops at a credentials form, nothing else breaks.
    const novnc = await inner
      .exec({ sandboxId: id }, macosNovncAuthPatchCommand(), { attemptTimeoutMs: 15_000 })
      .catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }));
    if (novnc.exitCode !== 0) {
      log(`vz-macos: could not set noVNC to the box's VNC password (${novnc.stderr.trim()})`);
    }
    await setupXcode(id, log);
    await applyClean(id, log);
  }

  /** `box.vzMacosClean`, recorded on the box at create: no Node on the PATH, no instructions. */
  async function applyClean(id: string, log: (l: string) => void): Promise<void> {
    const meta = await readFile(join(boxDir(id), BOX_META), 'utf8')
      .then((t) => JSON.parse(t) as { clean?: boolean })
      .catch(() => ({}) as { clean?: boolean });
    if (!meta.clean) return;
    const r = await inner.exec({ sandboxId: id }, macosCleanScript(), { attemptTimeoutMs: 30_000 });
    if (r.exitCode !== 0) {
      throw new Error(
        `vz-macos: could not make box ${id} clean (exit ${String(r.exitCode)}): ${(r.stderr || r.stdout).trim().slice(-400)}`,
      );
    }
    log('vz-macos: clean box (no Node on the PATH, no AgentBox instructions)');
  }

  /** Mount and select the shared Xcode, if the box has one. Best effort: the box works without it. */
  async function setupXcode(id: string, log: (l: string) => void): Promise<void> {
    const meta = await readFile(join(boxDir(id), BOX_META), 'utf8')
      .then((t) => JSON.parse(t) as { xcode?: string })
      .catch(() => ({}) as { xcode?: string });
    if (!meta.xcode) return;
    const t0 = Date.now();
    const licence = await hostXcodeLicence().catch(() => ({}));
    const r = await inner
      .exec({ sandboxId: id }, guestXcodeSetupScript(licence), { attemptTimeoutMs: XCODE_SETUP_MS })
      .catch((err: unknown) => ({
        exitCode: -1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      }));
    if (r.stdout.includes('licence-missing')) {
      log(
        `vz-macos: Xcode (${meta.xcode}) is mounted, but this Mac has not accepted its licence, so ` +
          '`xcodebuild` refuses to run in the box. Accept it on this Mac with `sudo xcodebuild -license`, ' +
          'then restart the box.',
      );
      return;
    }
    if (r.exitCode !== 0) {
      log(
        `vz-macos: could not set up the shared Xcode (${meta.xcode}) in the box (exit ${String(r.exitCode)}): ` +
          `${(r.stderr || r.stdout).trim().slice(-400)}`,
      );
      return;
    }
    const version = r.stdout.trim().split(/\r?\n/).pop() ?? '';
    log(`vz-macos: ${version || 'Xcode'} from ${meta.xcode} ready in ${secs(t0)}`);
  }

  async function forceStop(id: string): Promise<void> {
    const p = await deps.probeHelper(boxDir(id));
    if (p.status === 'running') {
      await p.client.stop({ force: true }).catch(() => undefined);
    } else if (p.status === 'unresponsive') {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }

  const shared: CloudBackend = { ...inner };
  // Portless does not run in a macOS guest yet; the scaffold skips the step when this is absent.
  delete shared.startInBoxPortless;

  const backend: CloudBackend = {
    ...shared,
    name: 'vz-macos',

    async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
      const log = req.onLog ?? (() => {});
      const base = resolveMacosBase(req, currentMacosBase(readMacosPreparedState(deps.home())));
      const { cpus, memoryGB } = parseVzMacosSize(req.size);
      const hostXcode = resolveHostXcode(await configuredXcode());
      const clean = await configuredClean();
      const id = newSandboxId(VZ_MACOS_ID_PREFIX);
      const dir = boxDir(id);
      const t0 = Date.now();
      await mkdir(vzBoxesDir(deps.home()), { recursive: true, mode: 0o700 });
      await noteLicenceOnce(deps.home(), log);
      await mkdir(dir, { mode: 0o700 });
      try {
        await writeFile(
          join(dir, BOX_META),
          `${JSON.stringify({ name: req.name, base: base.description, kind: 'macos', ...(hostXcode ? { xcode: hostXcode } : {}), ...(clean ? { clean: true } : {}), createdAt: new Date().toISOString() })}\n`,
          { mode: 0o600 },
        );
        const from = macosPaths(base.dir);
        const to = macosPaths(dir);
        await deps.cloneFile(from.disk, to.disk);
        // The guest's NVRAM changes as it runs, so each box gets its own clone.
        await deps.cloneFile(from.auxStorage, to.auxStorage);
        await copyFile(from.hardwareModel, to.hardwareModel);
        log(`vz-macos: cloned ${base.description} into ${id} in ${String(Date.now() - t0)} ms`);

        const key = await deps.mintKey(sshDir(id), `agentbox-vz-macos-${id}`);
        await writeSeed(join(dir, 'seed.iso'), {
          instanceId: `${id}-${randomBytes(4).toString('hex')}`,
          authorizedKeys: key.publicKey,
          hostname: id,
          user: VZ_USER,
        });
        // No hostname here: the clone answers DHCP with its base's name until the seed renames
        // it, so the helper finds it by its fresh MAC.
        await writeVmConfig(dir, {
          version: 1,
          kind: 'macos',
          cpus,
          memoryMiB: memoryGB * 1024,
          disks: [{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }],
          ...(hostXcode ? { shares: [xcodeShare(hostXcode)] } : {}),
        });
        await boot(id, log);
        log(`vz-macos: box ${id} ready in ${secs(t0)}`);
        return {
          sandboxId: id,
          landedSize: `${String(cpus)}x${String(memoryGB)}`,
          resources: { cpu: cpus, memory: memoryGB, disk: VZ_MACOS_DISK_GB },
        };
      } catch (err) {
        log(`vz-macos: create failed, removing ${id}`);
        await forceStop(id).catch(() => undefined);
        await deps.tunnels.close(id, sshDir(id)).catch(() => undefined);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    },

    async start(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const dir = boxDir(h.sandboxId);
      if (!existsSync(macosPaths(dir).disk)) {
        throw new Error(`vz-macos: box ${h.sandboxId} no longer exists`);
      }
      const p = await deps.probeHelper(dir);
      // Running (maybe paused) or wedged: the shared path resumes, reconnects, or explains.
      if (p.status !== 'exited') return inner.start(h);
      await boot(h.sandboxId, () => {});
    },

    async resume(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const p = await deps.probeHelper(boxDir(h.sandboxId));
      if (p.status !== 'running') return backend.start(h);
      return inner.resume(h);
    },

    async stop(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const p = await deps.probeHelper(boxDir(h.sandboxId));
      if (p.status === 'running') {
        if (p.state.phase === 'paused') await p.client.resume();
        await p.client.stop({
          // The session ends with the guest; the helper sees the VM stop.
          guestShutdown: () =>
            inner.exec(h, 'sudo sync; sudo shutdown -h now', { attemptTimeoutMs: 15_000 }),
          guestShutdownTimeoutMs: 60_000,
        });
      } else if (p.status === 'unresponsive') {
        await forceStop(h.sandboxId);
      }
      await deps.tunnels.close(h.sandboxId, sshDir(h.sandboxId));
    },

    async listFiles(h, remoteDir): Promise<CloudFileEntry[]> {
      const d = shellQuote(remoteDir);
      const res = await inner.exec(
        h,
        `cd ${d} && find . -mindepth 1 -maxdepth 1 -type d | sed 's|^\\./|d\t|'; ` +
          `cd ${d} && find . -mindepth 1 -maxdepth 1 ! -type d | sed 's|^\\./|f\t|'`,
      );
      if (res.exitCode !== 0) return [];
      return res.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 2)
        .map((line) => ({ name: line.slice(2), isDir: line.startsWith('d\t') }));
    },
  };
  return backend;
}

/** How many of the two macOS slots this hub's boxes and bakes hold, and by whom. */
export async function macosSlotsInUse(deps: VzDeps = defaultVzDeps()) {
  return macosSlotHolders(deps.home(), deps.probeHelper);
}

function secs(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)} s`;
}
