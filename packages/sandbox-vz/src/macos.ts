/**
 * macOS guests: the box dir's platform files, the host version gate, the IPSW (latest supported
 * build, resumable download) and `agentbox-vz install-macos` driven with parsed progress.
 *
 * The first boot after the install is an ordinary `spawnHelper` with `kind: "macos"` and a
 * `provision` block in vm.json (see `VmProvision`).
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execa } from 'execa';
import { HelperError } from './helper-client.js';
import { vzHome } from './paths.js';

/** The macOS 27 guest provisioning API is what makes an unattended first boot possible. */
export const MACOS_GUEST_MIN_HOST_MAJOR = 27;

/** VZ refuses a third running macOS guest per Mac (VZErrorDomain 6, `vm_limit_exceeded`). */
export const MACOS_SLOT_LIMIT = 2;

/** `~/.agentbox/vz/ipsw`, shared by every bake of the same build. */
export function ipswDir(home?: string): string {
  return join(vzHome(home), 'ipsw');
}

/** Files a macOS box dir holds beside the helper's own. Names fixed by native/vz-helper/MacGuest.swift. */
export interface MacosPaths {
  /** VZMacHardwareModel, written by the install. Copied to clones. */
  hardwareModel: string;
  /** The guest's NVRAM, paired with the hardware model. Cloned with the disk. */
  auxStorage: string;
  /** VZMacMachineIdentifier. A clone drops it to boot with a new serial number and UUIDs. */
  machineId: string;
  /** The NIC's MAC. A clone drops it too. */
  mac: string;
  /** Present once the provisioned first start happened. */
  provisioned: string;
  /** The install's default disk. */
  disk: string;
}

export function macosPaths(boxDir: string): MacosPaths {
  return {
    hardwareModel: join(boxDir, 'hardware-model'),
    auxStorage: join(boxDir, 'aux.img'),
    machineId: join(boxDir, 'machine-id'),
    mac: join(boxDir, 'mac'),
    provisioned: join(boxDir, 'provisioned'),
    disk: join(boxDir, 'disk.raw'),
  };
}

/** `sw_vers -productVersion`, e.g. `27.2.1`. */
export async function hostMacOSVersion(): Promise<string> {
  const r = await execa('sw_vers', ['-productVersion']);
  return r.stdout.trim();
}

/**
 * Refuse macOS guests on a host older than macOS 27, before any 25 GB download. The helper makes
 * the same check (`unsupported_host`); this one lets a caller fail early.
 */
export function assertMacOSGuestHost(productVersion: string): void {
  const major = Number.parseInt(productVersion.split('.')[0] ?? '', 10);
  if (!Number.isInteger(major) || major < MACOS_GUEST_MIN_HOST_MAJOR) {
    throw new HelperError(
      'unsupported_host',
      `vz: macOS guests need macOS ${String(MACOS_GUEST_MIN_HOST_MAJOR)} or later on the host; this Mac runs ${productVersion || 'an unknown version'}. The unattended first boot uses the macOS ${String(MACOS_GUEST_MIN_HOST_MAJOR)} guest provisioning API.`,
    );
  }
}

export interface IpswInfo {
  url: string;
  build: string;
  osVersion: string;
  /** False when this Mac cannot install the image. */
  supported: boolean;
  minimumCPUs?: number;
  minimumMemoryMiB?: number;
}

/** One line of `install-macos` / `ipsw-latest` output. */
export type InstallEvent =
  | ({ event: 'image' } & Omit<IpswInfo, 'url'>)
  | { event: 'progress'; percent: number }
  | ({
      event: 'done';
      ms: number;
      diskPath: string;
      /** Allocated, not apparent: the disk is sparse. */
      diskBytes: number;
      diskGiB: number;
    } & Omit<IpswInfo, 'url'>)
  | ({ event: 'ipsw' } & IpswInfo)
  | { event: 'error'; code: string; message: string };

export type InstallDone = Extract<InstallEvent, { event: 'done' }>;

