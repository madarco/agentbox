/**
 * Client for the agentbox-vz helper: spawn it detached for a box dir, find it again later by pid
 * file + socket, and send typed requests over `<boxDir>/helper.sock`.
 *
 * Wire format (native/vz-helper/ControlServer.swift): one JSON object per line each way.
 *   request   {"id": 1, "op": "state", ...args}
 *   response  {"id": 1, "ok": true, "result": {...}}
 *             {"id": 1, "ok": false, "error": {"code": "...", "message": "..."}}
 *
 * Each request opens its own connection. The helper outlives every client: a hub restart only
 * drops connections, and the next request reconnects.
 */
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { helperPaths, MAX_SOCKET_PATH_BYTES } from './paths.js';
import type { VmKind } from './vm-config.js';

export type HelperPhase = 'starting' | 'restoring' | 'running' | 'paused' | 'saving' | 'stopping';

export type VmState =
  | 'stopped'
  | 'running'
  | 'paused'
  | 'error'
  | 'starting'
  | 'pausing'
  | 'resuming'
  | 'stopping'
  | 'saving'
  | 'restoring'
  | 'unknown';

export type IpSource = 'vsock' | 'lease-name' | 'lease-mac';

export interface HelperState {
  pid: number;
  /** Source hash the running binary was built from. */
  helperVersion: string;
  kind: VmKind;
  phase: HelperPhase;
  vmState: VmState;
  startedAt: string;
  runningSince?: string;
  bootedFrom?: 'cold' | 'restore';
  /**
   * Set when a save file was present but not restored: the restore failed and the box cold booted
   * (the file goes once the guest runs), or a cold boot was asked for.
   */
  restoreError?: string;
  cpus: number;
  memoryMiB: number;
  mac: string;
  hostname?: string;
  saveSupported: boolean;
  saveUnsupportedReason?: string;
  ip?: string;
  ipSource?: IpSource;
  /** macOS only: whether the provisioned first start has happened (`<boxDir>/provisioned`). */
  provisioned?: boolean;
  /** The VM has a graphics device, so `show` can open a window (macOS always; Linux with `display`). */
  hasDisplay: boolean;
  /** The helper's window is open on this Mac. */
  windowOpen: boolean;
}

export interface ShowOptions {
  /**
   * Window title; a new window defaults to the vm.json hostname, else the box dir's name. On an
   * open window it renames it, and leaving it out keeps the current title.
   */
  title?: string;
  /**
   * The box's web URL, behind the window's Open Web button (http/https only). The button is hidden
   * while there is none; leaving it out keeps the open window's, and an empty string clears it.
   */
  webUrl?: string;
}

export interface ShowResult {
  /** The window server's window number (what `screencapture -l` takes). */
  windowId: number;
  /** False when a window was already open and was brought to the front instead. */
  opened: boolean;
}

export interface HideResult {
  /** False when no window was open. */
  closed: boolean;
}

export interface ScreenshotResult {
  path: string;
  bytes: number;
  windowId: number;
  /** PNG size in pixels. */
  width?: number;
  height?: number;
}

export interface IpResult {
  ip: string | null;
  source: IpSource | null;
}

export interface PhaseResult {
  phase: 'paused' | 'running';
  ms: number;
}

export interface SaveResult {
  path: string;
  bytes: number;
  ms: number;
}

export interface StopResult {
  reason: 'stopped' | 'guest_stopped';
  how: 'guest' | 'requestStop' | 'force';
  ms?: number;
}

/**
 * What the VM costs this Mac. The guest's memory lives in VZ's per-VM XPC service process, not
 * in the helper: `footprintMiB` is that process's `phys_footprint` (compressed pages at their
 * compressed size). It matches what a stop frees for a cold-booted VM and reads high after a
 * restore. The VM fields are absent until the VM has started.
 */
export interface MemoryResult {
  configuredMiB: number;
  /** The balloon's target. Nothing sets it (docs/plans/vz-memory-plan.md, Phase 0). */
  balloonTargetMiB?: number;
  vmPid?: number;
  footprintMiB?: number;
  residentMiB?: number;
  peakFootprintMiB?: number;
  helperFootprintMiB?: number;
}

