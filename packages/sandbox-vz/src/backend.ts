/**
 * The vz `CloudBackend`: one Linux VM per box on this Mac, owned by its own agentbox-vz helper
 * process. The shape is hetzner's run locally (plan §5): a per-box ed25519 key, every exec, file
 * copy and port forward over one OpenSSH ControlMaster, the workspace seeded by the cloud
 * scaffold, a baked base. A box is a dir, `~/.agentbox/vz/boxes/<sandboxId>/`, holding the APFS
 * clone of the base disk, the NoCloud seed, `vm.json`, the helper's files and `ssh/`.
 *
 * Lifecycle (plan §5.4): `stop` syncs the guest and saves its memory to `state.vzvmsave`, and
 * `start` restores it, falling back to a cold boot (the helper does that) when the restore is
 * refused. Helpers outlive the hub, so a restarted hub finds a running box by its pid file and
 * socket; after a host reboot the box reads as stopped and `start` restores it. Checkpoints are
 * APFS clones of the box disk under `~/.agentbox/vz/checkpoints/<name>/` (plan §5.5).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import type {
  CloudBackend,
  CloudExecResult,
  CloudFileEntry,
  CloudHandle,
  CloudPreviewUrl,
  CloudProvisionRequest,
  CloudSandboxSummary,
  CloudState,
} from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import { looksLikeOwnBaseName, staleBasePinWarning } from '@agentbox/sandbox-cloud';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import { novncPasteInstallCommand } from '@agentbox/sandbox-core';
import { ubuntuFlavor, type VzFlavor } from './flavor.js';
import { HelperError, readHelperLogTail, type HelperClient } from './helper-client.js';
import {
  helperPaths,
  LIFECYCLE_LOG,
  vzBakesDir,
  vzBoxDir,
  vzBoxesDir,
  vzCheckpointDir,
  vzCheckpointsDir,
} from './paths.js';
import { vzPullRegistry } from './base-pull.js';
import { BASE_DISK, type PreparedVzBase } from './prepared-state.js';
import { defaultVzDeps, type VzDeps } from './transport.js';
import { readVmConfig, writeVmConfig } from './vm-config.js';

export const VZ_USER = 'vscode';
export const VZ_DEFAULT_CPUS = 4;
export const VZ_DEFAULT_MEMORY_GB = 8;
export const VZ_DISK_GB = 64;
/** What the cloud scaffold passes when nothing chose an image. */
const SCAFFOLDING_FALLBACK_IMAGE = 'agentbox/box:dev';
const IP_WAIT_MS = 90_000;
const SSH_WAIT_MS = 180_000;
const HELPER_READY_MS = 120_000;
const GUEST_SYNC_MS = 60_000;
/** `box.json`: what `list` shows for a box dir. */
const BOX_META = 'box.json';
/** `checkpoint.json` beside a checkpoint's `disk.raw`. */
export const CHECKPOINT_META = 'checkpoint.json';
const GIB = 1024 ** 3;

export interface VzSize {
  cpus: number;
  memoryGB: number;
  diskGB: number;
}

/**
 * `--size <cpus>x<memGB>[x<diskGB>]` (e.g. `4x8`, `8x16x128`). Empty means the default. The
 * disk is a sparse file, so a large one costs only what the guest writes. Anything else is
 * refused here, before a disk is cloned.
 */
export function parseVzSize(size: string | undefined): VzSize {
  const s = size?.trim() ?? '';
  if (s === '')
    return { cpus: VZ_DEFAULT_CPUS, memoryGB: VZ_DEFAULT_MEMORY_GB, diskGB: VZ_DISK_GB };
  const m = /^(\d+)\s*x\s*(\d+)(?:\s*x\s*(\d+))?$/i.exec(s);
  const cpus = m ? Number(m[1]) : NaN;
  const memoryGB = m ? Number(m[2]) : NaN;
  const diskGB = m?.[3] !== undefined ? Number(m[3]) : VZ_DISK_GB;
  if (!(
    cpus >= 1 &&
    cpus <= 64 &&
    memoryGB >= 1 &&
    memoryGB <= 512 &&
    diskGB >= 16 &&
    diskGB <= 4096
  )) {
    throw new UserFacingError(
      `vz: size '${s}' is not <cpus>x<memGB>[x<diskGB>] (for example 4x8 or 8x16x128; ` +
        '1-64 vCPUs, 1-512 GB of memory, a 16-4096 GB disk)',
    );
  }
  return { cpus, memoryGB, diskGB };
}

/** Linux boxes; vz-macos boxes use `vzm-` (macos-backend.ts), so neither lists the other's. */
export const VZ_LINUX_ID_PREFIX = ubuntuFlavor.idPrefix;

export function newSandboxId(prefix: string = VZ_LINUX_ID_PREFIX): string {
  // Short on purpose: <boxDir>/helper.sock must fit a 103-byte unix socket path.
  return `${prefix}${randomBytes(5).toString('hex')}`;
}

