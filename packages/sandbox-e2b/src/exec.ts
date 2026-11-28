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
      throw new Error(
        `e2b: sandbox ${req.sandboxId} is not answering commands ` +
          `(${String(PROBE_ATTEMPTS)} tries, ${String(probeMs / 1000)}s each, reconnecting ` +
          `between them; last error: ${msgOf(lastErr)}). It may still be resuming: retry in a ` +
          `minute, or stop and start the box.`,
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