/**
 * What this helper knows about the macOS slot limit: a running macOS VM holds one of the Mac's
 * two slots, a Linux VM none. Counting across boxes is the hub's job.
 */
export interface SlotsResult {
  kind: VmKind;
  holdsMacOSSlot: boolean;
  macOSSlotLimit: number;
}

/** `<boxDir>/helper.exit.json`, written by the helper on every exit it controls. */
export interface HelperExitRecord {
  pid: number;
  reason: 'saved' | 'stopped' | 'guest_stopped' | 'error';
  how?: StopResult['how'];
  error?: { code: string; message: string };
  at: string;
  helperVersion: string;
  bootedFrom?: 'cold' | 'restore';
  /**
   * The restore that failed before this exit. With `reason: 'error'` the cold boot after it failed
   * too, and the save file is still in the box dir for the next start.
   */
  restoreError?: string;
}

/**
 * Codes from the helper (`busy`, `save_unsupported`, `vm_limit_exceeded` when the Mac already
 * runs two macOS guests, `unsupported_host` for a macOS guest on a host older than macOS 27,
 * `provision_invalid`, ...) plus the client's
 * own: `not_running` (no socket or nobody listening), `disconnected` (the helper closed before
 * answering, usually because it exited), `timeout`, `bad_response`, `already_running`,
 * `start_failed`.
 */
export class HelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly op?: string,
  ) {
    super(message);
    this.name = 'HelperError';
  }
}