export function isSandboxId(id: string, prefix: string = VZ_LINUX_ID_PREFIX): boolean {
  return id.startsWith(prefix) && /^[a-z0-9]{6,32}$/.test(id.slice(prefix.length));
}

/** A checkpoint's snapshot name becomes a dir name; nothing that could leave the dir. */
function checkSnapshotName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(name)) {
    throw new UserFacingError(`vz: '${name}' is not a usable checkpoint name`);
  }
}

/** Box-env passthrough for the seed, minus the secrets that travel by 0600 files instead. */
export function seedBoxEnv(env: Record<string, string | undefined> = {}): Record<string, string> {
  const secret = new Set(['AGENTBOX_RELAY_URL', 'AGENTBOX_RELAY_TOKEN', 'AGENTBOX_BRIDGE_TOKEN']);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.startsWith('AGENTBOX_') && !secret.has(k) && !/[\r\n]/.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Login shell, so /etc/profile.d/agentbox.sh (PATH, DISPLAY, ...) applies, as on hetzner. */
function bashScript(s: string): string {
  return `bash -lc ${shellQuote(s)}`;
}

/** Where a box's disk comes from: the prepared base, or a checkpoint (plan §5.5). */
export type VzBootSource =
  | { kind: 'base'; base: PreparedVzBase; disk: string; label: string }
  | { kind: 'checkpoint'; snapshot: string; disk: string; label: string };

/**
 * Which base a create boots. Any ref naming our own base (the `box.imageVz` pin, the scaffold
 * default, nothing at all) means the current one; vz has no other images. A `snapshot` names a
 * checkpoint, which needs no base at all.
 */
export function resolveBase(
  req: Pick<CloudProvisionRequest, 'image' | 'snapshot' | 'onLog'>,
  base: PreparedVzBase | null,
  home?: string,
  flavor: VzFlavor = ubuntuFlavor,
): VzBootSource {
  const { name } = flavor;
  if (req.snapshot) {
    if (!flavor.checkpoints) {
      throw new UserFacingError(
        `${name}: checkpoint '${req.snapshot}' cannot be restored: ${name} boxes have no checkpoints yet. ` +
          `Create the box without --snapshot (or unset ${flavor.checkpointKey}).`,
      );
    }
    checkSnapshotName(req.snapshot);
    const disk = join(vzCheckpointDir(req.snapshot, home), BASE_DISK);
    if (!existsSync(disk)) {
      throw new UserFacingError(
        `vz: checkpoint '${req.snapshot}' is not on this Mac (its disk is gone). ` +
          'Remove it with `agentbox checkpoint rm` and create the box from the base.',
      );
    }
    return {
      kind: 'checkpoint',
      snapshot: req.snapshot,
      disk,
      label: `checkpoint ${req.snapshot}`,
    };
  }
  if (!base) {
    throw new UserFacingError(`no ${name} base found on this Mac. ${flavor.prepareHint}`);
  }
  const fromBase: VzBootSource = {
    kind: 'base',
    base,
    disk: join(base.dir, BASE_DISK),
    label: base.description,
  };
  const ref = req.image?.trim() ?? '';
  if (ref === '' || ref === SCAFFOLDING_FALLBACK_IMAGE || ref === base.description) return fromBase;
  if (looksLikeOwnBaseName(ref)) {
    req.onLog?.(
      staleBasePinWarning({
        provider: name,
        configKey: flavor.imageKey,
        pinned: ref,
        current: base.description,
      }),
    );
    return fromBase;
  }
  throw new UserFacingError(
    `${name}: image '${ref}' is not a ${name} base. Unset ${flavor.imageKey} / --image to boot the prepared base ` +
      `(${base.description}).`,
  );
}

function mapState(probe: Awaited<ReturnType<VzDeps['probeHelper']>>, hasDisk: boolean): CloudState {
  if (probe.status === 'running') {
    const st = probe.state;
    if (st.phase === 'paused' || st.vmState === 'paused') return 'paused';
    return 'running';
  }
  // A live helper whose socket does not answer is still a VM holding its disk.
  if (probe.status === 'unresponsive') return 'running';
  return hasDisk ? 'stopped' : 'missing';
}

/** Memory kept for macOS and everything else on the Mac: 20% of RAM, at least 4 GB. */
export function defaultMemoryReserveBytes(hostBytes: number): number {
  return Math.max(4 * GIB, Math.round(hostBytes * 0.2));
}

function gb(bytes: number): string {
  const v = bytes / GIB;
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} GB`;
}

export interface VzBackendOptions {
  deps?: VzDeps;
  /** The guest kind; default the Ubuntu `vz` boxes. */
  flavor?: VzFlavor;
  /** This Mac's RAM in bytes. Default `os.totalmem()`. */
  hostMemoryBytes?: () => number;
  /** RAM never handed to boxes. Default `defaultMemoryReserveBytes`. */
  memoryReserveBytes?: (hostBytes: number) => number;
  /**
   * Where lifecycle notes go besides the box's `lifecycle.log` (a restore that fell back to a
   * cold boot, a save that could not run). Default: stderr, which is the hub's log.
   */
  notify?: (sandboxId: string, line: string) => void;
  /** The sandbox-id prefix this backend owns. Default the flavor's; the vz-macos backend passes `vzm-`. */
  idPrefix?: string;
}

export function makeVzBackend(options: VzBackendOptions = {}): CloudBackend {
  const deps = options.deps ?? defaultVzDeps();
  const flavor = options.flavor ?? ubuntuFlavor;
  const hostMemoryBytes = options.hostMemoryBytes ?? totalmem;
  const memoryReserve = options.memoryReserveBytes ?? defaultMemoryReserveBytes;
  const notify =
    options.notify ??
    ((id: string, line: string) => {
      process.stderr.write(`agentbox vz ${id}: ${line}\n`);
    });
  const prefix = options.idPrefix ?? flavor.idPrefix;
  const isOwnId = (id: string): boolean => isSandboxId(id, prefix);
  const boxDir = (id: string): string => vzBoxDir(id, deps.home());
  const sshDir = (id: string): string => join(boxDir(id), 'ssh');
  const identity = (id: string): string => join(sshDir(id), 'id_ed25519');

  function checkId(id: string): void {
    if (!isOwnId(id)) throw new Error(`vz: invalid sandbox id '${id}'`);
  }

  async function note(id: string, line: string, opts: { warn?: boolean } = {}): Promise<void> {
    await appendFile(join(boxDir(id), LIFECYCLE_LOG), `${new Date().toISOString()} ${line}\n`, {
      mode: 0o600,
    }).catch(() => undefined);
    if (opts.warn) notify(id, line);
  }

  function targetFor(id: string, ip: string, controlPath?: string): SshTargetArgs {
    return {
      host: ip,
      user: VZ_USER,
      identity: identity(id),
      knownHosts: join(sshDir(id), 'known_hosts'),
      ...(controlPath ? { controlPath } : {}),
    };
  }

  async function runningClient(id: string): Promise<{ client: HelperClient; paused: boolean }> {
    checkId(id);
    const dir = boxDir(id);
    if (!existsSync(join(dir, BASE_DISK))) throw new Error(`vz: box ${id} no longer exists`);
    const p = await deps.probeHelper(dir);
    if (p.status !== 'running') {
      throw new Error(
        p.status === 'unresponsive'
          ? `vz: the helper of box ${id} (pid ${String(p.pid)}) does not answer: ${p.error.message}`
          : `vz: box ${id} is not running; start it with \`agentbox start\``,
      );
    }
    return { client: p.client, paused: p.state.phase === 'paused' };
  }

  async function guestIp(client: HelperClient, waitMs: number): Promise<string> {
    const r = await client.ip(waitMs);
    if (!r.ip) {
      const tail = await readHelperLogTail(client.boxDir, 10);
      const consoleTail = await readFile(helperPaths(client.boxDir).consoleLog, 'utf8')
        .then((t) => t.trimEnd().split('\n').slice(-15).join('\n'))
        .catch(() => '');
      throw new Error(
        `vz: the guest got no address within ${String(Math.round(waitMs / 1000))} s` +
          (tail ? `\n--- helper.log ---\n${tail}` : '') +
          (consoleTail ? `\n--- console.log ---\n${consoleTail}` : ''),
      );
    }
    return r.ip;
  }

  /** The running box's SSH target over its ControlMaster, opening the master when needed. */
  async function liveTarget(id: string): Promise<SshTargetArgs> {
    const { client, paused } = await runningClient(id);
    if (paused) throw new Error(`vz: box ${id} is paused; resume it first`);
    const ip = await guestIp(client, 30_000);
    await deps.tunnels.open({
      boxId: id,
      host: ip,
      user: VZ_USER,
      identity: identity(id),
      boxSshDir: sshDir(id),
    });
    return targetFor(id, ip, deps.tunnels.controlPath(id));
  }

  /** Memory the running vz VMs of this Mac hold, box dirs and bake builders both. */
  async function runningVms(exceptDir?: string): Promise<{ id: string; bytes: number }[]> {
    const out: { id: string; bytes: number }[] = [];
    for (const root of [vzBoxesDir(deps.home()), vzBakesDir(deps.home())]) {
      const names = await readdir(root).catch(() => [] as string[]);
      for (const name of names) {
        const dir = join(root, name);
        if (dir === exceptDir) continue;
        const p = await deps.probeHelper(dir);
        if (p.status === 'exited') continue;
        const mib =
          (p.status === 'running' ? p.state.memoryMiB : undefined) ??
          (await readVmConfig(dir))?.memoryMiB ??
          0;
        out.push({ id: name, bytes: mib * 1024 * 1024 });
      }
    }
    return out;
  }

  /**
   * Refuse a start that would push the Mac into swap (plan §5.6): RAM minus the running VMs'
   * memory minus a reserve must hold the new VM. VZ commits guest memory lazily, so this is the
   * worst case, which is the one that hurts.
   */
  async function admit(what: string, memoryBytes: number, exceptDir?: string): Promise<void> {
    const host = hostMemoryBytes();
    const reserve = memoryReserve(host);
    const running = await runningVms(exceptDir);
    const used = running.reduce((n, r) => n + r.bytes, 0);
    const free = host - reserve - used;
    if (memoryBytes <= free) return;
    const holders =
      running.length > 0 ? ` (${running.map((r) => `${r.id} ${gb(r.bytes)}`).join(', ')})` : '';
    throw new UserFacingError(
      `vz: not enough memory to start ${what} with ${gb(memoryBytes)}: this Mac has ${gb(host)}, ` +
        `running vz VMs hold ${gb(used)}${holders} and ${gb(reserve)} stays free for macOS, ` +
        `leaving ${gb(Math.max(0, free))}. Stop a box, or use a smaller --size.`,
    );
  }

  /**
   * Boot (or restore) the helper, wait for an address and sshd, and (re)open the master. The
   * helper restores a save file when there is one and cold boots otherwise, or when the restore
   * is refused (screen locked, another macOS version): the box then comes back with its disk but
   * not its processes, which `lifecycle.log` and the hub's log say.
   */
  async function bootAndConnect(id: string, log: (l: string) => void): Promise<string> {
    const dir = boxDir(id);
    const started = Date.now();
    const hadSave = existsSync(helperPaths(dir).save);
    const binary = await deps.helperBinary(flavor.name, log);
    const client = await deps.spawnHelper({ binary, boxDir: dir, readyTimeoutMs: HELPER_READY_MS });
    const st = await client.state().catch(() => null);
    const restored = st?.bootedFrom === 'restore';
    if (restored) {
      await note(id, `restored from the save file in ${secs(started)}`);
      log(`vz: restored from the save file (helper pid ${String(client.pid)})`);
    } else if (hadSave) {
      await note(
        id,
        `came back COLD: the restore failed (${st?.restoreError ?? 'no reason given'}); ` +
          'files are kept, running processes are not',
        { warn: true },
      );
      log(`vz: the restore failed, cold booted instead: ${st?.restoreError ?? 'no reason given'}`);
    } else {
      log(`vz: VM started (helper pid ${String(client.pid)})`);
    }
    const ip = await guestIp(client, IP_WAIT_MS);
    log(`vz: guest address ${ip} after ${secs(started)}`);
    if (!(await deps.ssh.waitReady(targetFor(id, ip), SSH_WAIT_MS))) {
      throw new Error(`vz: ssh on ${ip} did not answer within ${String(SSH_WAIT_MS / 1000)} s`);
    }
    log(`vz: ssh up after ${secs(started)}`);
    await deps.tunnels.refresh({
      boxId: id,
      host: ip,
      user: VZ_USER,
      identity: identity(id),
      boxSshDir: sshDir(id),
    });
    if (restored) {
      // The guest clock resumes where the save left it; NTP would take minutes to step it, and
      // TLS and token expiry checks in the box go wrong meanwhile.
      const epoch = (Date.now() / 1000).toFixed(3);
      await deps.ssh
        .exec(
          targetFor(id, ip, deps.tunnels.controlPath(id)),
          bashScript(`sudo date -u -s @${epoch} >/dev/null`),
          { timeoutMs: 15_000 },
        )
        .catch(() => undefined);
    }
    if (flavor.bootCommand) {
      const r = await deps.ssh
        .exec(targetFor(id, ip, deps.tunnels.controlPath(id)), bashScript(flavor.bootCommand), {
          timeoutMs: 15_000,
        })
        .catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }));
      if (r.exitCode !== 0) log(`${flavor.name}: the boot step failed (${r.stderr.trim()})`);
    }
    // Best-effort: without it the web screen pastes the guest's own clipboard, nothing else breaks.
    const paste = await deps.ssh
      .exec(
        targetFor(id, ip, deps.tunnels.controlPath(id)),
        bashScript(novncPasteInstallCommand()),
        {
          timeoutMs: 15_000,
        },
      )
      .catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }));
    if (paste.exitCode !== 0) {
      log(`${flavor.name}: could not set up paste in the web screen (${paste.stderr.trim()})`);
    }
    if (!restored) await note(id, `cold boot to ssh in ${secs(started)}`);
    return ip;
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

  /** Clone a running box's disk with the guest synced and paused; leaves it as it found it. */
  async function cloneRunningDisk(
    id: string,
    client: HelperClient,
    wasPaused: boolean,
    out: string,
  ): Promise<void> {
    const disk = join(boxDir(id), BASE_DISK);
    if (wasPaused) await client.resume();
    try {
      const sync = await deps.ssh.exec(await liveTarget(id), bashScript('sudo sync'), {
        timeoutMs: GUEST_SYNC_MS,
      });
      if (sync.exitCode !== 0) {
        throw new Error(
          `vz: the guest sync before the checkpoint failed (exit ${String(sync.exitCode)})`,
        );
      }
      await client.pause();
      try {
        // The guest's flushes reach the file through its fsync mode; this covers what the host
        // still buffers for the paused VM before the clone reads the file.
        const fh = await open(disk, 'r');
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
        await deps.cloneFile(disk, out);
      } finally {
        if (!wasPaused) await client.resume();
      }
    } catch (err) {
      if (wasPaused) await client.pause().catch(() => undefined);
      throw err;
    }
  }

  /** The guest shutdown over SSH, then VZ's stop request, then force (the helper's order). */
  async function shutdown(
    id: string,
    client: HelperClient,
    target: SshTargetArgs | null,
  ): Promise<string> {
    const r = await client.stop({
      ...(target
        ? {
            guestShutdown: () =>
              deps.ssh.exec(target, bashScript('sudo sync; sudo systemctl poweroff'), {
                timeoutMs: 15_000,
              }),
          }
        : {}),
      guestShutdownTimeoutMs: 30_000,
    });
    return r.how;
  }

  /**
   * The current base; with none on this Mac, the published one for the current fingerprint
   * (plan Phase 9), unless pulling is off (`--build`, `box.imageRegistry=""`).
   */
  async function baseForCreate(
    req: CloudProvisionRequest,
    log: (line: string) => void,
  ): Promise<PreparedVzBase | null> {
    const base = flavor.currentBase(deps.home());
    if (base || req.snapshot || !flavor.fetchBase) return base;
    const registry = vzPullRegistry({
      ...(req.allowPull !== undefined ? { allowPull: req.allowPull } : {}),
      ...(req.imageRegistry !== undefined ? { registry: req.imageRegistry } : {}),
    });
    if (!registry) return null;
    log(`${flavor.name}: no base on this Mac; looking for a published one`);
    try {
      return await flavor.fetchBase({
        home: deps.home(),
        registry,
        log: (l) => log(`${flavor.name}: ${l}`),
      });
    } catch (err) {
      log(`${flavor.name}: pulling the published base failed: ${(err as Error).message}`);
      return null;
    }
  }

  const backend: CloudBackend = {
    name: flavor.name,

    // In-box Portless owns :80/:443 (startInBoxPortless), so the WebProxy takes 8080 as on hetzner.
    webProxyPort: 8080,

    // The base is a generic disk (CI can build it later), so the host's agent config is seeded
    // per box rather than baked.
    seedsAgentStaticAtCreate: true,

    hostLocal: true,

    async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
      const log = req.onLog ?? (() => {});
      const source = resolveBase(req, await baseForCreate(req, log), deps.home(), flavor);
      const { cpus, memoryGB, diskGB } = parseVzSize(req.size);
      if (!flavor.growsDisk && diskGB !== VZ_DISK_GB) {
        throw new UserFacingError(
          `${flavor.name}: size '${req.size ?? ''}' sets a disk, but ${flavor.name} boxes keep the base's ${String(VZ_DISK_GB)} GB disk; use <cpus>x<memGB>`,
        );
      }
      await admit('a new box', memoryGB * GIB);
      const id = newSandboxId(prefix);
      const dir = boxDir(id);
      const t0 = Date.now();
      await mkdir(vzBoxesDir(deps.home()), { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      try {
        await writeFile(
          join(dir, BOX_META),
          `${JSON.stringify({
            name: req.name,
            ...(source.kind === 'base'
              ? { base: source.base.description }
              : { checkpoint: source.snapshot }),
            createdAt: new Date().toISOString(),
          })}\n`,
          { mode: 0o600 },
        );
        const disk = join(dir, BASE_DISK);
        await deps.cloneFile(source.disk, disk);
        // Sparse: the guest's growpart takes the partition to the new size at boot. A checkpoint
        // never shrinks below the disk it was taken from.
        const cloned = (await stat(disk)).size;
        await truncate(disk, Math.max(cloned, diskGB * GIB));
        log(`vz: cloned ${source.label} into ${id} in ${String(Date.now() - t0)} ms`);

        const key = await deps.mintKey(sshDir(id), `agentbox-vz-${id}`);
        // A fresh instance-id with the fresh MAC and machine id the helper mints (plan §3.1).
        // From a checkpoint the new instance-id is what makes cloud-init take the new key,
        // hostname and network config instead of the source box's.
        const instanceId = `${id}-${randomBytes(4).toString('hex')}`;
        const seedDisks = await flavor.writeSeed({
          boxDir: dir,
          sandboxId: id,
          instanceId,
          hostname: id,
          boxName: req.name,
          publicKey: key.publicKey,
          boxEnv: seedBoxEnv(req.env),
          deps,
        });
        await writeVmConfig(dir, {
          version: 1,
          kind: 'linux',
          cpus,
          memoryMiB: memoryGB * 1024,
          disks: [{ path: BASE_DISK }, ...seedDisks],
          hostname: id,
          console: true,
          // A screen gets clipboard sharing with it: the guest's spice-vdagent answers the port.
          ...(flavor.display ? { display: flavor.display, clipboard: true } : {}),
        });
        await note(
          id,
          `created from ${source.label} (${String(cpus)}x${String(memoryGB)}, ${String(diskGB)} GB disk)`,
        );
        await bootAndConnect(id, log);
        if (source.kind === 'checkpoint') {
          // cloud-init appends the new key; the source box's key must not log in here. The
          // machine id is the source box's too (only the base is generalised): renew it, so
          // journald and DHCP identities stop matching the source from the next boot on.
          const fixup = await deps.ssh.exec(
            await liveTarget(id),
            bashScript(
              `printf '%s\\n' ${shellQuote(key.publicKey.trim())} > ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && ` +
                'sudo rm -f /etc/machine-id && sudo systemd-machine-id-setup >/dev/null',
            ),
            { timeoutMs: 15_000 },
          );
          if (fixup.exitCode !== 0) {
            throw new Error(
              `vz: could not reset the checkpoint's login key and machine id (exit ${String(fixup.exitCode)}): ${fixup.stderr.slice(-300)}`,
            );
          }
        }
        log(`vz: box ${id} ready in ${secs(t0)}`);
        return {
          sandboxId: id,
          landedSize:
            `${String(cpus)}x${String(memoryGB)}` +
            (diskGB === VZ_DISK_GB ? '' : `x${String(diskGB)}`),
          resources: { cpu: cpus, memory: memoryGB, disk: diskGB },
        };
      } catch (err) {
        log(`vz: create failed, removing ${id}`);
        await forceStop(id).catch(() => undefined);
        await deps.tunnels.close(id, sshDir(id)).catch(() => undefined);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
    },

    async get(sandboxId: string): Promise<CloudHandle | null> {
      if (!isOwnId(sandboxId)) return null;
      return existsSync(join(boxDir(sandboxId), BASE_DISK)) ? { sandboxId } : null;
    },

    async list(): Promise<CloudSandboxSummary[]> {
      const root = vzBoxesDir(deps.home());
      const names = await readdir(root).catch(() => [] as string[]);
      const out: CloudSandboxSummary[] = [];
      for (const id of names) {
        if (!isOwnId(id)) continue;
        const dir = join(root, id);
        const meta = await readFile(join(dir, BOX_META), 'utf8')
          .then((t) => JSON.parse(t) as { name?: string; createdAt?: string })
          .catch(() => ({}) as { name?: string; createdAt?: string });
        const state = mapState(await deps.probeHelper(dir), existsSync(join(dir, BASE_DISK)));
        out.push({
          sandboxId: id,
          // Every dir here is ours; a half-made one without box.json still needs a name for
          // prune to offer it.
          name: meta.name ?? id,
          ...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
          state,
        });
      }
      return out;
    },

    async start(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const dir = boxDir(h.sandboxId);
      if (!existsSync(join(dir, BASE_DISK)))
        throw new Error(`vz: box ${h.sandboxId} no longer exists`);
      const p = await deps.probeHelper(dir);
      if (p.status === 'running') {
        if (p.state.phase === 'paused') await p.client.resume();
        // Already up (a hub restart, or a second start): make sure the master answers.
        await liveTarget(h.sandboxId);
        return;
      }
      if (p.status === 'unresponsive') {
        throw new Error(
          `vz: the helper of box ${h.sandboxId} (pid ${String(p.pid)}) does not answer; ` +
            '`agentbox stop` it first',
        );
      }
      const cfg = await readVmConfig(dir);
      await admit(
        `box ${h.sandboxId}`,
        (cfg?.memoryMiB ?? VZ_DEFAULT_MEMORY_GB * 1024) * 1024 * 1024,
        dir,
      );
      await bootAndConnect(h.sandboxId, () => {});
    },

    /**
     * Save, not power off: the guest syncs over SSH (a save without it can cold boot from a disk
     * that lost the guest's recent writes, sshd included), then the helper pauses, writes the
     * memory image and exits. Falls back to a guest shutdown when the sync or the save cannot run.
     */
    async stop(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const id = h.sandboxId;
      const p = await deps.probeHelper(boxDir(id));
      if (p.status === 'running') {
        const t0 = Date.now();
        if (p.state.phase === 'paused') await p.client.resume();
        const target = await liveTarget(id).catch(() => null);
        const sync = target
          ? await deps.ssh
              .exec(target, bashScript('sudo sync'), { timeoutMs: GUEST_SYNC_MS })
              .then((r) => (r.exitCode === 0 ? null : `exit ${String(r.exitCode)}`))
              .catch((err: unknown) => (err instanceof Error ? err.message : String(err)))
          : 'no ssh to the guest';
        let saved = false;
        if (sync !== null) {
          await note(id, `guest sync failed (${sync}); shutting the guest down instead of saving`, {
            warn: true,
          });
        } else if (p.state.saveSupported === false) {
          await note(
            id,
            `save unsupported (${p.state.saveUnsupportedReason ?? 'no reason given'}); shutting down`,
          );
        } else {
          try {
            const r = await p.client.save();
            saved = true;
            await note(
              id,
              `saved ${gb(r.bytes)} in ${String(r.ms)} ms (stop took ${secs(t0)} with the guest sync)`,
            );
          } catch (err) {
            await note(
              id,
              `save failed (${err instanceof HelperError ? `${err.code}: ${err.message}` : String(err)}); shutting the guest down`,
              { warn: true },
            );
          }
        }
        if (!saved) {
          try {
            const how = await shutdown(id, p.client, target);
            await note(id, `stopped by ${how} in ${secs(t0)}`);
          } catch (err) {
            // A save that failed half-way can leave the helper unable to take a stop request.
            await forceStop(id);
            await note(id, `shutdown failed (${String(err)}); force stopped`, { warn: true });
          }
        }
      } else if (p.status === 'unresponsive') {
        await forceStop(id);
        await note(id, 'helper did not answer; force stopped');
      }
      await deps.tunnels.close(id, sshDir(id));
    },

    async pause(h: CloudHandle): Promise<void> {
      const { client, paused } = await runningClient(h.sandboxId);
      if (!paused) await client.pause();
    },

    async resume(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const p = await deps.probeHelper(boxDir(h.sandboxId));
      // A stopped box resumes by booting: the scaffold's resume path is the user's "wake it up".
      if (p.status !== 'running') return backend.start(h);
      if (p.state.phase === 'paused') await p.client.resume();
      await liveTarget(h.sandboxId);
    },

    async bootDiagnostics(h: CloudHandle): Promise<string | undefined> {
      if (!isOwnId(h.sandboxId)) return undefined;
      const tail = await readFile(helperPaths(boxDir(h.sandboxId)).consoleLog, 'utf8')
        .then((t) => t.trimEnd().split('\n').slice(-20).join('\n'))
        .catch(() => '');
      return tail ? `--- console.log ---\n${tail}` : undefined;
    },

    async destroy(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      await forceStop(h.sandboxId);
      await deps.tunnels.close(h.sandboxId, sshDir(h.sandboxId)).catch(() => undefined);
      await rm(boxDir(h.sandboxId), { recursive: true, force: true });
    },

    async state(h: CloudHandle): Promise<CloudState> {
      if (!isOwnId(h.sandboxId)) return 'missing';
      const dir = boxDir(h.sandboxId);
      return mapState(await deps.probeHelper(dir), existsSync(join(dir, BASE_DISK)));
    },

    async exec(h, cmd, opts): Promise<CloudExecResult> {
      const target = await liveTarget(h.sandboxId);
      return deps.ssh.exec(
        target,
        bashScript(opts?.cwd ? `cd ${shellQuote(opts.cwd)} && ${cmd}` : cmd),
        {
          timeoutMs: opts?.attemptTimeoutMs ?? 120_000,
          ...(opts?.env ? { env: opts.env } : {}),
        },
      );
    },

    async uploadFile(h, localPath, remotePath): Promise<void> {
      await deps.ssh.upload(await liveTarget(h.sandboxId), localPath, remotePath);
    },

    async downloadFile(h, remotePath, localPath): Promise<void> {
      await deps.ssh.download(await liveTarget(h.sandboxId), remotePath, localPath);
    },

    async listFiles(h, remoteDir): Promise<CloudFileEntry[]> {
      const res = await backend.exec(
        h,
        `find ${shellQuote(remoteDir)} -mindepth 1 -maxdepth 1 -printf '%f\\t%y\\n'`,
      );
      if (res.exitCode !== 0) return [];
      return res.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .map((line) => {
          const [name, kind] = line.split('\t');
          return { name: name ?? line, isDir: kind === 'd' };
        });
    },

    async previewUrl(h, port): Promise<CloudPreviewUrl> {
      await liveTarget(h.sandboxId);
      const localPort = await deps.tunnels.forward(h.sandboxId, port);
      // Loopback only; the scaffold adds the Portless `<box>.localhost` alias.
      return { url: `http://127.0.0.1:${String(localPort)}` };
    },

    async signedPreviewUrl(h, port): Promise<CloudPreviewUrl> {
      return backend.previewUrl(h, port);
    },

    async refreshPreviewUrl(h, port): Promise<CloudPreviewUrl> {
      const { client, paused } = await runningClient(h.sandboxId);
      if (paused) throw new Error(`vz: box ${h.sandboxId} is paused; resume it first`);
      const ip = await guestIp(client, 30_000);
      await deps.tunnels.refresh({
        boxId: h.sandboxId,
        host: ip,
        user: VZ_USER,
        identity: identity(h.sandboxId),
        boxSshDir: sshDir(h.sandboxId),
      });
      const localPort = await deps.tunnels.forward(h.sandboxId, port);
      return { url: `http://127.0.0.1:${String(localPort)}` };
    },

    /**
     * Sync the guest, pause it, clone its disk (milliseconds on APFS) and resume; a stopped box's
     * disk is cloned as it is. The clone shares blocks with the box, so a checkpoint costs only
     * what the box changes afterwards.
     */
    async createSnapshot(h: CloudHandle, snapshotName: string): Promise<void> {
      checkSnapshotName(snapshotName);
      const id = h.sandboxId;
      checkId(id);
      const disk = join(boxDir(id), BASE_DISK);
      if (!existsSync(disk)) throw new Error(`vz: box ${id} no longer exists`);
      const dest = vzCheckpointDir(snapshotName, deps.home());
      if (existsSync(dest)) {
        throw new UserFacingError(`vz: a checkpoint named '${snapshotName}' already exists`);
      }
      const p = await deps.probeHelper(boxDir(id));
      if (p.status === 'unresponsive') {
        throw new Error(
          `vz: the helper of box ${id} (pid ${String(p.pid)}) does not answer: ${p.error.message}`,
        );
      }
      const t0 = Date.now();
      const tmp = `${dest}.tmp-${randomBytes(3).toString('hex')}`;
      await mkdir(vzCheckpointsDir(deps.home()), { recursive: true, mode: 0o700 });
      try {
        await mkdir(tmp, { mode: 0o700 });
        if (p.status === 'running') {
          await cloneRunningDisk(id, p.client, p.state.phase === 'paused', join(tmp, BASE_DISK));
        } else {
          // Stopped: the disk was synced at stop and nothing writes it now.
          await deps.cloneFile(disk, join(tmp, BASE_DISK));
        }
        const meta = await readFile(join(boxDir(id), BOX_META), 'utf8')
          .then((t) => JSON.parse(t) as { name?: string; base?: string; checkpoint?: string })
          .catch(() => ({}) as { name?: string; base?: string; checkpoint?: string });
        await writeFile(
          join(tmp, CHECKPOINT_META),
          `${JSON.stringify({
            snapshotName,
            sourceSandboxId: id,
            ...(meta.name ? { sourceName: meta.name } : {}),
            ...(meta.base ? { base: meta.base } : {}),
            ...(meta.checkpoint ? { fromCheckpoint: meta.checkpoint } : {}),
            createdAt: new Date().toISOString(),
          })}\n`,
          { mode: 0o600 },
        );
        await rename(tmp, dest);
      } catch (err) {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      await note(id, `checkpoint ${snapshotName} in ${secs(t0)}`);
    },

    async deleteSnapshot(snapshotName: string): Promise<void> {
      checkSnapshotName(snapshotName);
      await rm(vzCheckpointDir(snapshotName, deps.home()), { recursive: true, force: true });
    },

    async snapshotExists(snapshotName: string): Promise<boolean> {
      try {
        checkSnapshotName(snapshotName);
      } catch {
        return false;
      }
      return existsSync(join(vzCheckpointDir(snapshotName, deps.home()), BASE_DISK));
    },

    async startInBoxPortless(h, opts): Promise<void> {
      // Same as hetzner: both portless commands run as root so they share /root/.portless.
      const startCmd = [
        'sudo portless proxy start',
        opts.tls ? '' : '--no-tls',
        `-p ${String(opts.proxyPort)}`,
      ]
        .filter(Boolean)
        .join(' ');
      const cmds = [
        startCmd,
        `sudo portless alias ${shellQuote(opts.boxName)} ${String(opts.webPort)}`,
      ];
      if (opts.tls) {
        cmds.push(
          `sudo sh -c 'for ca in /root/.portless/ca.pem /home/${VZ_USER}/.portless/ca.pem; do if [ -r "$ca" ]; then agentbox-portless-trust "$ca" >/dev/null 2>&1; break; fi; done' || true`,
          `echo 'export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/agentbox-portless-ca.crt' | sudo tee /etc/profile.d/agentbox-portless-ca.sh >/dev/null || true`,
        );
      }
      await backend.exec(h, cmds.join('; '));
    },

    async attachArgv(h): Promise<string[]> {
      const target = await liveTarget(h.sandboxId);
      return ['ssh', ...deps.ssh.argv(target), `${VZ_USER}@${target.host}`];
    },
  };
  return backend;
}

function secs(since: number): string {
  return `${((Date.now() - since) / 1000).toFixed(1)} s`;
}

/** Wrap a helper error into a plain one for callers that only show messages. */
export function describeHelperError(err: unknown): string {
  return err instanceof HelperError ? `${err.code}: ${err.message}` : String(err);
}
