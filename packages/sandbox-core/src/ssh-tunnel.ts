/**
 * `SshTunnelManager` — one persistent `ssh` ControlMaster per box, plus dynamic
 * `-L` port forwards minted on demand. Shared by every SSH-reached provider
 * (hetzner, digitalocean, remote-docker).
 *
 * This is the load-bearing piece that makes those providers' preview-URL +
 * exec/file-I/O paths work without paying the SSH handshake on every call.
 *
 * Layout:
 *
 *   ~/.agentbox/[<namespace>/]boxes/<box-id>/ssh/
 *     id_ed25519        per-box private key (VPS providers only; 0600)
 *     known_hosts       per-box host-key pinning (VPS providers only)
 *   ~/.agentbox/cm/<hash>.sock
 *                       ssh ControlMaster socket (created at runtime, removed by
 *                       `-O exit`). Lives in a short, flat dir — NOT under the deep
 *                       per-box dir — because a Unix socket path is capped at ~104
 *                       bytes and remote-docker's box-id-derived path overflows it.
 *                       See `controlSockPath`.
 *
 * `namespace` exists because provider sandbox-ids are only unique *within* a
 * provider — a DigitalOcean droplet id and a Hetzner server id can collide as
 * bare integers.
 *
 * Lifecycle:
 *
 *   - open()      → spawn `ssh -fNT -M -S control.sock [-i key] <dest>` once per box.
 *   - forward()   → `ssh -O forward -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort> -S control.sock dummy`.
 *                   Picks a free local port. Idempotent per (boxId, remotePort)
 *                   ACROSS PROCESSES, not just within one: the map is persisted
 *                   beside the control socket, because the ControlMaster
 *                   outlives any single CLI invocation while an in-memory cache
 *                   does not. Without that every `agentbox` command that
 *                   resolved a preview URL minted another forward on the same
 *                   master and nothing ever reaped them.
 *   - unforward() → `ssh -O cancel -L …`.
 *   - refresh()   → tear down a dead master + every cached forward, reopen.
 *   - close()     → `ssh -O exit -S control.sock dummy`; removes the socket.
 *
 * Thread-safety: a single AgentBox process owns one manager per CLI invocation.
 * Concurrent `forward()` calls for the same (boxId, remotePort) race-resolve to
 * the same localPort because the cache is checked first and `ssh -O forward` is
 * idempotent on the SSH side. Two separate PROCESSES racing can still mint one
 * extra forward; the persisted map keeps that to a one-off rather than one per
 * invocation.
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';

/** How long an `ssh -O` request to a local master may take; it answers at once when healthy. */
const CONTROL_TIMEOUT_MS = 10_000;
/** Seconds a master open may run past its ConnectTimeout (key exchange and auth). */
const MASTER_OPEN_GRACE_S = 30;

/**
 * Run an `ssh -O …` control request. Bounded, because a wedged master never
 * answers and an unbounded request hung a create's bootstrap for 13 minutes.
 */
function controlSsh(args: string[]) {
  return execa('ssh', args, { reject: false, timeout: CONTROL_TIMEOUT_MS });
}

/** Kill the master that owns `controlPath` (the only `ssh -M -S <path>`); KILL, as a wedged or stopped one ignores TERM. */
async function killMasterAt(controlPath: string): Promise<void> {
  await execa('pkill', ['-KILL', '-f', '--', `-M -S ${controlPath}`], { reject: false });
  await rm(controlPath, { force: true });
}

const HOST = '127.0.0.1';

/**
 * Where the cross-process forward map lives: beside the control socket, which is
 * already the one path that identifies a master. A regular file, so the ~104-byte
 * `sun_path` cap that shapes `controlSockPath` does not apply.
 */
function forwardsPath(controlPath: string): string {
  return `${controlPath}.forwards.json`;
}

interface PersistedForwards {
  /** The master these ports belong to. A different pid means a different master. */
  masterPid: number;
  /** remotePort -> localPort. */
  forwards: Record<string, number>;
}

async function readForwards(controlPath: string, masterPid: number): Promise<Map<number, number>> {
  try {
    const raw = JSON.parse(await readFile(forwardsPath(controlPath), 'utf8')) as PersistedForwards;
    // A restarted master reuses the socket path but not its forwards, so a pid
    // mismatch invalidates the whole map rather than handing out dead ports.
    if (raw.masterPid !== masterPid) return new Map();
    return new Map(Object.entries(raw.forwards).map(([r, l]) => [Number(r), l]));
  } catch {
    return new Map();
  }
}

