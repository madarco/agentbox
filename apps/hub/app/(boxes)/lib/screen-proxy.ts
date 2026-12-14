// The box's noVNC viewer through the hub, for a browser that is not on the hub's
// machine. A box whose VNC URL resolves only here (an SSH forward on 127.0.0.1,
// a Portless `*.localhost` alias: vz, hetzner, docker) cannot be opened from a
// phone pointed at an exposed hub; this proxies `/screen/<ticket>/…` to that
// loopback port instead, HTTP for the noVNC page and a WebSocket for the RFB
// stream.
//
// The ticket is minted by the authenticated `GET /boxes/:id/vnc` page route and
// is the only credential here: these paths are served by the custom server
// before Next and its gate (a WebSocket upgrade never reaches Next), and a
// browser's cookies are never forwarded to the box. A ticket names the box and
// the organization scope that minted it, never a port: every request resolves
// the box's current noVNC port again, so a port another box's forward took over
// after this box stopped is never reached.
//
// The page is the box's own websockify/noVNC, so it is box-controlled content on
// the hub's origin. Every proxied response therefore carries a CSP `sandbox`
// without `allow-same-origin` (the document runs in an opaque origin and cannot
// read the hub's cookies or call its API as the signed-in user), and only an
// allowlist of the box's response headers reaches the browser, the WebSocket
// handshake included: a `Set-Cookie` or `Clear-Site-Data` from the box would act
// on the hub's own cookies, sandbox or not.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { request as httpRequest, ServerResponse as NodeServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { TenantFilter } from '@agentbox/core';

export const SCREEN_PROXY_PREFIX = '/screen/';

/** A ticket left unused this long is gone; an open viewer refreshes it when it closes. */
export const SCREEN_TICKET_IDLE_MS = 15 * 60_000;
/** And none outlives this, used or not: an open viewer is closed when it is reached. */
export const SCREEN_TICKET_MAX_MS = 12 * 60 * 60_000;
/**
 * How long one resolved port serves the page's requests. noVNC loads ~50 module
 * files at once; this keeps that to one backend lookup. A WebSocket always
 * resolves afresh.
 */
const PORT_CACHE_MS = 2_000;

export interface ScreenTicket {
  boxId: string;
  /** The organization scope of the request that minted it; the box must still be in it. */
  scope: TenantFilter;
  created: number;
  lastUsed: number;
  cached?: { port: Promise<number | null>; at: number };
}

/** The box's noVNC port on 127.0.0.1 now, or null when the box is gone, out of scope or not serving. */
export type ScreenPortResolver = (ticket: ScreenTicket) => Promise<number | null>;

/** The real resolver: the hub backend, asked again on every use. */
export async function resolveScreenPort(ticket: ScreenTicket): Promise<number | null> {
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  if (!backend) return null;
  if (!(await backend.boxInOrganization(ticket.boxId, ticket.scope))) return null;
  const res = await backend.vncUrl(ticket.boxId, { loopback: true });
  return res.ok ? loopbackPort(res.url) : null;
}

// On globalThis: the Next route that mints a ticket and the custom server that
// serves it load separate copies of this module.
function tickets(): Map<string, ScreenTicket> {
  const g = globalThis as { __AGENTBOX_SCREEN_TICKETS?: Map<string, ScreenTicket> };
  g.__AGENTBOX_SCREEN_TICKETS ??= new Map();
  return g.__AGENTBOX_SCREEN_TICKETS;
}

function expired(t: ScreenTicket, now: number): boolean {
  return now - t.lastUsed > SCREEN_TICKET_IDLE_MS || now - t.created > SCREEN_TICKET_MAX_MS;
}

export function mintScreenTicket(boxId: string, scope: TenantFilter, now = Date.now()): string {
  const all = tickets();
  for (const [k, t] of all) if (expired(t, now)) all.delete(k);
  const token = randomBytes(24).toString('base64url');
  all.set(token, { boxId, scope, created: now, lastUsed: now });
  return token;
}

/** The ticket, refreshed, or null when it is unknown or expired. */
export function useScreenTicket(token: string, now = Date.now()): ScreenTicket | null {
  const all = tickets();
  const t = all.get(token);
  if (!t) return null;
  if (expired(t, now)) {
    all.delete(token);
    return null;
  }
  t.lastUsed = now;
  return t;
}

