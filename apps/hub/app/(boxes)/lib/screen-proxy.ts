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
// browser's cookies are never forwarded to the box.
//
// The page is the box's own websockify/noVNC, so it is box-controlled content on
// the hub's origin. Every proxied response therefore carries a CSP `sandbox`
// without `allow-same-origin`: the document runs in an opaque origin and cannot
// read the hub's cookies or call its API as the signed-in user.
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { request as httpRequest } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

export const SCREEN_PROXY_PREFIX = '/screen/';

/** A ticket left unused this long is gone; an open viewer refreshes it when it closes. */
export const SCREEN_TICKET_IDLE_MS = 15 * 60_000;
/** And none outlives this, used or not. */
export const SCREEN_TICKET_MAX_MS = 12 * 60 * 60_000;

export interface ScreenTicket {
  boxId: string;
  /** The loopback port on the hub's machine that serves the box's noVNC (websockify). */
  port: number;
  created: number;
  lastUsed: number;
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

export function mintScreenTicket(boxId: string, port: number, now = Date.now()): string {
  const all = tickets();
  for (const [k, t] of all) if (expired(t, now)) all.delete(k);
  const token = randomBytes(24).toString('base64url');
  all.set(token, { boxId, port, created: now, lastUsed: now });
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

function pickHeaders(req: IncomingMessage, names: readonly string[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const n of names) {
    const v = req.headers[n];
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

/**
 * Serve a `/screen/…` request. Returns false for any other path, so the caller
 * hands it on.
 */
export function handleScreenRequest(req: IncomingMessage, res: ServerResponse): boolean {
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
  const upstream = httpRequest(
    {
      host: '127.0.0.1',
      port: ticket.port,
      method: req.method,
      path: `${parsed.path}${parsed.search}`,
      headers: {
        ...pickHeaders(req, FORWARDED_REQUEST_HEADERS),
        host: `127.0.0.1:${String(ticket.port)}`,
      },
    },
    (up) => {
      const headers: OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (v === undefined) continue;
        if (k === 'set-cookie' || k === 'content-security-policy' || k === 'connection') continue;
        headers[k] = v;
      }
      headers['content-security-policy'] = SANDBOX_CSP;
      // The sandboxed page has an opaque origin, so its module scripts are
      // cross-origin fetches with `Origin: null`.
      headers['access-control-allow-origin'] = '*';
      headers['referrer-policy'] = 'no-referrer';
      headers['x-content-type-options'] = 'nosniff';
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
        delete headers['transfer-encoding'];
        headers['content-length'] = String(body.length);
        res.writeHead(up.statusCode ?? 502, headers);
        res.end(body);
      });
      up.on('error', () => res.destroy());
    },
  );
  upstream.on('error', (err) => {
    if (!res.headersSent) {
      plain(res, 502, `the box's desktop did not answer (${err.message}); is the box running?`);
    } else {
      res.destroy();
    }
  });
  req.on('aborted', () => upstream.destroy());
  upstream.end();
  return true;
}

function refuseUpgrade(socket: Duplex, status: string, body: string): void {
  socket.end(
    `HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\nConnection: close\r\n\r\n${body}`,
  );
}

/**
 * Serve a WebSocket upgrade under `/screen/…` by splicing the browser's socket
 * onto the box's websockify. Returns false for any other path.
 */
export function handleScreenUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const parsed = parseScreenPath(req.url ?? '');
  if (!parsed) return false;
  const ticket = useScreenTicket(parsed.token);
  if (!ticket) {
    refuseUpgrade(socket, '403 Forbidden', EXPIRED);
    return true;
  }
  const upstream: Socket = connect(ticket.port, '127.0.0.1');
  const teardown = (): void => {
    ticket.lastUsed = Date.now();
    upstream.destroy();
    socket.destroy();
  };
  let connected = false;
  upstream.once('connect', () => {
    connected = true;
    const headers: OutgoingHttpHeaders = {
      host: `127.0.0.1:${String(ticket.port)}`,
      upgrade: 'websocket',
      connection: 'Upgrade',
      ...pickHeaders(req, FORWARDED_UPGRADE_HEADERS),
    };
    const lines = [`GET ${parsed.path}${parsed.search} HTTP/1.1`];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      for (const one of Array.isArray(v) ? v : [String(v)]) lines.push(`${k}: ${one}`);
    }
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.setNoDelay(true);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => {
    if (!connected) {
      upstream.destroy();
      refuseUpgrade(socket, '502 Bad Gateway', "the box's desktop did not answer");
      return;
    }
    teardown();
  });
  upstream.on('close', () => {
    if (connected) teardown();
  });
  socket.on('error', teardown);
  socket.on('close', teardown);
  return true;
}