async function writeForwards(
  controlPath: string,
  masterPid: number,
  forwards: Map<number, number>,
): Promise<void> {
  const body: PersistedForwards = {
    masterPid,
    forwards: Object.fromEntries([...forwards].map(([r, l]) => [String(r), l])),
  };
  try {
    await writeFile(forwardsPath(controlPath), JSON.stringify(body), { mode: 0o600 });
  } catch {
    // Losing the map costs an extra forward, never correctness — never fatal.
  }
}

/**
 * Is something accepting connections on this local port?
 *
 * Belt-and-braces on top of the pid check: a forward normally lives as long as
 * its master, but `-O cancel` can remove one, and handing back a port nothing
 * listens on would look exactly like the box being down.
 */
async function isListening(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const sock = createConnection({ host: HOST, port });
    const done = (ok: boolean): void => {
      sock.destroy();
      resolvePromise(ok);
    };
    sock.setTimeout(400);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * ControlMaster socket path. It must be SHORT: a Unix domain socket path is
 * capped at ~104 bytes (`sun_path`) on macOS / ~108 on Linux, and ssh appends
 * its own `.XXXXXXXXXXXXXXXX` temp suffix (17 bytes) while creating the master.
 * The per-box ssh dir (`~/.agentbox/[ns/]boxes/<sanitized-box-id>/ssh/`) blows
 * past that for remote-docker, whose box-id embeds the SSH destination
 * (`macmini_agentbox-<project>-<hash>`). So we hang the socket off a short,
 * flat `~/.agentbox/cm/<hash>.sock` keyed by the full box ssh dir, while
 * known_hosts / keys stay in the deep per-box dir.
 */
export function controlSockPath(boxSshDir: string): string {
  const hash = createHash('sha1').update(boxSshDir).digest('hex').slice(0, 12);
  return resolve(homedir(), '.agentbox', 'cm', `${hash}.sock`);
}

export interface SshTunnelOpenOptions {
  boxId: string;
  /** Host, IP, or `~/.ssh/config` alias to connect to. */
  vpsHost: string;
  /** Remote user. Omit to let `~/.ssh/config` decide (remote-docker aliases). */
  vpsUser?: string;
  /** Absolute path to the private key. Omit to use the agent / ssh_config identities. */
  identity?: string;
  /** Non-default SSH port. */
  port?: number;
  /** Override the derived `~/.agentbox/[ns/]boxes/<box-id>/ssh/` (tests inject this). */
  boxSshDir?: string;
  /** Override the connect-timeout (default 10s — fast-fail on a dropped firewall rule). */
  connectTimeoutSeconds?: number;
}

export interface PortForward {
  localPort: number;
  remotePort: number;
}

interface BoxTunnel {
  controlPath: string;
  vpsHost: string;
  vpsUser?: string;
  identity?: string;
  port?: number;
  boxSshDir: string;
  // remotePort → localPort. Used so repeated `forward()` calls for the same
  // remote port return the same local port without re-asking sshd.
  forwards: Map<number, number>;
}

export class SshTunnelManager {
  private boxes = new Map<string, BoxTunnel>();

  /**
   * `namespace` scopes the on-disk ssh dir so sandbox-ids from different
   * providers can't collide (a droplet id and a server id are both integers).
   */
  constructor(private readonly namespace?: string) {}

  /**
   * Open the ControlMaster for `boxId`. Idempotent: if a master is already up
   * for this box (socket exists + responsive), no-op. Otherwise spawn a fresh
   * `ssh -fNT -M` and wait for the socket to appear.
   */
  async open(opts: SshTunnelOpenOptions): Promise<void> {
    const boxSshDir = opts.boxSshDir ?? defaultBoxSshDir(opts.boxId, this.namespace);
    await mkdir(boxSshDir, { recursive: true, mode: 0o700 });
    const controlPath = controlSockPath(boxSshDir);
    await mkdir(join(controlPath, '..'), { recursive: true, mode: 0o700 });
    const knownHosts = join(boxSshDir, 'known_hosts');
    const tunnel: BoxTunnel = {
      controlPath,
      vpsHost: opts.vpsHost,
      vpsUser: opts.vpsUser,
      identity: opts.identity,
      port: opts.port,
      boxSshDir,
      forwards: new Map(),
    };

    // Reuse an existing live master if the socket already responds.
    if (existsSync(controlPath) && (await this.isAlive(controlPath))) {
      this.boxes.set(opts.boxId, tunnel);
      return;
    }
    // Stale socket from a prior crashed process — remove before re-opening.
    if (existsSync(controlPath)) {
      await rm(controlPath, { force: true });
    }

    const connectTimeout = opts.connectTimeoutSeconds ?? 10;
    const argv = ['-fNT', '-M', '-S', controlPath];
    // A provider that mints its own key pins the host key too. One that rides
    // the user's `~/.ssh/config` (remote-docker) must inherit BOTH — see
    // `sshOptArgs` in ./ssh-exec.ts.
    if (opts.identity) {
      argv.push(
        '-i',
        opts.identity,
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        `UserKnownHostsFile=${knownHosts}`,
        '-o',
        'GlobalKnownHostsFile=/dev/null',
      );
    }
    if (opts.port !== undefined) {
      argv.push('-o', `Port=${String(opts.port)}`);
    }
    argv.push(
      '-o',
      'BatchMode=yes',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      `ConnectTimeout=${String(connectTimeout)}`,
      opts.vpsUser ? `${opts.vpsUser}@${opts.vpsHost}` : opts.vpsHost,
    );
    // ConnectTimeout bounds the TCP connect and the banner, not what follows
    // (key exchange, auth), so the spawn gets its own cap.
    const res = await execa('ssh', argv, {
      reject: false,
      timeout: (connectTimeout + MASTER_OPEN_GRACE_S) * 1000,
    });
    if (res.exitCode !== 0 || !existsSync(controlPath)) {
      throw new Error(
        `ssh ControlMaster failed for ${opts.boxId} (exit ${String(res.exitCode)}): ${res.stderr || res.stdout || '(no output)'}`,
      );
    }
    this.boxes.set(opts.boxId, tunnel);
  }

  /**
   * Mint (or fetch the cached) `127.0.0.1:<localPort> → remote:127.0.0.1:<remotePort>`
   * forward. Returns the local port. Idempotent per (boxId, remotePort).
   *
   * The cached entry is only returned when the underlying ControlMaster is
   * still alive — without that check we'd happily hand back a localPort that
   * stopped listening when the master died (e.g. transient network blip, host
   * sleep/wake). When the master is dead we drop ALL cached forwards for this
   * box (they all share one tunnel) and re-mint from scratch.
   */
  async forward(boxId: string, remotePort: number): Promise<number> {
    const tunnel = this.getTunnelOrThrow(boxId);
    const { alive, pid } = await this.masterState(tunnel.controlPath);
    if (!alive) {
      // Master died — every cached local port stopped listening. Drop them all;
      // callers that still hold a stale `localPort` get a fresh one next call.
      tunnel.forwards.clear();
      await rm(forwardsPath(tunnel.controlPath), { force: true });
    } else {
      const cached = tunnel.forwards.get(remotePort);
      if (cached !== undefined) return cached;
      // Not in THIS process's cache, but the master outlives any one process, so
      // a forward for this port may already exist from an earlier invocation.
      // Adopting it is what stops every command that resolves a preview URL from
      // minting another one. Needs the pid: without it we cannot tell this
      // master's forwards from a previous master's, so we mint instead.
      if (pid !== null) {
        const persisted = await readForwards(tunnel.controlPath, pid);
        const known = persisted.get(remotePort);
        if (known !== undefined && (await isListening(known))) {
          tunnel.forwards.set(remotePort, known);
          return known;
        }
      }
    }
    const localPort = await pickFreePort();
    const argv = [
      '-O',
      'forward',
      '-L',
      `${HOST}:${String(localPort)}:${HOST}:${String(remotePort)}`,
      '-S',
      tunnel.controlPath,
      'dummy', // the target host is ignored when -O is used, but argv needs one
    ];
    const res = await controlSsh(argv);
    if (res.exitCode !== 0) {
      throw new Error(
        `ssh -O forward failed for ${boxId} (exit ${String(res.exitCode)}): ${res.stderr || res.stdout || '(no output)'}`,
      );
    }
    tunnel.forwards.set(remotePort, localPort);
    if (pid !== null) {
      // Re-read before writing so a concurrent process's entries survive.
      const persisted = await readForwards(tunnel.controlPath, pid);
      persisted.set(remotePort, localPort);
      await writeForwards(tunnel.controlPath, pid, persisted);
    }
    return localPort;
  }

  /**
   * Tear down a dead ControlMaster + every cached forward for this box, then
   * re-open from scratch. Idempotent. Returns when the master is open and the
   * box's forwards map is empty (ready for fresh forward() calls).
   *
   * Use case: the cloud-poller observes ECONNREFUSED on the local port and asks
   * the backend to refresh the preview URL — that path calls into here so the
   * master + forward both come back fresh.
   */
  async refresh(opts: SshTunnelOpenOptions): Promise<void> {
    const existing = this.boxes.get(opts.boxId);
    if (existing) {
      const alive = await this.isAlive(existing.controlPath);
      if (!alive && existsSync(existing.controlPath)) {
        // Stale socket from a dead master — best-effort cleanup, then reopen.
        try {
          await rm(forwardsPath(existing.controlPath), { force: true });
          const ex = await controlSsh(['-O', 'exit', '-S', existing.controlPath, 'dummy']);
          if (ex.timedOut) await killMasterAt(existing.controlPath);
        } catch {
          // ignore — `-O exit` on a dead master can fail
        }
        await rm(existing.controlPath, { force: true });
      }
      // Either way drop the cached forwards: even if the master happened to be
      // alive, the caller asked us to refresh because *something* upstream (the
      // local port) wasn't responding.
      existing.forwards.clear();
    }
    await this.open(opts);
  }

  /** Tear down a single forward. Idempotent — unknown ports are no-ops. */
  async unforward(boxId: string, remotePort: number): Promise<void> {
    const tunnel = this.getTunnelOrThrow(boxId);
    const localPort = tunnel.forwards.get(remotePort);
    if (localPort === undefined) return;
    const argv = [
      '-O',
      'cancel',
      '-L',
      `${HOST}:${String(localPort)}:${HOST}:${String(remotePort)}`,
      '-S',
      tunnel.controlPath,
      'dummy',
    ];
    await controlSsh(argv);
    tunnel.forwards.delete(remotePort);
    // Also out of the persisted map, or the next process adopts a port that no
    // longer forwards anywhere.
    const { pid } = await this.masterState(tunnel.controlPath);
    if (pid !== null) {
      const persisted = await readForwards(tunnel.controlPath, pid);
      if (persisted.delete(remotePort)) {
        await writeForwards(tunnel.controlPath, pid, persisted);
      }
    }
  }

  /**
   * Close the ControlMaster (and all its forwards). Idempotent — if no master
   * is recorded, no-op. Removes the socket file.
   */
  async close(boxId: string): Promise<void> {
    const tunnel = this.boxes.get(boxId);
    if (!tunnel) return;
    if (existsSync(tunnel.controlPath)) {
      const ex = await controlSsh(['-O', 'exit', '-S', tunnel.controlPath, 'dummy']);
      if (ex.timedOut) await killMasterAt(tunnel.controlPath);
      await rm(forwardsPath(tunnel.controlPath), { force: true });
      await rm(tunnel.controlPath, { force: true });
    }
    this.boxes.delete(boxId);
  }

  /** Tear down every open box. */
  async closeAll(): Promise<void> {
    const ids = Array.from(this.boxes.keys());
    await Promise.all(ids.map((id) => this.close(id)));
  }

  /** Path to the ControlMaster socket for `boxId`, if open. */
  controlPath(boxId: string): string | undefined {
    return this.boxes.get(boxId)?.controlPath;
  }

  /** True if a ControlMaster is registered for `boxId` (regardless of liveness). */
  has(boxId: string): boolean {
    return this.boxes.has(boxId);
  }

  /** Per-box ssh dir (tests use this to verify the layout). */
  boxSshDir(boxId: string): string | undefined {
    return this.boxes.get(boxId)?.boxSshDir;
  }

  /** Re-open the manager record for an existing-on-disk control socket. */
  registerExisting(boxId: string, opts: SshTunnelOpenOptions): void {
    const boxSshDir = opts.boxSshDir ?? defaultBoxSshDir(opts.boxId, this.namespace);
    this.boxes.set(boxId, {
      controlPath: controlSockPath(boxSshDir),
      vpsHost: opts.vpsHost,
      vpsUser: opts.vpsUser,
      identity: opts.identity,
      port: opts.port,
      boxSshDir,
      forwards: new Map(),
    });
  }

  private async isAlive(controlPath: string): Promise<boolean> {
    return (await this.masterState(controlPath)).alive;
  }

  /**
   * Whether a master is running, and which one.
   *
   * Liveness and IDENTITY are separate answers and only the first is
   * guaranteed: `ssh -O check` exits 0 when a master answers and prints
   * `Master running (pid=NNN)`, but the pid is the only handle OpenSSH gives on
   * identity (there is no "list forwards" query) and a build that does not print
   * it still has a perfectly live master. So an unparsed pid means "alive, but
   * we cannot safely adopt its forwards" — never "dead".
   */
  private async masterState(controlPath: string): Promise<{ alive: boolean; pid: number | null }> {
    const res = await controlSsh(['-O', 'check', '-S', controlPath, 'dummy']);
    if (res.timedOut) {
      // A master that does not answer its own socket is wedged; a new one cannot
      // take the path while it holds it, so it goes.
      await killMasterAt(controlPath);
      return { alive: false, pid: null };
    }
    if (res.exitCode !== 0) return { alive: false, pid: null };
    const m = /pid=(\d+)/.exec(`${res.stderr}${res.stdout}`);
    return { alive: true, pid: m?.[1] ? Number(m[1]) : null };
  }

  private getTunnelOrThrow(boxId: string): BoxTunnel {
    const t = this.boxes.get(boxId);
    if (!t) throw new Error(`no SSH ControlMaster registered for box ${boxId}; call open() first`);
    return t;
  }
}

/**
 * Default per-box ssh dir: `~/.agentbox/[<namespace>/]boxes/<box-id>/ssh/`.
 *
 * `boxId` is sanitized because a provider may key its sandboxes by something
 * that isn't path-safe (remote-docker's sandbox-id embeds the SSH destination,
 * so it carries `@`, `:` and `/`).
 */
export function defaultBoxSshDir(boxId: string, namespace?: string): string {
  const safe = boxId.replace(/[^A-Za-z0-9._-]/g, '_');
  return namespace
    ? resolve(homedir(), '.agentbox', namespace, 'boxes', safe, 'ssh')
    : resolve(homedir(), '.agentbox', 'boxes', safe, 'ssh');
}

/**
 * The per-box ssh-dir namespace for a provider, or `undefined` for none. Kept in
 * ONE place because it is easy to get wrong: hetzner stores keys **un-namespaced**
 * (`~/.agentbox/boxes/<id>/ssh/`), digitalocean namespaces by `'digitalocean'`.
 * `null` means the provider mints no per-box keypair (e2b/vercel/daytona/docker),
 * so there is no ssh dir to read, mirror to custody, or download on adoption.
 */
export function boxSshNamespaceForProvider(provider: string): string | null | undefined {
  switch (provider) {
    case 'hetzner':
      return undefined;
    case 'digitalocean':
      return 'digitalocean';
    default:
      // remote-docker keys are keyed by an embedded SSH destination the host
      // already owns, not by a downloadable per-box key; everything else mints
      // nothing. Neither participates in SSH-key custody.
      return null;
  }
}

/**
 * The on-disk ssh dir for a provider's box, or `null` when the provider mints no
 * downloadable per-box keypair. Shared by the hub-worker custody mirror, the
 * PC-side custody push-up, and `agentbox hub pull`, so all three agree on the
 * exact path and never re-introduce a namespace mismatch.
 */
export function boxSshDirForProvider(provider: string, sandboxId: string): string | null {
  const ns = boxSshNamespaceForProvider(provider);
  if (ns === null) return null;
  return defaultBoxSshDir(sandboxId, ns);
}

/**
 * Ask the kernel for a free port in the ephemeral range: bind a fresh server on
 * `127.0.0.1:0`, capture the port the kernel assigned, and close. There's a tiny
 * race where the port could be claimed before `ssh -O forward` lands, but in
 * practice ssh's idempotent socket re-creation doesn't conflict.
 */
export async function pickFreePort(): Promise<number> {
  return new Promise((resolveOk, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, HOST, () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('could not get a free local port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolveOk(port));
    });
  });
}
