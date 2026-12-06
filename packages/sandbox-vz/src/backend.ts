/**
 * The vz `CloudBackend`: one Linux VM per box on this Mac, owned by its own agentbox-vz helper
 * process. The shape is hetzner's run locally (plan §5): a per-box ed25519 key, every exec, file
 * copy and port forward over one OpenSSH ControlMaster, the workspace seeded by the cloud
 * scaffold, a baked base. A box is a dir, `~/.agentbox/vz/boxes/<sandboxId>/`, holding the APFS
 * clone of the base disk, the NoCloud seed, `vm.json`, the helper's files and `ssh/`.
 *
 * `stop` + `start` are a guest shutdown and a cold boot for now; save/restore is the next phase.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises';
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
import { HelperError, readHelperLogTail, type HelperClient } from './helper-client.js';
import { helperPaths, vzBoxDir, vzBoxesDir } from './paths.js';
import {
  BASE_DISK,
  currentBase,
  readPreparedState,
  type PreparedVzBase,
} from './prepared-state.js';
import { boxUserData, metaData, networkConfig } from './seed.js';
import { defaultVzDeps, type VzDeps } from './transport.js';
import { writeVmConfig } from './vm-config.js';

export const VZ_USER = 'vscode';
export const VZ_DEFAULT_CPUS = 4;
export const VZ_DEFAULT_MEMORY_GB = 8;
export const VZ_DISK_GB = 64;
/** What the cloud scaffold passes when nothing chose an image. */
const SCAFFOLDING_FALLBACK_IMAGE = 'agentbox/box:dev';
const IP_WAIT_MS = 90_000;
const SSH_WAIT_MS = 180_000;
const HELPER_READY_MS = 120_000;
/** `box.json`: what `list` shows for a box dir. */
const BOX_META = 'box.json';

/**
 * `--size <cpus>x<memGB>` (e.g. `4x8`). Empty means the default. Anything else is refused here,
 * before a disk is cloned.
 */
export function parseVzSize(size: string | undefined): { cpus: number; memoryGB: number } {
  const s = size?.trim() ?? '';
  if (s === '') return { cpus: VZ_DEFAULT_CPUS, memoryGB: VZ_DEFAULT_MEMORY_GB };
  const m = /^(\d+)\s*x\s*(\d+)$/i.exec(s);
  const cpus = m ? Number(m[1]) : NaN;
  const memoryGB = m ? Number(m[2]) : NaN;
  if (!(cpus >= 1 && cpus <= 64 && memoryGB >= 1 && memoryGB <= 512)) {
    throw new UserFacingError(
      `vz: size '${s}' is not <cpus>x<memGB> (for example 4x8, 1-64 vCPUs, 1-512 GB)`,
    );
  }
  return { cpus, memoryGB };
}

/** Linux boxes; vz-macos boxes use `vzm-` (macos-backend.ts), so neither lists the other's. */
export const VZ_LINUX_ID_PREFIX = 'vz-';

export function newSandboxId(prefix: string = VZ_LINUX_ID_PREFIX): string {
  // Short on purpose: <boxDir>/helper.sock must fit a 103-byte unix socket path.
  return `${prefix}${randomBytes(5).toString('hex')}`;
}

