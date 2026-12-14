/**
 * One MCP server as a message pipe: newline-delimited JSON-RPC over a child's
 * stdio, or the Streamable HTTP transport for a remote server in `box`
 * placement. The aggregator and `mcp run` speak to both the same way.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

export interface McpConnection {
  send(message: unknown): void;
  onMessage(cb: (message: unknown) => void): void;
  /** Fires once, when the server is gone (child exit, transport failure). */
  onClose(cb: (why: string) => void): void;
  close(): void;
}

const liveGroups = new Set<number>();
let groupExitHook = false;
/** How long the exit hook gives a group to end on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 300;

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    // already gone
  }
}

/** SIGTERM now, SIGKILL after `graceMs` if anything in the group is left. */
function killGroup(pid: number, graceMs = 2_000): void {
  signalGroup(pid, 'SIGTERM');
  setTimeout(() => {
    if (groupAlive(pid)) signalGroup(pid, 'SIGKILL');
    if (!groupAlive(pid)) liveGroups.delete(pid);
  }, graceMs).unref();
}

function trackGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  // A group that is gone leaves the set before its id can be reused by
  // another process group, which the exit hook would then signal.
  for (const p of liveGroups) if (!groupAlive(p)) liveGroups.delete(p);
  liveGroups.add(pid);
  if (groupExitHook) return;
  groupExitHook = true;
  // `process.exit` runs no timers: end every server's group right here, and
  // wait (synchronously, briefly) before the SIGKILL that nothing survives.
  process.on('exit', () => {
    const groups = [...liveGroups].filter(groupAlive);
    for (const p of groups) signalGroup(p, 'SIGTERM');
    if (groups.length === 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KILL_GRACE_MS);
    for (const p of groups) if (groupAlive(p)) signalGroup(p, 'SIGKILL');
  });
}

/**
 * The leader exiting does not end its group (an `npx` wrapper's server may
 * outlive it): the group stays tracked until nothing in it is left.
 */
function leaderExited(pid: number | undefined): void {
  if (pid !== undefined && !groupAlive(pid)) liveGroups.delete(pid);
}

/** The process groups of the servers still running (tests). */
export function liveServerGroupsForTest(): number[] {
  return [...liveGroups];
}

/** A local stdio server: spawned with its env, stdout parsed line by line. */
export function stdioConnection(opts: {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** Where the child's stderr goes (ctl's stderr by default). */
  stderr?: NodeJS.WritableStream;
}): McpConnection {
  // Its own process group, so the whole tree (an `npx` wrapper and the server
  // it starts) can be ended together when ctl exits.
  const child: ChildProcess = spawn(opts.command, [...opts.args], {
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  trackGroup(child.pid);
  const onMessage: ((m: unknown) => void)[] = [];
  const onClose: ((why: string) => void)[] = [];
  let closed = false;
  const fireClose = (why: string) => {
    if (closed) return;
    closed = true;
    for (const cb of onClose) cb(why);
  };
  child.stderr?.pipe(opts.stderr ?? process.stderr, { end: false });
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let msg: unknown;
    try {
      msg = JSON.parse(t);
    } catch {
      return; // a server that logs to stdout: not JSON-RPC, ignore the line
    }
    for (const cb of onMessage) cb(msg);
  });
  child.on('error', (err) => fireClose(err.message));
  child.on('exit', (code, signal) => {
    leaderExited(child.pid);
    fireClose(signal ? `killed by ${signal}` : `exited with code ${String(code)}`);
  });
  child.stdin?.on('error', () => undefined);
  return {
    send: (m) => {
      if (!closed) child.stdin?.write(`${JSON.stringify(m)}\n`);
    },
    onMessage: (cb) => void onMessage.push(cb),
    onClose: (cb) => void onClose.push(cb),
    close: () => {
      child.stdin?.end();
      setTimeout(() => {
        // The leader may be gone while its group is not (an `npx` wrapper).
        if (child.pid !== undefined && groupAlive(child.pid)) killGroup(child.pid);
      }, 2000).unref();
    },
  };
}

/** Parse a text/event-stream body into the JSON payloads of its `data:` events. */
export function parseSseMessages(body: string): unknown[] {
  const out: unknown[] = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // keep-alive or a non-JSON event
    }
  }
  return out;
}