export interface RequestOptions {
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

let nextId = 1;

/** One request over a fresh connection. Exported for tests and for ops a later phase adds. */
export function helperRequest<T>(
  socketPath: string,
  op: string,
  args: Record<string, unknown> = {},
  opts: RequestOptions = {},
): Promise<T> {
  const id = nextId++;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<T>((resolvePromise, reject) => {
    let settled = false;
    let buf = '';
    const sock = createConnection({ path: socketPath });
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(() => {
      settle(() =>
        reject(
          new HelperError(
            'timeout',
            `vz helper: ${op} timed out after ${String(timeoutMs)} ms`,
            op,
          ),
        ),
      );
    }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      sock.write(`${JSON.stringify({ ...args, id, op })}\n`);
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          settle(() =>
            reject(new HelperError('bad_response', `vz helper: unparsable reply to ${op}`, op)),
          );
          return;
        }
        const m = msg as {
          id?: unknown;
          ok?: unknown;
          result?: unknown;
          error?: { code?: unknown; message?: unknown };
        };
        if (m.id !== id) continue;
        if (m.ok === true) {
          settle(() => resolvePromise(m.result as T));
        } else {
          const code = typeof m.error?.code === 'string' ? m.error.code : 'error';
          const message = typeof m.error?.message === 'string' ? m.error.message : 'unknown error';
          settle(() => reject(new HelperError(code, `vz helper: ${op}: ${message}`, op)));
        }
        return;
      }
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      const code =
        err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? 'not_running' : 'disconnected';
      settle(() => reject(new HelperError(code, `vz helper: ${op}: ${err.message}`, op)));
    });
    sock.on('close', () => {
      settle(() =>
        reject(
          new HelperError(
            'disconnected',
            `vz helper: connection closed before the reply to ${op}`,
            op,
          ),
        ),
      );
    });
  });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function readHelperPid(boxDir: string): Promise<number | null> {
  try {
    const n = Number.parseInt((await readFile(helperPaths(boxDir).pid, 'utf8')).trim(), 10);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export async function readExitRecord(boxDir: string): Promise<HelperExitRecord | null> {
  try {
    return JSON.parse(await readFile(helperPaths(boxDir).exit, 'utf8')) as HelperExitRecord;
  } catch {
    return null;
  }
}

export async function readHelperLogTail(boxDir: string, lines = 20): Promise<string> {
  try {
    const text = await readFile(helperPaths(boxDir).log, 'utf8');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

export interface StopOptions {
  /**
   * The clean stop: shut the guest down over SSH (`systemctl poweroff`, or `sudo shutdown -h now`
   * in a macOS guest). Errors are ignored, since the SSH session usually dies with the guest; what
   * counts is the helper exiting. A macOS guest ignores VZ's stop request, so without this step
   * its helper goes straight to a forced stop.
   */
  guestShutdown?: () => Promise<unknown>;
  /** How long to wait for the helper to exit after `guestShutdown`. Default 30 s. */
  guestShutdownTimeoutMs?: number;
  /** How long the helper waits on VZ's stop request before forcing. Default 30 s. */
  requestStopTimeoutMs?: number;
  /** Skip both clean steps and force the VM off. */
  force?: boolean;
}

export interface StopOutcome {
  how: StopResult['how'] | 'already_stopped';
  exit: HelperExitRecord | null;
}

export class HelperClient {
  readonly paths;

  constructor(
    readonly boxDir: string,
    readonly pid: number,
  ) {
    this.paths = helperPaths(boxDir);
  }

  request<T>(
    op: string,
    args: Record<string, unknown> = {},
    opts: RequestOptions = {},
  ): Promise<T> {
    return helperRequest<T>(this.paths.socket, op, args, opts);
  }

  state(): Promise<HelperState> {
    return this.request<HelperState>('state');
  }

  /** The guest's address, waiting up to `waitMs` for it to appear. `ip` is null on a miss. */
  ip(waitMs = 0): Promise<IpResult> {
    return this.request<IpResult>('ip', { waitMs }, { timeoutMs: waitMs + DEFAULT_TIMEOUT_MS });
  }

  pause(): Promise<PhaseResult> {
    return this.request<PhaseResult>('pause');
  }

  resume(): Promise<PhaseResult> {
    return this.request<PhaseResult>('resume');
  }

  /** What the VM costs this Mac (`MemoryResult`). */
  memory(timeoutMs = DEFAULT_TIMEOUT_MS): Promise<MemoryResult> {
    return this.request<MemoryResult>('memory', {}, { timeoutMs });
  }

  /**
   * Pause, write `<boxDir>/state.vzvmsave`, and exit. The next `spawnHelper` restores from it
   * and deletes it once the guest runs; a start that fails keeps it. Fails with `save_unsupported`
   * when the configuration cannot save; the caller then shuts the guest down instead.
   */
  async save(timeoutMs = 120_000): Promise<SaveResult> {
    const r = await this.request<SaveResult>('save', {}, { timeoutMs });
    await this.waitForExit(10_000);
    return r;
  }

  slots(): Promise<SlotsResult> {
    return this.request<SlotsResult>('slots');
  }

  /** Type into the guest's serial console (hvc0). Bake-time use: a live ISO's root shell. */
  console(data: string): Promise<{ bytes: number }> {
    return this.request<{ bytes: number }>('console', { data });
  }

  /**
   * Open the VM's window on this Mac (a `VZVirtualMachineView`, keyboard captured), or bring the
   * open one to the front. Closing it, by `hide` or by the user, leaves the VM running. Fails with
   * `no_display` for a VM with no graphics device (a Linux box without `display` in vm.json).
   */
  show(opts: ShowOptions = {}): Promise<ShowResult> {
    return this.request<ShowResult>('show', {
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.webUrl !== undefined ? { webUrl: opts.webUrl } : {}),
    });
  }

  /** Close the VM's window if one is open. The VM keeps running. */
  hide(): Promise<HideResult> {
    return this.request<HideResult>('hide');
  }

  /**
   * Capture the helper's window to a PNG at `path` (absolute; replaced if present). Fails with
   * `no_window` when no window is open, and `screenshot_failed` when the window server would not
   * capture it.
   */
  screenshot(path: string, timeoutMs = 30_000): Promise<ScreenshotResult> {
    return this.request<ScreenshotResult>('screenshot', { path }, { timeoutMs });
  }

  /**
   * Stop the VM: guest shutdown first (when given), then VZ's stop request, then force. Resolves
   * once the helper process is gone.
   */
  async stop(opts: StopOptions = {}): Promise<StopOutcome> {
    if (!isProcessAlive(this.pid))
      return { how: 'already_stopped', exit: await readExitRecord(this.boxDir) };
    if (opts.guestShutdown && !opts.force) {
      await opts.guestShutdown().catch(() => undefined);
      const exit = await this.waitForExit(opts.guestShutdownTimeoutMs ?? 30_000);
      if (exit !== undefined) return { how: exit?.how ?? 'guest', exit };
    }
    const requestStopTimeoutMs = opts.requestStopTimeoutMs ?? 30_000;
    let how: StopOutcome['how'] = 'force';
    try {
      const r = await this.request<StopResult>(
        'stop',
        { force: opts.force === true, timeoutMs: requestStopTimeoutMs },
        { timeoutMs: requestStopTimeoutMs + 30_000 },
      );
      how = r.how;
    } catch (err) {
      // The helper may have exited between the check and the request (the guest stopped on its own).
      if (!(err instanceof HelperError) || !['not_running', 'disconnected'].includes(err.code))
        throw err;
      how = 'already_stopped';
    }
    const exit = await this.waitForExit(15_000);
    if (exit === undefined) {
      throw new HelperError(
        'timeout',
        `vz helper pid ${String(this.pid)} did not exit after stop`,
        'stop',
      );
    }
    return { how: exit?.how ?? how, exit };
  }

  /**
   * Wait for the helper process to exit. Resolves with its exit record (null if it died without
   * writing one), or undefined if it is still running at the deadline.
   */
  async waitForExit(timeoutMs: number): Promise<HelperExitRecord | null | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (isProcessAlive(this.pid)) {
      if (Date.now() >= deadline) return undefined;
      await delay(100);
    }
    const rec = await readExitRecord(this.boxDir);
    return rec && rec.pid === this.pid ? rec : null;
  }
}

export type HelperProbe =
  | { status: 'running'; client: HelperClient; state: HelperState }
  | { status: 'unresponsive'; pid: number; error: HelperError }
  | { status: 'exited'; exit: HelperExitRecord | null };

/**
 * Whether `pid` is the helper of `boxDir`: its command line is `agentbox-vz run <boxDir> ...`.
 * After a host reboot the pid file outlives the helper and the number can belong to anything,
 * which must never be taken for a wedged helper and killed. When `ps` cannot answer, the pid is
 * assumed to be the helper (the conservative reading: unresponsive, not gone).
 */
export function isHelperPidFor(pid: number, boxDir: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile('ps', ['-ww', '-o', 'args=', '-p', String(pid)], (err, stdout) => {
      if (err) {
        // ps exits 1 when the pid is gone; any other failure says nothing about the pid.
        resolvePromise((err as { code?: unknown }).code !== 1);
        return;
      }
      const args = String(stdout).trim();
      resolvePromise(args.includes(` run ${boxDir} `) || args.endsWith(` run ${boxDir}`));
    });
  });
}