function portFor(ticket: ScreenTicket, resolve: ScreenPortResolver, fresh: boolean) {
  const now = Date.now();
  if (!fresh && ticket.cached && now - ticket.cached.at < PORT_CACHE_MS) return ticket.cached.port;
  const port = resolve(ticket).catch(() => null);
  ticket.cached = { port, at: now };
  return port;
}

/** `/screen/<token>/<rest>?<query>` → its parts; null for any other path. */
export function parseScreenPath(
  rawUrl: string,
): { token: string; path: string; search: string } | null {
  const m = /^\/screen\/([A-Za-z0-9_-]{16,64})(\/[^?#]*)?(\?[^#]*)?$/.exec(rawUrl);
  if (!m) return null;
  return { token: m[1]!, path: m[2] ?? '/', search: m[3] ?? '' };
}

/**
 * The browser-relative viewer URL for a ticket: noVNC's own page, autoconnecting
 * to the WebSocket under the same prefix. `path` is relative to the page origin
 * (noVNC prepends the host).
 */
export function screenViewerPath(token: string, password: string): string {
  const q = new URLSearchParams({
    autoconnect: '1',
    resize: 'scale',
    reconnect: '1',
    path: `screen/${token}/websockify`,
    password,
  });
  return `${SCREEN_PROXY_PREFIX}${token}/vnc.html?${q.toString()}`;
}

/** Hosts that name the hub's own machine: a URL on one cannot be opened from another device. */
export function isHostLocalUrl(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return (
    host === 'localhost' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.orb.local')
  );
}

/** The port of a `http://127.0.0.1:<port>/…` URL, else null (only a loopback port is proxied). */
export function loopbackPort(raw: string): number | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1') return null;
    const port = Number(u.port);
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
  } catch {
    return null;
  }
}

// What a browser request may carry to the box. Never cookies, never
// Authorization, never the hub's own x-agentbox-* headers.
// No accept-encoding: an HTML page is rewritten below, and compression on a
// loopback hop buys nothing.
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'cache-control',
  'if-modified-since',
  'if-none-match',
  'range',
  'user-agent',
];
const FORWARDED_UPGRADE_HEADERS = [
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
  'user-agent',
];
// What the box's answer may carry to the browser: what a static file server and
// noVNC need, nothing that acts on the hub's origin.
const FORWARDED_RESPONSE_HEADERS = [
  'accept-ranges',
  'cache-control',
  'content-encoding',
  'content-language',
  'content-length',
  'content-range',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'vary',
];
const FORWARDED_HANDSHAKE_HEADERS = [
  'upgrade',
  'connection',
  'sec-websocket-accept',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
];
/** A handshake head longer than this is not websockify's. */
const MAX_HANDSHAKE_BYTES = 16 * 1024;

const SANDBOX_CSP =
  'sandbox allow-scripts allow-forms allow-modals allow-pointer-lock allow-popups allow-downloads';

// The sandboxed document has no storage: reading `localStorage` throws, and
// noVNC 1.3 (Ubuntu's, in a Linux vz box) dies on it at startup [T]. An
// in-memory stand-in, defined before any of the page's own scripts run. It
// holds the viewer's settings for the life of the tab, which is all they need.
const STORAGE_SHIM =
  '<script>(function(){try{window.localStorage.length;return}catch(e){}' +
  'var m=new Map(),s={getItem:function(k){return m.has(String(k))?m.get(String(k)):null},' +
  'setItem:function(k,v){m.set(String(k),String(v))},removeItem:function(k){m.delete(String(k))},' +
  'clear:function(){m.clear()},key:function(i){return Array.from(m.keys())[i]||null},' +
  "get length(){return m.size}};['localStorage','sessionStorage'].forEach(function(n){" +
  'try{Object.defineProperty(window,n,{value:s,configurable:true})}catch(e){}})})();</script>';

/** `html` with the storage shim as the first thing in `<head>` (or the document). */
export function injectStorageShim(html: string): string {
  const head = /<head[^>]*>/i.exec(html);
  if (!head) return STORAGE_SHIM + html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + STORAGE_SHIM + html.slice(at);
}

function pickHeaders(
  from: Record<string, string | string[] | undefined>,
  names: readonly string[],
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const n of names) {
    const v = from[n];
    if (v !== undefined) out[n] = v;
  }
  return out;
}

function plain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(`${body}\n`);
}

const EXPIRED =
  'This screen link has expired or the hub restarted. Open the desktop again from the box page.';
const UNAVAILABLE =
  "This box's desktop is not available now (the box stopped, was destroyed, or left your organization). Open it again from the box page.";

