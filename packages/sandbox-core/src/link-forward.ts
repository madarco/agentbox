/**
 * A temporary listener on this machine's loopback that carries one OAuth
 * callback into a box.
 *
 * The browser on the human's Mac is redirected to `http://localhost:<port>/…`
 * (see ./link-callback.ts). This binds that same port here and, per connection,
 * opens a fresh byte stream to `127.0.0.1:<port>` INSIDE the box (the provider
 * decides how: `docker exec -i`, `ssh -W` over the box's ControlMaster, …) and
 * pipes the two together. The listener is ephemeral and link-driven, unlike an
 * `agentbox.yaml` service: it closes a few seconds after the callback path has
 * been served, when the offer is dropped, or at the timeout, whichever is first.
 *
 * It binds the port the box's CLI chose, never another one: the redirect URI is
 * part of the signed authorization request, so a rewritten port would fail the
 * token exchange. A port already taken here is reported, not worked around.
 */

import { spawn } from 'node:child_process';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { Duplex } from 'node:stream';

/** How long a forward stays up when nobody calls it back. */
export const CALLBACK_FORWARD_TTL_MS = 10 * 60_000;
/** Grace after the callback path was answered, for the redirect's follow-ups (favicon, a success page's assets). */
export const CALLBACK_FORWARD_LINGER_MS = 5_000;

/** A fresh stream to the box's `127.0.0.1:<port>`; one per incoming connection. */
export type BoxPortDial = () => Promise<Duplex>;

export interface CallbackForward {
  port: number;
  /** Resolves once the listener is closed, for whatever reason. */
  readonly closed: Promise<void>;
  close(): void;
}

export type OpenForwardResult =
  | { ok: true; forward: CallbackForward }
  | { ok: false; reason: 'port-in-use' | 'bind-failed'; message: string };

export interface OpenForwardOptions {
  port: number;
  /** The redirect's path: a request for it marks the forward as used. */
  path: string;
  dial: BoxPortDial;
  ttlMs?: number;
  lingerMs?: number;
  log?: (msg: string) => void;
}

/** The request target of the first line of an HTTP request, or null. */
export function requestPath(head: Buffer): string | null {
  const line = head.toString('latin1', 0, Math.min(head.length, 4096)).split('\r\n', 1)[0] ?? '';
  const m = /^[A-Z]+ (\S+) HTTP\/\d/.exec(line);
  if (!m) return null;
  const target = m[1]!;
  const q = target.indexOf('?');
  return q === -1 ? target : target.slice(0, q);
}

/** True when a connect to `127.0.0.1:<port>` is accepted within a short wait. */
export function somethingListens(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ port, host: '127.0.0.1' });
    const done = (v: boolean): void => {
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function listen(server: Server, port: number, host: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException): void => resolve(err);
    server.once('error', onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', onError);
      resolve(null);
    });
  });
}

/**
 * Bind `127.0.0.1:<port>` (and `[::1]:<port>` when this machine has IPv6
 * loopback, since a browser may try `localhost` there first) and forward every
 * connection into the box.
 */