export interface ProbeOptions {
  timeoutMs?: number;
  /** Injectable for tests; default `isHelperPidFor`. */
  isHelperPid?: (pid: number, boxDir: string) => Promise<boolean>;
}

/**
 * What is running for this box dir. `running` needs a live pid from the pid file AND a socket
 * that answers `state` with that pid, so a recycled pid is never taken for the helper.
 * `unresponsive` is a live helper process whose socket does not answer (wedged). A live pid
 * that is not this box's helper (recycled after a reboot or a crash) reads as `exited`.
 */
export async function probeHelper(boxDir: string, opts: ProbeOptions = {}): Promise<HelperProbe> {
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const isHelperPid = opts.isHelperPid ?? isHelperPidFor;
  const pid = await readHelperPid(boxDir);
  if (pid === null || !isProcessAlive(pid)) {
    return { status: 'exited', exit: await readExitRecord(boxDir) };
  }
  const client = new HelperClient(boxDir, pid);
  let error: HelperError;
  try {
    const state = await client.request<HelperState>('state', {}, { timeoutMs });
    if (state.pid === pid) return { status: 'running', client, state };
    error = new HelperError(
      'bad_response',
      `helper.sock answered for pid ${String(state.pid)}, pid file says ${String(pid)}`,
    );
  } catch (err) {
    error = err instanceof HelperError ? err : new HelperError('error', String(err));
  }
  if (!(await isHelperPid(pid, boxDir))) {
    return { status: 'exited', exit: await readExitRecord(boxDir) };
  }
  return { status: 'unresponsive', pid, error };
}