/**
 * Serve a `/screen/…` request. Returns false for any other path, so the caller
 * hands it on.
 */
export function handleScreenRequest(
  req: IncomingMessage,
  res: ServerResponse,
  resolve: ScreenPortResolver = resolveScreenPort,
): boolean {
  const parsed = parseScreenPath(req.url ?? '');
  if (!parsed) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    plain(res, 405, 'method not allowed');
    return true;
  }
  const ticket = useScreenTicket(parsed.token);
  if (!ticket) {
    plain(res, 403, EXPIRED);
    return true;
  }
  void portFor(ticket, resolve, false).then((port) => {
    if (res.destroyed) return;
    if (port === null) {
      plain(res, 409, UNAVAILABLE);
      return;
    }
    proxyHttp(req, res, port, `${parsed.path}${parsed.search}`);
  });
  return true;
}

function proxyHttp(req: IncomingMessage, res: ServerResponse, port: number, path: string): void {
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port,
      method: req.method,
      path,
      headers: {
        ...pickHeaders(req.headers, FORWARDED_REQUEST_HEADERS),
        host: `127.0.0.1:${String(port)}`,
      },
    },
    (up) => {
      const headers = pickHeaders(up.headers, FORWARDED_RESPONSE_HEADERS);
      headers['content-security-policy'] = SANDBOX_CSP;
      // The sandboxed page has an opaque origin, so its module scripts are
      // cross-origin fetches with `Origin: null`.
      headers['access-control-allow-origin'] = '*';
      headers['referrer-policy'] = 'no-referrer';
      headers['x-content-type-options'] = 'nosniff';
      // A box that stops mid-body must not leave the browser waiting.
      up.on('error', () => res.destroy());
      up.on('close', () => {
        if (!up.complete) res.destroy();
      });
      const isHtml = /^text\/html\b/i.test(String(up.headers['content-type'] ?? ''));
      if (!isHtml || req.method === 'HEAD') {
        res.writeHead(up.statusCode ?? 502, headers);
        up.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      up.on('data', (c: Buffer) => chunks.push(c));
      up.on('end', () => {
        const body = Buffer.from(injectStorageShim(Buffer.concat(chunks).toString('utf8')));
        delete headers['content-encoding'];
        headers['content-length'] = String(body.length);
        res.writeHead(up.statusCode ?? 502, headers);
        res.end(body);
      });
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) {
      plain(res, 502, `the box's desktop did not answer (${err.message}); is the box running?`);
    } else {
      res.destroy();
    }
  });
  // And a browser that goes away must not leave the box's answer streaming.
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
  });
  upstream.end();
}

function refuseUpgrade(socket: Duplex, status: string, body: string): void {
  if (socket.destroyed) return;
  socket.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
  );
}

/** The browser-bound 101 rebuilt from the box's handshake, or null when it is not a 101. */
export function rebuildHandshake(head: string): string | null {
  const [status = '', ...lines] = head.split('\r\n');
  if (!/^HTTP\/1\.1 101\b/.test(status)) return null;
  const upstream: Record<string, string[]> = {};
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    (upstream[k] ??= []).push(line.slice(i + 1).trim());
  }
  const out = ['HTTP/1.1 101 Switching Protocols'];
  for (const k of FORWARDED_HANDSHAKE_HEADERS) {
    for (const v of upstream[k] ?? []) out.push(`${k}: ${v}`);
  }
  return `${out.join('\r\n')}\r\n\r\n`;
}

/**
 * Serve a WebSocket upgrade under `/screen/…` by splicing the browser's socket
 * onto the box's websockify. Returns false for any other path.
 */
export function handleScreenUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  resolve: ScreenPortResolver = resolveScreenPort,
): boolean {
  // Node drops its own 'error' listener when it hands a socket to 'upgrade': a
  // client that resets now would otherwise crash the hub.
  if (socket.listenerCount('error') === 0) socket.on('error', () => socket.destroy());
  const parsed = parseScreenPath(req.url ?? '');
  if (!parsed) return false;
  const ticket = useScreenTicket(parsed.token);
  if (!ticket) {
    refuseUpgrade(socket, '403 Forbidden', EXPIRED);
    return true;
  }
  void portFor(ticket, resolve, true).then((port) => {
    if (socket.destroyed) return;
    if (port === null) {
      refuseUpgrade(socket, '409 Conflict', UNAVAILABLE);
      return;
    }
    splice(req, socket, head, port, ticket, `${parsed.path}${parsed.search}`);
  });
  return true;
}

