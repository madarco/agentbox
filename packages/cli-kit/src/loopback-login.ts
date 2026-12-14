/**
 * An agent's native browser login, run in a throwaway container, with its
 * localhost OAuth callback carried in from this computer.
 *
 * An agent's own browser sign-in (`codex login`) starts a listener on
 * `localhost:<port>` inside the container and prints an authorize URL whose
 * `redirect_uri` names it. The browser on this computer is redirected to its
 * own `localhost:<port>`, where nothing listens. This binds that same port here
 * for the length of the login and pipes each connection into the container's
 * loopback (the box-links forward: `@agentbox/sandbox-core` link-forward).
 *
 * Fails closed on every path: a port already taken here, a URL with no
 * loopback callback, a denied or abandoned approval, a timeout, a cancel, or a
 * login that exits 0 without a NEW credential. There is no fallback to another
 * sign-in method, and the container is removed whatever happens (it is named,
 * so `docker rm -f` reaches it even when the `docker run` client is gone).
 *
 * No pty and no keystrokes: the flow completes in the browser, so it needs no
 * terminal and no node-pty prebuild.
 */
import { spawn } from 'node:child_process';
import {
  childProcessStream,
  detectLoopbackCallback,
  dockerPortPipeArgv,
  openCallbackForward,
  type BoxPortDial,
  type CallbackForward,
  type OpenForwardOptions,
  type OpenForwardResult,
} from '@agentbox/sandbox-core';
import { stripAnsi } from './agent-login-specs.js';

export const LOOPBACK_LOGIN_URL_TIMEOUT_MS = 60_000;
export const LOOPBACK_LOGIN_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CAP = 64 * 1024;

export type LoopbackLoginFailure =
  /** The callback port is taken on this computer. */
  | 'port-in-use'
  /** The forward could not bind for another reason. */
  | 'bind-failed'
  /** The login never printed an authorize URL. */
  | 'no-url'
  /** The URL it printed has no loopback `redirect_uri` to carry. */
  | 'no-callback'
  /** The agent refused the URL it printed (`checkUrl`). */
  | 'unsupported-url'
  /** Cancelled here (Ctrl+C). */
  | 'cancelled'
  /** Nobody approved within the approval timeout. */
  | 'timeout'
  /** The login exited non-zero: approval denied, token exchange failed, … */
  | 'failed'
  /** The login exited 0 but the credential is missing or unchanged. */
  | 'no-credentials';

export type LoopbackLoginResult =
  | { ok: true }
  | { ok: false; reason: LoopbackLoginFailure; error: string };

/** The running `docker run` of the login. */
export interface LoopbackLoginProcess {
  /** Every chunk of stdout and stderr, as text. */
  onOutput(cb: (chunk: string) => void): void;
  /** Resolves with the exit code (1 when killed by a signal or it failed to start). */
  readonly exited: Promise<number>;
  kill(): void;
}

export interface LoopbackLoginOptions {
  agent: string;
  /** The container's name; the argv must create it with `--name <container>`. */
  container: string;
  /** `docker run …` argv (without `docker`), not interactive: no `-t`. */
  dockerArgv: string[];
  /** The authorize URL in the output so far, or null while there is none yet. */
  detectUrl(output: string): string | null;
  /**
   * Why the detected URL must not be shown or its callback carried, null when
   * it is fine. Checked before the forward opens.
   */
  checkUrl?(url: string): string | null;
  /**
   * The credential as the login's volume holds it (its content, or a hash of
   * it), null when there is none. Read before and after: a login that leaves
   * it unchanged did not sign in.
   */
  readCredential(): Promise<string | null>;
  /** True when the credential read after the login is a usable login of the expected kind. */
  isUsable(credential: string): boolean;
  /** Show the URL (and that the callback is carried) to the user. */
  onUrl(url: string, port: number): void;
  /** Cancels the login: the result is `cancelled`. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  urlTimeoutMs?: number;
  approvalTimeoutMs?: number;
  /** Test seams. */
  spawnLogin?: (dockerArgv: string[]) => LoopbackLoginProcess;
  openForward?: (o: OpenForwardOptions) => Promise<OpenForwardResult>;
  dial?: (container: string, port: number) => BoxPortDial;
  removeContainer?: (container: string) => Promise<void>;
}

