/**
 * The E2B exec path, split into phases that each fail fast.
 *
 * Measured symptom (sandbox benchmark, 2026-11-28): the first exec on a fresh
 * box worked; after 10-30 minutes idle, `agentbox shell --no-tmux` sat out the
 * whole 300 s per-attempt cap, then died on the SDK's "Request handshake timed
 * out after 60000ms". By then the box had idled into a pause (the host
 * keepalive pauses an idle `timeoutModel: 'inactivity'` box, or E2B's own
 * `onTimeout: 'pause'` fires). `Sandbox.connect` resumes it, but the command
 * was sent straight away on one budget covering connect + resume + the
 * command, so an envd that was not answering yet just burned that budget.
 *
 * So: connect (resumes a paused box) under its own bound, then, unless this
 * process ran something on the box a moment ago, a tiny `true` probe with a
 * short handshake timeout, reconnecting between tries. Only once envd answers
 * does the real command run, with the caller's (long) command timeout.
 */

/** The slice of the SDK sandbox exec needs. */
export interface ExecSandbox {
  commands: {
    run(
      cmd: string,
      opts: {
        cwd?: string;
        envs?: Record<string, string>;
        user?: string;
        timeoutMs?: number;
        requestTimeoutMs?: number;
      },
    ): Promise<{ exitCode: number; stdout?: string; stderr?: string }>;
  };
  /**
   * The files API. It goes to envd without spawning a process, so it still
   * answers on a box too short of memory to start one: used to tell an
   * out-of-memory box from one that is still resuming.
   */
  files?: {
    read(path: string, opts?: { user?: string; requestTimeoutMs?: number }): Promise<string>;
  };
}

export interface E2bExecDeps {
  /** `Sandbox.connect`: resumes a paused sandbox and returns a fresh handle. */
  connect: (sandboxId: string) => Promise<ExecSandbox>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Test hook: shorter phase bounds. */
  limits?: { connectMs?: number; probeMs?: number };
}

export interface E2bExecRequest {
  sandboxId: string;
  cmd: string;
  user: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Command timeout: how long the command itself may run. */
  timeoutMs: number;
}

export const CONNECT_TIMEOUT_MS = 90_000;
export const PROBE_TIMEOUT_MS = 15_000;
export const PROBE_ATTEMPTS = 3;
const PROBE_BACKOFF_MS = 2_000;
/** Handshake bound for the real command: envd answered the probe, so this is generous. */
const COMMAND_HANDSHAKE_MS = 30_000;
/** A box this process ran a command on within this window is not re-probed. */
const RECENT_OK_MS = 30_000;

/**
 * Upper bound on everything `runE2bExec` does besides the command itself: every
 * connect, probe and backoff, plus the command handshake. The caller's outer
 * per-attempt race must exceed this, or it could fire mid-attempt and start a
 * second attempt while the first one still goes on to run the command.
 */
export const EXEC_OVERHEAD_MS =
  PROBE_ATTEMPTS * (CONNECT_TIMEOUT_MS + PROBE_TIMEOUT_MS + 2_000 + PROBE_BACKOFF_MS) +
  COMMAND_HANDSHAKE_MS +
  10_000;

const lastOkAt = new Map<string, number>();

/** Test hook. */
export function resetE2bExecHealth(): void {
  lastOkAt.clear();
}

class PhaseTimeoutError extends Error {
  constructor(phase: string, ms: number) {
    super(`${phase} timed out after ${String(ms)}ms`);
    this.name = 'PhaseTimeoutError';
  }
}