function splice(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  ticket: ScreenTicket,
  path: string,
): void {
  const upstream: Socket = connect(port, '127.0.0.1');
  let upgraded = false;
  let closed = false;
  const maxAge = setTimeout(
    () => teardown(),
    Math.max(0, ticket.created + SCREEN_TICKET_MAX_MS - Date.now()),
  );
  maxAge.unref();
  function teardown(): void {
    if (closed) return;
    closed = true;
    clearTimeout(maxAge);
    ticket.lastUsed = Date.now();
    upstream.destroy();
    socket.destroy();
  }
  function refuse(status: string, body: string): void {
    closed = true;
    clearTimeout(maxAge);
    upstream.destroy();
    refuseUpgrade(socket, status, body);
  }

  upstream.once('connect', () => {
    const headers: OutgoingHttpHeaders = {
      host: `127.0.0.1:${String(port)}`,
      upgrade: 'websocket',
      connection: 'Upgrade',
      ...pickHeaders(req.headers, FORWARDED_UPGRADE_HEADERS),
    };
    const lines = [`GET ${path} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [String(v)]) lines.push(`${k}: ${one}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    upstream.setNoDelay(true);
  });

  // The box's handshake is read whole and rebuilt, never piped: its headers
  // would land on the hub's origin.
  let buffered = Buffer.alloc(0);
  const onHandshake = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf('\r\n\r\n');
    if (end < 0) {
      if (buffered.length > MAX_HANDSHAKE_BYTES) refuse('502 Bad Gateway', 'bad handshake');
      return;
    }
    upstream.off('data', onHandshake);
    const answer = rebuildHandshake(buffered.subarray(0, end).toString('latin1'));
    if (answer === null) {
      refuse('502 Bad Gateway', "the box's desktop refused the WebSocket");
      return;
    }
    upgraded = true;
    socket.write(answer);
    const rest = buffered.subarray(end + 4);
    if (rest.length > 0) socket.write(rest);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };
  upstream.on('data', onHandshake);

  upstream.on('error', () => {
    if (!upgraded && !closed) refuse('502 Bad Gateway', "the box's desktop did not answer");
    else teardown();
  });
  upstream.on('close', () => {
    if (upgraded) teardown();
    else if (!closed) refuse('502 Bad Gateway', "the box's desktop closed the connection");
  });
  socket.on('error', teardown);
  socket.on('close', teardown);
}

/** Whether a request asks to become a WebSocket (and not, say, `Upgrade: h2c`). */
export function isWebSocketUpgrade(req: IncomingMessage): boolean {
  return /(^|,)\s*websocket\s*(,|$)/i.test(String(req.headers.upgrade ?? ''));
}

/**
 * Serve a request Node handed to 'upgrade' as the ordinary request it also is.
 * Node 24.9+ never gets here (`shouldUpgradeCallback` keeps such requests on
 * 'request'); older Node sends every Upgrade-bearing request to the listener.
 */
function serveAsRequest(server: Server, req: IncomingMessage, socket: Duplex): void {
  const res = new NodeServerResponse(req);
  res.shouldKeepAlive = false;
  res.assignSocket(socket as Socket);
  res.on('finish', () => socket.end());
  server.emit('request', req, res);
}

/**
 * Take the hub server's WebSocket upgrades for the screen proxy. Only
 * `Upgrade: websocket` is intercepted; anything else (`h2c` from `curl --http2`)
 * stays an ordinary request. With `ownsUpgrades` (production, where nothing else
 * on this port upgrades) any other WebSocket is refused rather than left
 * hanging; `next dev` adds its own listener for HMR, so it is left alone there.
 */
export function installScreenUpgrade(
  server: Server,
  opts: { ownsUpgrades: boolean; resolve?: ScreenPortResolver },
): void {
  if ('shouldUpgradeCallback' in server) {
    (server as { shouldUpgradeCallback: (req: IncomingMessage) => boolean }).shouldUpgradeCallback =
      isWebSocketUpgrade;
  }
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // First, before any branch: see handleScreenUpgrade.
    socket.on('error', () => socket.destroy());
    if (!isWebSocketUpgrade(req)) {
      if (opts.ownsUpgrades) serveAsRequest(server, req, socket);
      return;
    }
    if (handleScreenUpgrade(req, socket, head, opts.resolve)) return;
    if (opts.ownsUpgrades) refuseUpgrade(socket, '404 Not Found', 'not found');
  });
}