export function isSandboxId(id: string, prefix: string = VZ_LINUX_ID_PREFIX): boolean {
  return id.startsWith(prefix) && /^[a-z0-9]{6,32}$/.test(id.slice(prefix.length));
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

/**
 * Which base a create boots. Any ref naming our own base (the `box.imageVz` pin, the scaffold
 * default, nothing at all) means the current one; vz has no other images yet.
 */
export function resolveBase(
  req: Pick<CloudProvisionRequest, 'image' | 'snapshot' | 'onLog'>,
  base: PreparedVzBase | null,
): PreparedVzBase {
  if (req.snapshot) {
    throw new UserFacingError(
      `vz: checkpoint '${req.snapshot}' cannot be restored: vz boxes have no checkpoints yet. ` +
        'Create the box without --snapshot (or unset box.defaultCheckpointVz).',
    );
  }
  if (!base) {
    throw new UserFacingError(
      'no vz base found on this Mac. Run `agentbox prepare --provider vz` first (it builds the ' +
        'agentbox-vz helper and bakes an Ubuntu base, about 5-10 minutes).',
    );
  }
  const ref = req.image?.trim() ?? '';
  if (ref === '' || ref === SCAFFOLDING_FALLBACK_IMAGE || ref === base.description) return base;
  if (looksLikeOwnBaseName(ref)) {
    req.onLog?.(
      staleBasePinWarning({
        provider: 'vz',
        configKey: 'box.imageVz',
        pinned: ref,
        current: base.description,
      }),
    );
    return base;
  }
  throw new UserFacingError(
    `vz: image '${ref}' is not a vz base. Unset box.imageVz / --image to boot the prepared base ` +
      `(${base.description}).`,
  );
}

function mapState(probe: Awaited<ReturnType<VzDeps['probeHelper']>>, hasDisk: boolean): CloudState {
  if (probe.status === 'running') {
    const st = probe.state;
    if (st.phase === 'paused' || st.vmState === 'paused') return 'paused';
    return 'running';
  }
  // A live pid whose socket does not answer is still a VM holding its disk.
  if (probe.status === 'unresponsive') return 'running';
  return hasDisk ? 'stopped' : 'missing';
}

export interface VzBackendOptions {
  deps?: VzDeps;
  /** The sandbox-id prefix this backend owns. Default `vz-`; the vz-macos backend passes `vzm-`. */
  idPrefix?: string;
}

export function makeVzBackend(options: VzBackendOptions = {}): CloudBackend {
  const deps = options.deps ?? defaultVzDeps();
  const prefix = options.idPrefix ?? VZ_LINUX_ID_PREFIX;
  const isOwnId = (id: string): boolean => isSandboxId(id, prefix);
  const boxDir = (id: string): string => vzBoxDir(id, deps.home());
  const sshDir = (id: string): string => join(boxDir(id), 'ssh');
  const identity = (id: string): string => join(sshDir(id), 'id_ed25519');

  function checkId(id: string): void {
    if (!isOwnId(id)) throw new Error(`vz: invalid sandbox id '${id}'`);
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

  /** Boot (or find) the helper, wait for an address and sshd, and (re)open the master. */
  async function bootAndConnect(id: string, log: (l: string) => void): Promise<string> {
    const dir = boxDir(id);
    const started = Date.now();
    const binary = await deps.helperBinary(log);
    // Cold until save/restore lands: a save file left by anything else is discarded.
    const client = await deps.spawnHelper({
      binary,
      boxDir: dir,
      cold: true,
      readyTimeoutMs: HELPER_READY_MS,
    });
    log(`vz: VM started (helper pid ${String(client.pid)})`);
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

  const backend: CloudBackend = {
    name: 'vz',

    // In-box Portless owns :80/:443 (startInBoxPortless), so the WebProxy takes 8080 as on hetzner.
    webProxyPort: 8080,

    // The base is a generic disk (CI can build it later), so the host's agent config is seeded
    // per box rather than baked.
    seedsAgentStaticAtCreate: true,

    async provision(req: CloudProvisionRequest): Promise<CloudHandle> {
      const log = req.onLog ?? (() => {});
      const base = resolveBase(req, currentBase(readPreparedState(deps.home())));
      const { cpus, memoryGB } = parseVzSize(req.size);
      const id = newSandboxId(prefix);
      const dir = boxDir(id);
      const t0 = Date.now();
      await mkdir(vzBoxesDir(deps.home()), { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      try {
        await writeFile(
          join(dir, BOX_META),
          `${JSON.stringify({ name: req.name, base: base.description, createdAt: new Date().toISOString() })}\n`,
          { mode: 0o600 },
        );
        const disk = join(dir, BASE_DISK);
        await deps.cloneFile(join(base.dir, BASE_DISK), disk);
        // Sparse: the guest's growpart takes the partition to the new size at boot.
        await truncate(disk, VZ_DISK_GB * 1024 ** 3);
        log(`vz: cloned ${base.description} into ${id} in ${String(Date.now() - t0)} ms`);

        const key = await deps.mintKey(sshDir(id), `agentbox-vz-${id}`);
        // A fresh instance-id with the fresh MAC and machine id the helper mints (plan §3.1).
        const instanceId = `${id}-${randomBytes(4).toString('hex')}`;
        await deps.writeSeedIso(join(dir, 'seed.iso'), {
          metaData: metaData({ instanceId, hostname: id }),
          userData: boxUserData({
            pubkey: key.publicKey,
            boxName: req.name,
            boxEnv: seedBoxEnv(req.env),
          }),
          networkConfig: networkConfig(),
        });
        await writeVmConfig(dir, {
          version: 1,
          kind: 'linux',
          cpus,
          memoryMiB: memoryGB * 1024,
          disks: [{ path: BASE_DISK }, { path: 'seed.iso', readOnly: true }],
          hostname: id,
          console: true,
        });
        await bootAndConnect(id, log);
        log(`vz: box ${id} ready in ${secs(t0)}`);
        return {
          sandboxId: id,
          landedSize: `${String(cpus)}x${String(memoryGB)}`,
          resources: { cpu: cpus, memory: memoryGB, disk: VZ_DISK_GB },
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
          ...(meta.name ? { name: meta.name } : {}),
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
        // Already up: make sure the master answers (it may have died while paused or asleep).
        await liveTarget(h.sandboxId);
        return;
      }
      if (p.status === 'unresponsive') {
        throw new Error(
          `vz: the helper of box ${h.sandboxId} (pid ${String(p.pid)}) does not answer; ` +
            '`agentbox stop` it first',
        );
      }
      await bootAndConnect(h.sandboxId, () => {});
    },

    async stop(h: CloudHandle): Promise<void> {
      checkId(h.sandboxId);
      const p = await deps.probeHelper(boxDir(h.sandboxId));
      if (p.status === 'running') {
        if (p.state.phase === 'paused') await p.client.resume();
        const target = await liveTarget(h.sandboxId).catch(() => null);
        await p.client.stop({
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
      } else if (p.status === 'unresponsive') {
        await forceStop(h.sandboxId);
      }
      await deps.tunnels.close(h.sandboxId, sshDir(h.sandboxId));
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