/** The default {@link LoopbackLoginProcess}: `docker run` with piped output. */
export function spawnDockerLogin(dockerArgv: string[]): LoopbackLoginProcess {
  // Its own process group: a Ctrl+C at the terminal reaches this process (which
  // cancels and cleans up), not the docker client, so the outcome is decided
  // in one place.
  const child = spawn('docker', dockerArgv, {
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const listeners: Array<(chunk: string) => void> = [];
  const emit = (b: Buffer): void => {
    const s = b.toString('utf8');
    for (const l of listeners) l(s);
  };
  child.stdout?.on('data', emit);
  child.stderr?.on('data', emit);
  const exited = new Promise<number>((resolve) => {
    child.once('error', (err) => {
      // No docker binary, for one: say so instead of a bare exit code.
      for (const l of listeners) l(`docker: ${err.message}\n`);
      resolve(1);
    });
    child.once('exit', (code) => resolve(typeof code === 'number' ? code : 1));
  });
  return {
    onOutput: (cb) => listeners.push(cb),
    exited,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    },
  };
}

function dockerRmForce(container: string): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn('docker', ['rm', '-f', container], { stdio: 'ignore' });
    child.once('error', () => resolve());
    child.once('exit', () => resolve());
  });
}

/** A container name nothing else uses: `<prefix>-<8 hex>`. */
export function loginContainerName(prefix: string): string {
  return `${prefix}-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
}

/** The last meaningful line(s) of the login's output, for an error message. */
export function outputTail(output: string): string {
  const lines = stripAnsi(output)
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    // The authorize URL is long and says nothing about why it failed.
    .filter((l) => l.length > 0 && !/^https?:\/\//.test(l));
  const tail = lines.slice(-2).join(' ');
  return tail.length > 240 ? tail.slice(-240) : tail;
}

type Outcome =
  | { kind: 'url'; url: string }
  | { kind: 'exit'; code: number }
  | { kind: 'abort' }
  | { kind: 'timeout' };

export async function runLoopbackLogin(opts: LoopbackLoginOptions): Promise<LoopbackLoginResult> {
  const log = opts.log ?? ((): void => {});
  const spawnLogin = opts.spawnLogin ?? spawnDockerLogin;
  const openForward = opts.openForward ?? openCallbackForward;
  const dial =
    opts.dial ??
    ((c: string, port: number) => () => childProcessStream(dockerPortPipeArgv(c, port)));
  const removeContainer = opts.removeContainer ?? dockerRmForce;
  const fail = (reason: LoopbackLoginFailure, error: string): LoopbackLoginResult => {
    log(`failed (${reason}): ${error}`);
    return { ok: false, reason, error };
  };

  if (opts.signal?.aborted) return fail('cancelled', 'sign-in cancelled');
  const before = await opts.readCredential();

  let output = '';
  let forward: CallbackForward | undefined;
  let timer: NodeJS.Timeout | undefined;
  const arm = (ms: number, deliver: (o: Outcome) => void): void => {
    clearTimeout(timer);
    timer = setTimeout(() => deliver({ kind: 'timeout' }), ms);
  };
  let onAbort: (() => void) | undefined;
  const proc = spawnLogin(opts.dockerArgv);
  log(`spawned: docker ${opts.dockerArgv.join(' ')}`);
  try {
    // One race for both waits: the URL (or an early exit), then the exit.
    let wake: ((o: Outcome) => void) | undefined;
    const next = (): Promise<Outcome> =>
      new Promise((resolve) => {
        wake = resolve;
      });
    const deliver = (o: Outcome): void => {
      const w = wake;
      wake = undefined;
      w?.(o);
    };
    let urlSeen: string | null = null;
    let exitCode: number | null = null;
    let aborted = false;
    proc.onOutput((chunk) => {
      output += chunk;
      if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP);
      if (urlSeen === null) {
        const url = opts.detectUrl(output);
        if (url) {
          urlSeen = url;
          deliver({ kind: 'url', url });
        }
      }
    });
    void proc.exited.then((code) => {
      exitCode = code;
      deliver({ kind: 'exit', code });
    });
    if (opts.signal) {
      onAbort = (): void => {
        aborted = true;
        deliver({ kind: 'abort' });
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const pending = (): Outcome | null => {
      if (aborted) return { kind: 'abort' };
      if (exitCode !== null) return { kind: 'exit', code: exitCode };
      return null;
    };

    // 1. The authorize URL.
    let first: Outcome;
    if (urlSeen !== null) first = { kind: 'url', url: urlSeen };
    else {
      const p = pending();
      if (p) first = p;
      else {
        const waiting = next();
        arm(opts.urlTimeoutMs ?? LOOPBACK_LOGIN_URL_TIMEOUT_MS, deliver);
        first = await waiting;
        clearTimeout(timer);
      }
    }
    if (first.kind === 'abort') return fail('cancelled', 'sign-in cancelled');
    if (first.kind === 'timeout') {
      return fail('no-url', `${opts.agent} login printed no sign-in URL`);
    }
    if (first.kind === 'exit') {
      const tail = outputTail(output);
      return fail(
        'no-url',
        `${opts.agent} login exited (code ${String(first.code)}) before printing a sign-in URL${tail ? ` — ${tail}` : ''}`,
      );
    }
    const url = first.url;
    const refused = opts.checkUrl?.(url) ?? null;
    if (refused) return fail('unsupported-url', refused);
    const cb = detectLoopbackCallback(url);
    if (!cb) {
      return fail(
        'no-callback',
        `${opts.agent} login printed a sign-in URL with no localhost callback to carry`,
      );
    }

    // 2. The callback port here, BEFORE the URL is shown: the redirect must
    // find a listener however fast the user signs in.
    const fwd = await openForward({
      port: cb.port,
      path: cb.path,
      dial: dial(opts.container, cb.port),
      ttlMs: opts.approvalTimeoutMs ?? LOOPBACK_LOGIN_APPROVAL_TIMEOUT_MS,
      log,
    });
    if (!fwd.ok) {
      return fwd.reason === 'port-in-use'
        ? fail(
            'port-in-use',
            `port ${String(cb.port)} is already in use on this computer, and the browser sign-in needs it for its callback; stop what listens there (another \`${opts.agent} login\`?) and try again`,
          )
        : fail('bind-failed', `could not listen on port ${String(cb.port)}: ${fwd.message}`);
    }
    forward = fwd.forward;
    // A cancel or an exit while the port was being bound: never show (or open) a dead URL.
    const early = pending();
    if (early?.kind === 'abort') return fail('cancelled', 'sign-in cancelled');
    if (early?.kind === 'exit' && early.code !== 0) {
      const tail = outputTail(output);
      return fail(
        'failed',
        `${opts.agent} login exited with code ${String(early.code)}${tail ? ` — ${tail}` : ''}`,
      );
    }
    opts.onUrl(url, cb.port);

    // 3. The login's exit, after the browser has been through the callback.
    let end = pending();
    if (!end) {
      const waiting = next();
      arm(opts.approvalTimeoutMs ?? LOOPBACK_LOGIN_APPROVAL_TIMEOUT_MS, deliver);
      end = await waiting;
    }
    if (end.kind === 'abort') return fail('cancelled', 'sign-in cancelled');
    if (end.kind === 'timeout') {
      const mins = Math.round(
        (opts.approvalTimeoutMs ?? LOOPBACK_LOGIN_APPROVAL_TIMEOUT_MS) / 60_000,
      );
      return fail('timeout', `timed out waiting for the browser sign-in (${String(mins)} min)`);
    }
    if (end.kind !== 'exit') return fail('failed', 'unexpected login state');
    if (end.code !== 0) {
      const tail = outputTail(output);
      return fail(
        'failed',
        `${opts.agent} login exited with code ${String(end.code)}${tail ? ` — ${tail}` : ''}`,
      );
    }
    const after = await opts.readCredential();
    if (after === null || !opts.isUsable(after)) {
      return fail('no-credentials', `${opts.agent} login exited without writing a usable login`);
    }
    if (after === before) {
      return fail('no-credentials', `${opts.agent} login exited without writing a new login`);
    }
    log('signed in');
    return { ok: true };
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
    forward?.close();
    proc.kill();
    await removeContainer(opts.container).catch(() => undefined);
  }
}