/** Parse one stdout line; null for anything that is not an event object. */
export function parseInstallEvent(line: string): InstallEvent | null {
  const t = line.trim();
  if (!t.startsWith('{')) return null;
  try {
    const obj = JSON.parse(t) as { event?: unknown };
    return typeof obj.event === 'string' ? (obj as InstallEvent) : null;
  } catch {
    return null;
  }
}

interface RunResult {
  events: InstallEvent[];
  exitCode: number | null;
  stderr: string;
}

function runHelperCommand(
  binary: string,
  args: string[],
  onEvent: (e: InstallEvent) => void,
  signal?: AbortSignal,
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const events: InstallEvent[] = [];
    let stderr = '';
    const onAbort = (): void => {
      child.kill('SIGTERM');
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      stderr = (stderr + d).slice(-8000);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const e = parseInstallEvent(line);
      if (!e) return;
      events.push(e);
      onEvent(e);
    });
    child.once('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(new HelperError('start_failed', `vz: could not run ${binary}: ${err.message}`));
    });
    // 'close' waits for stdout to drain, so every event line has been seen.
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolvePromise({ events, exitCode: code, stderr });
    });
  });
}

function failureFrom(r: RunResult, what: string): HelperError {
  const err = r.events.find(
    (e): e is Extract<InstallEvent, { event: 'error' }> => e.event === 'error',
  );
  if (err) return new HelperError(err.code, `vz: ${what}: ${err.message}`);
  const tail = r.stderr.trim().split('\n').slice(-10).join('\n');
  return new HelperError(
    'install_failed',
    `vz: ${what} exited with ${String(r.exitCode)}${tail ? `\n${tail}` : ''}`,
  );
}

/** The newest IPSW this Mac can install, from Apple's catalog (`agentbox-vz ipsw-latest`). */
export async function latestSupportedIpsw(binary: string): Promise<IpswInfo> {
  const r = await runHelperCommand(binary, ['ipsw-latest'], () => {});
  const found = r.events.find(
    (e): e is Extract<InstallEvent, { event: 'ipsw' }> => e.event === 'ipsw',
  );
  if (r.exitCode !== 0 || !found) throw failureFrom(r, 'ipsw-latest');
  return {
    url: found.url,
    build: found.build,
    osVersion: found.osVersion,
    supported: found.supported,
    ...(found.minimumCPUs !== undefined ? { minimumCPUs: found.minimumCPUs } : {}),
    ...(found.minimumMemoryMiB !== undefined ? { minimumMemoryMiB: found.minimumMemoryMiB } : {}),
  };
}

export interface InstallMacOSOptions {
  /** The built helper binary (`ensureHelperBinary().path`). */
  binary: string;
  ipsw: string;
  /** A fresh box dir: the install refuses one whose disk already exists. */
  boxDir: string;
  /** Default `disk.raw` in the box dir. */
  diskPath?: string;
  /** Sparse disk size. Default 64. */
  diskGiB?: number;
  onEvent?: (e: InstallEvent) => void;
  /** Aborting sends SIGTERM; the helper removes the partial disk. */
  signal?: AbortSignal;
}

/**
 * Run VZMacOSInstaller into `boxDir` (about 200 s for 27.2.1 on an M3 Max). Resolves with the
 * `done` event; rejects with the helper's error code (`ipsw_unsupported`, `box_exists`,
 * `unsupported_host`, `install_failed`, `cancelled`, ...).
 */
export async function installMacOS(opts: InstallMacOSOptions): Promise<InstallDone> {
  const args = ['install-macos', opts.ipsw, opts.boxDir];
  if (opts.diskPath) args.push('--disk', opts.diskPath);
  if (opts.diskGiB !== undefined) args.push('--disk-gib', String(opts.diskGiB));
  const r = await runHelperCommand(opts.binary, args, opts.onEvent ?? (() => {}), opts.signal);
  const done = r.events.find((e): e is InstallDone => e.event === 'done');
  if (r.exitCode !== 0 || !done) throw failureFrom(r, 'install-macos');
  return done;
}

export interface DownloadProgress {
  bytes: number;
  /** Null when the server sends no length. */
  total: number | null;
}