/**
 * Streamable HTTP (MCP 2025-03-26 and later): every client message is a POST;
 * a request's answer comes back as JSON or as an SSE stream on that POST. The
 * session id the server hands out on `initialize` rides every later POST.
 * Server-initiated messages outside a POST's stream (the optional GET stream)
 * are not opened: Phase 0 found agents work without them.
 */
export function httpConnection(opts: {
  url: string;
  headers: Record<string, string>;
  fetchImpl?: typeof fetch;
}): McpConnection {
  const doFetch = opts.fetchImpl ?? fetch;
  const onMessage: ((m: unknown) => void)[] = [];
  const onClose: ((why: string) => void)[] = [];
  let session: string | undefined;
  let protocolVersion: string | undefined;
  let closed = false;
  const deliver = (m: unknown) => {
    for (const cb of onMessage) cb(m);
  };
  const failRequest = (msg: unknown, why: string) => {
    const id = (msg as { id?: unknown } | null)?.id;
    if (
      (typeof id === 'string' || typeof id === 'number') &&
      (msg as { method?: unknown }).method
    ) {
      deliver({ jsonrpc: '2.0', id, error: { code: -32603, message: why } });
    }
  };
  const post = async (msg: unknown) => {
    const headers: Record<string, string> = {
      ...opts.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (session) headers['mcp-session-id'] = session;
    if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
    let res: Response;
    try {
      res = await doFetch(opts.url, { method: 'POST', headers, body: JSON.stringify(msg) });
    } catch (err) {
      failRequest(msg, `${opts.url}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) session = sid;
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      failRequest(msg, `${opts.url} answered HTTP ${String(res.status)}`);
      return;
    }
    const type = res.headers.get('content-type') ?? '';
    const messages = type.includes('text/event-stream')
      ? parseSseMessages(text)
      : text.trim()
        ? [JSON.parse(text) as unknown]
        : [];
    for (const m of messages.flatMap((x) => (Array.isArray(x) ? x : [x]))) {
      const pv = (m as { result?: { protocolVersion?: unknown } } | null)?.result?.protocolVersion;
      if (typeof pv === 'string') protocolVersion = pv;
      deliver(m);
    }
  };
  return {
    send: (m) => {
      if (closed) return;
      post(m).catch((err: unknown) =>
        failRequest(m, err instanceof Error ? err.message : String(err)),
      );
    },
    onMessage: (cb) => void onMessage.push(cb),
    onClose: (cb) => void onClose.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      if (session) {
        const headers: Record<string, string> = { ...opts.headers, 'mcp-session-id': session };
        void doFetch(opts.url, { method: 'DELETE', headers }).catch(() => undefined);
      }
      for (const cb of onClose) cb('closed');
    },
  };
}

/**
 * A library server the box does not run (`hub` / `pc` placement): each message
 * goes to the relay as `mcp.message {server, client}`, and the answer, if any,
 * comes back as the reply. Request/response only, like the `agentbox` bridge.
 *
 * `client` is this connection's own id. Every agent's aggregator numbers its
 * requests from 1, and the far end (a PC process, a hub session) is shared by
 * the box's connections, so it keys a request, and a cancel, by client and id.
 */
export function relayConnection(
  forward: (message: unknown, client: string) => Promise<unknown>,
): McpConnection {
  const client = randomUUID();
  const onMessage: ((m: unknown) => void)[] = [];
  const onClose: ((why: string) => void)[] = [];
  let closed = false;
  return {
    send: (m) => {
      if (closed) return;
      const id = (m as { id?: unknown } | null)?.id;
      forward(m, client)
        .then((reply) => {
          if (!closed && reply !== null && reply !== undefined) {
            for (const cb of onMessage) cb(reply);
          }
        })
        .catch((err: unknown) => {
          if (closed || (typeof id !== 'string' && typeof id !== 'number')) return;
          const message = err instanceof Error ? err.message : String(err);
          for (const cb of onMessage) cb({ jsonrpc: '2.0', id, error: { code: -32603, message } });
        });
    },
    onMessage: (cb) => void onMessage.push(cb),
    onClose: (cb) => void onClose.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      for (const cb of onClose) cb('closed');
    },
  };
}