async function bounded<T>(p: Promise<T>, ms: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_r, reject) => {
        timer = setTimeout(() => reject(new PhaseTimeoutError(phase, ms)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A non-zero exit is an answer: envd ran the command. */
function isCommandExit(err: unknown): err is Error & {
  exitCode: number;
  stdout?: string;
  stderr?: string;
} {
  return err instanceof Error && err.name === 'CommandExitError';
}

async function connectBounded(deps: E2bExecDeps, sandboxId: string): Promise<ExecSandbox> {
  const ms = deps.limits?.connectMs ?? CONNECT_TIMEOUT_MS;
  try {
    return await bounded(deps.connect(sandboxId), ms, 'connect');
  } catch (err) {
    // Not-found and auth errors keep their own type; the caller maps them.
    if (!(err instanceof PhaseTimeoutError)) throw err;
    throw new Error(
      `e2b: sandbox ${sandboxId} did not come back within ${String(ms / 1000)}s ` +
        `(connect/resume). It may be stuck resuming; check \`agentbox status\`, or stop and start the box.`,
    );
  }
}

/** The `/proc/meminfo` fields that tell an out-of-memory box apart, in MiB. */
export interface MemInfo {
  totalMib: number;
  availableMib: number;
  swapTotalMib: number;
}

export function parseMemInfo(text: string): MemInfo | undefined {
  const kb = (key: string): number | undefined => {
    const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const total = kb('MemTotal');
  const available = kb('MemAvailable');
  if (total === undefined || available === undefined) return undefined;
  return {
    totalMib: Math.round(total / 1024),
    availableMib: Math.round(available / 1024),
    swapTotalMib: Math.round((kb('SwapTotal') ?? 0) / 1024),
  };
}

/** Under this much available memory (or 5% of RAM), a box cannot start a process. */
const LOW_MEMORY_MIB = 128;

/**
 * Why a box that does not start commands is stuck, from a read of
 * `/proc/meminfo` over the files API (no process spawn). The live finding that
 * shaped this: a box "hung after idle" was not paused at all, it was out of
 * memory (12 MB available of 4 GB, no swap) after its own boot build ran.
 */
export async function diagnoseUnresponsive(sb: ExecSandbox, timeoutMs: number): Promise<string> {
  if (!sb.files) return 'It may still be resuming, or be out of memory.';
  let mem: MemInfo | undefined;
  try {
    const text = await bounded(
      sb.files.read('/proc/meminfo', { user: 'root', requestTimeoutMs: timeoutMs }),
      timeoutMs + 2_000,
      'meminfo',
    );
    mem = parseMemInfo(text);
  } catch {
    return 'Its memory could not be read either: it may still be resuming, or be out of memory.';
  }
  if (!mem) return 'It may still be resuming, or be out of memory.';
  const figures =
    `${String(mem.availableMib)} MiB available of ${String(mem.totalMib)} MiB, ` +
    (mem.swapTotalMib > 0 ? `${String(mem.swapTotalMib)} MiB swap` : 'no swap');
  if (mem.availableMib < Math.max(LOW_MEMORY_MIB, mem.totalMib * 0.05)) {
    return (
      `The box is out of memory (${figures}): something in it, often its own ` +
      '`agentbox.yaml` boot tasks, used it all. A larger template or `box.swap` gives it room.'
    );
  }
  return `Memory looks fine (${figures}), so it may still be resuming.`;
}

/**
 * Run `req.cmd`, resuming and re-checking the box first. Returns the command's
 * result (a non-zero exit is a result, not an error). Throws a clear error when
 * the box cannot be reached, within roughly connect + 3 probes, never a 300 s
 * wait on a dead connection.
 */
export async function runE2bExec(
  deps: E2bExecDeps,
  req: E2bExecRequest,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const probeMs = deps.limits?.probeMs ?? PROBE_TIMEOUT_MS;

  let sb = await connectBounded(deps, req.sandboxId);

  const recent = now() - (lastOkAt.get(req.sandboxId) ?? -Infinity) < RECENT_OK_MS;
  if (!recent) {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
      try {
        await bounded(
          sb.commands.run('true', {
            user: req.user,
            timeoutMs: probeMs,
            requestTimeoutMs: probeMs,
          }),
          probeMs + 2_000,
          'probe',
        );
        lastErr = undefined;
        break;
      } catch (err) {
        if (isCommandExit(err)) {
          lastErr = undefined;
          break;
        }
        lastErr = err;
        if (attempt === PROBE_ATTEMPTS) break;
        // A stale connection, or envd still waking after a resume: wait, then
        // take a fresh handle rather than reusing the one that did not answer.
        await sleep(PROBE_BACKOFF_MS);
        sb = await connectBounded(deps, req.sandboxId);
      }
    }
    if (lastErr !== undefined) {
      lastOkAt.delete(req.sandboxId);
      const why = await diagnoseUnresponsive(sb, probeMs);
      throw new Error(
        `e2b: sandbox ${req.sandboxId} is not answering commands ` +
          `(${String(PROBE_ATTEMPTS)} tries, ${String(probeMs / 1000)}s each, reconnecting ` +
          `between them; last error: ${msgOf(lastErr)}). ${why} ` +
          'Check `agentbox status <box>`; stopping and starting the box clears either case.',
      );
    }
  }

  try {
    const r = await sb.commands.run(req.cmd, {
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.env !== undefined ? { envs: req.env } : {}),
      user: req.user,
      timeoutMs: req.timeoutMs,
      requestTimeoutMs: COMMAND_HANDSHAKE_MS,
    });
    lastOkAt.set(req.sandboxId, now());
    return { exitCode: r.exitCode, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } catch (err) {
    // commands.run throws on non-zero exit with the result hanging off the
    // error. Map it back: the exec contract returns exit=1, it does not throw.
    if (isCommandExit(err)) {
      lastOkAt.set(req.sandboxId, now());
      return { exitCode: err.exitCode, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
    lastOkAt.delete(req.sandboxId);
    throw err;
  }
}