export interface DownloadIpswOptions {
  url: string;
  /** Final path; the download goes to `<dest>.part` and is renamed when complete. */
  dest: string;
  /** Called at most every 8 MiB, and once at the end. */
  onProgress?: (p: DownloadProgress) => void;
  signal?: AbortSignal;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

export interface DownloadResult {
  path: string;
  bytes: number;
  /** Bytes already on disk from an earlier, interrupted run. */
  resumedFrom: number;
  ms: number;
}

const PROGRESS_STEP = 8 << 20;

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

// `bytes 100-199/1000`, or `bytes */1000` on a 416.
function parseContentRange(h: string | null): { start: number | null; total: number | null } {
  const m = h ? /^bytes\s+(?:(\d+)-\d+|\*)\/(\d+|\*)$/.exec(h.trim()) : null;
  if (!m) return { start: null, total: null };
  return {
    start: m[1] !== undefined ? Number(m[1]) : null,
    total: m[2] !== undefined && m[2] !== '*' ? Number(m[2]) : null,
  };
}

/**
 * Download an IPSW (about 25.6 GB for 27.2.1), resuming a `.part` file left by an interrupted
 * run with an HTTP Range request. A finished `dest` is returned as is.
 */
export async function downloadIpsw(opts: DownloadIpswOptions): Promise<DownloadResult> {
  const started = Date.now();
  const doFetch = opts.fetchImpl ?? fetch;
  const existing = await fileSize(opts.dest);
  if (existing > 0) return { path: opts.dest, bytes: existing, resumedFrom: existing, ms: 0 };

  await mkdir(dirname(opts.dest), { recursive: true });
  const part = `${opts.dest}.part`;
  let offset = await fileSize(part);
  const resumedFrom = offset;

  let res = await doFetch(opts.url, {
    headers: offset > 0 ? { Range: `bytes=${String(offset)}-` } : {},
    signal: opts.signal,
  });
  let total: number | null = null;

  if (res.status === 416 && offset > 0) {
    const { total: t } = parseContentRange(res.headers.get('content-range'));
    await res.body?.cancel();
    if (t !== null && t === offset) {
      await rename(part, opts.dest);
      opts.onProgress?.({ bytes: offset, total: t });
      return { path: opts.dest, bytes: offset, resumedFrom, ms: Date.now() - started };
    }
    // The part file does not match what the server has now: start over.
    await rm(part, { force: true });
    offset = 0;
    res = await doFetch(opts.url, { signal: opts.signal });
  }

  if (res.status === 206) {
    const cr = parseContentRange(res.headers.get('content-range'));
    if (cr.start !== offset) {
      await res.body?.cancel();
      throw new HelperError(
        'download_failed',
        `vz: ${opts.url} answered a range from ${String(cr.start)}, expected ${String(offset)}`,
      );
    }
    total = cr.total;
  } else if (res.status === 200) {
    // The server ignored the range (or there was none): the body starts at byte 0.
    offset = 0;
    const len = res.headers.get('content-length');
    total = len ? Number(len) : null;
  } else {
    await res.body?.cancel();
    throw new HelperError(
      'download_failed',
      `vz: downloading ${opts.url} failed: HTTP ${String(res.status)}`,
    );
  }
  if (!res.body) throw new HelperError('download_failed', `vz: ${opts.url} sent no body`);

  let bytes = offset;
  let reported = offset;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes - reported >= PROGRESS_STEP) {
        reported = bytes;
        opts.onProgress?.({ bytes, total });
      }
      cb(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>),
    counter,
    createWriteStream(part, { flags: offset > 0 ? 'a' : 'w', mode: 0o644 }),
    { signal: opts.signal },
  );
  if (total !== null && bytes !== total) {
    throw new HelperError(
      'download_incomplete',
      `vz: ${opts.url} ended at ${String(bytes)} of ${String(total)} bytes; run again to resume`,
    );
  }
  await rename(part, opts.dest);
  opts.onProgress?.({ bytes, total });
  return { path: opts.dest, bytes, resumedFrom, ms: Date.now() - started };
}