export async function openCallbackForward(opts: OpenForwardOptions): Promise<OpenForwardResult> {
  // libuv binds with SO_REUSEADDR, and BSD lets a specific-address bind sit on
  // top of another process's wildcard listener. Without this probe we would
  // quietly steal loopback connections from a Mac service on `*:<port>`.
  if (await somethingListens(opts.port)) {
    return {
      ok: false,
      reason: 'port-in-use',
      message: `port ${String(opts.port)} is already in use on this machine`,
    };
  }
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  let closing = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });
  let linger: NodeJS.Timeout | undefined;

  const close = (): void => {
    if (closing) return;
    closing = true;
    clearTimeout(ttl);
    if (linger) clearTimeout(linger);
    let pending = servers.length;
    if (pending === 0) resolveClosed();
    for (const s of servers) {
      s.close(() => {
        pending -= 1;
        if (pending === 0) resolveClosed();
      });
    }
    for (const sock of sockets) sock.destroy();
  };

  const onConnection = (sock: Socket): void => {
    if (closing) {
      sock.destroy();
      return;
    }
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    sock.once('data', (head: Buffer) => {
      sock.pause();
      const hitCallback = requestPath(head) === opts.path;
      void opts
        .dial()
        .then((box) => {
          if (sock.destroyed) {
            box.destroy();
            return;
          }
          box.on('error', () => sock.destroy());
          sock.on('close', () => box.destroy());
          box.on('close', () => sock.destroy());
          box.write(head);
          sock.pipe(box);
          box.pipe(sock);
          sock.resume();
          if (hitCallback) {
            opts.log?.(`link forward :${String(opts.port)}: callback ${opts.path} delivered`);
            sock.once('close', () => {
              if (linger) clearTimeout(linger);
              linger = setTimeout(close, opts.lingerMs ?? CALLBACK_FORWARD_LINGER_MS);
              linger.unref?.();
            });
          }
        })
        .catch((err: unknown) => {
          opts.log?.(
            `link forward :${String(opts.port)}: could not reach the box: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (!sock.destroyed) {
            sock.end(
              'HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n' +
                'AgentBox could not reach the box to deliver this callback.\n',
            );
          }
        });
    });
  };

  const v4 = createServer(onConnection);
  const err4 = await listen(v4, opts.port, '127.0.0.1');
  if (err4) {
    return err4.code === 'EADDRINUSE' || err4.code === 'EACCES'
      ? {
          ok: false,
          reason: 'port-in-use',
          message: `port ${String(opts.port)} is already in use on this machine`,
        }
      : { ok: false, reason: 'bind-failed', message: err4.message };
  }
  servers.push(v4);
  const v6 = createServer(onConnection);
  // Best effort: a machine without IPv6 loopback, or something already on
  // [::1]:<port>, still has the IPv4 listener a browser falls back to.
  if ((await listen(v6, opts.port, '::1')) === null) servers.push(v6);

  const ttl = setTimeout(close, opts.ttlMs ?? CALLBACK_FORWARD_TTL_MS);
  ttl.unref?.();
  return { ok: true, forward: { port: opts.port, closed, close } };
}

/**
 * A {@link BoxPortDial} stream backed by a child process whose stdin/stdout IS
 * the TCP stream (`ssh -W host:port`, `docker exec -i … <pipe>`). Its stderr is
 * drained so a chatty transport can never block.
 */
export function childProcessStream(argv: string[], env?: Record<string, string>): Promise<Duplex> {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.reject(new Error('empty argv'));
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : process.env,
    });
    let settled = false;
    let stderr = '';
    child.stderr.on('data', (b: Buffer) => {
      if (stderr.length < 2048) stderr += b.toString('utf8');
    });
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    const stream = Duplex.from({ writable: child.stdin, readable: child.stdout });
    stream.on('close', () => {
      if (child.exitCode === null) child.kill('SIGTERM');
    });
    child.once('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(stderr.trim() || `${cmd} exited ${String(code)}`));
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        resolve(stream);
      }
    });
  });
}

/**
 * In-container pipe: stdin/stdout <-> localhost:<port>. `autoSelectFamily`
 * tries 127.0.0.1 and ::1, since a CLI that listens on `localhost` may have
 * bound either. The box image has node, no nc/socat.
 */
const NODE_PORT_PIPE =
  "const s=require('net').connect({port:+process.argv[1],host:'localhost',autoSelectFamily:true});" +
  's.on("error",()=>process.exit(1));s.on("connect",()=>{process.stdin.pipe(s);s.pipe(process.stdout);});' +
  's.on("end",()=>process.stdout.end());process.stdin.on("end",()=>s.end());';

/**
 * The argv of a {@link childProcessStream} to `localhost:<port>` inside a
 * running docker container: one `docker exec -i` per connection.
 */
export function dockerPortPipeArgv(container: string, port: number): string[] {
  return ['docker', 'exec', '-i', container, 'node', '-e', NODE_PORT_PIPE, String(port)];
}