/** Reconnect to a running helper (after a hub restart), or null when none runs for the box. */
export async function connectHelper(boxDir: string): Promise<HelperClient | null> {
  const p = await probeHelper(boxDir);
  return p.status === 'running' ? p.client : null;
}

export interface SpawnHelperOptions {
  /** The built helper binary (`ensureHelperBinary().path`). */
  binary: string;
  boxDir: string;
  /** Boot cold, discarding any save file. */
  cold?: boolean;
  /** How long to wait for the VM to reach running/paused. Default 60 s. */
  readyTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn `agentbox-vz run <boxDir>` in its own session (setsid via `detached`), stdio appended to
 * `<boxDir>/helper.log`, and wait until the VM runs. The helper is not tied to this process: it
 * keeps the VM when the caller exits.
 */
export async function spawnHelper(opts: SpawnHelperOptions): Promise<HelperClient> {
  const paths = helperPaths(opts.boxDir);
  const sockBytes = Buffer.byteLength(paths.socket);
  if (sockBytes > MAX_SOCKET_PATH_BYTES) {
    throw new HelperError(
      'socket_path_too_long',
      `vz: ${paths.socket} is ${String(sockBytes)} bytes; a unix socket path is at most ${String(MAX_SOCKET_PATH_BYTES)}`,
    );
  }
  const existing = await probeHelper(opts.boxDir);
  if (existing.status !== 'exited') {
    const pid = existing.status === 'running' ? existing.client.pid : existing.pid;
    throw new HelperError(
      'already_running',
      `vz: a helper (pid ${String(pid)}) already runs for ${opts.boxDir}`,
    );
  }

  await mkdir(opts.boxDir, { recursive: true, mode: 0o700 });
  const logFd = openSync(paths.log, 'a', 0o600);
  let exited = false;
  let child;
  try {
    child = spawn(opts.binary, ['run', opts.boxDir, ...(opts.cold ? ['--cold'] : [])], {
      cwd: opts.boxDir,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: opts.env ?? process.env,
    });
  } finally {
    closeSync(logFd);
  }
  child.on('exit', () => {
    exited = true;
  });
  const spawnError = new Promise<Error>((res) => child.once('error', res));
  child.unref();
  const pid = child.pid;
  if (pid === undefined) {
    const err = await spawnError;
    throw new HelperError('start_failed', `vz: could not spawn ${opts.binary}: ${err.message}`);
  }

  const client = new HelperClient(opts.boxDir, pid);
  const deadline = Date.now() + (opts.readyTimeoutMs ?? 60_000);
  let last = '';
  while (Date.now() < deadline) {
    if (exited || !isProcessAlive(pid)) {
      await delay(50);
      const rec = await readExitRecord(opts.boxDir);
      const tail = await readHelperLogTail(opts.boxDir);
      const code = rec?.pid === pid && rec.error ? rec.error.code : 'start_failed';
      const why =
        rec?.pid === pid && rec.error ? rec.error.message : 'the helper exited during start';
      throw new HelperError(code, `vz: ${why}${tail ? `\n--- helper.log ---\n${tail}` : ''}`);
    }
    try {
      const st = await client.request<HelperState>('state', {}, { timeoutMs: 2_000 });
      if (st.pid === pid && (st.phase === 'running' || st.phase === 'paused')) return client;
      last = st.phase;
    } catch (err) {
      if (
        !(err instanceof HelperError) ||
        !['not_running', 'disconnected', 'timeout'].includes(err.code)
      ) {
        throw err;
      }
    }
    await delay(100);
  }
  throw new HelperError(
    'timeout',
    `vz: the helper (pid ${String(pid)}) did not reach running within ${String(opts.readyTimeoutMs ?? 60_000)} ms${last ? ` (last phase ${last})` : ''}`,
  );
}
