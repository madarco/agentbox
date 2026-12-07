/**
 * Does this link expect its answer on the box's own loopback?
 *
 * A CLI login in a box (claude, gcloud, `gh` in web mode, most OAuth "desktop
 * app" flows) starts a listener on `localhost:<port>` inside the box and opens
 * an authorize URL whose `redirect_uri` names it. Opened on the human's Mac,
 * the provider redirects the browser to the Mac's own `localhost:<port>`, where
 * nothing listens, and the login fails. Detecting the port is what lets the hub
 * carry that one callback back into the box (see ./link-forward.ts).
 *
 * Pure: no I/O, so every surface and test agrees on what counts.
 */

/** The query parameters an authorize URL names its callback with. */
const REDIRECT_PARAMS = [
  'redirect_uri',
  'redirect_url',
  'redirectUri',
  'redirectUrl',
  'callback_url',
  'callbackUrl',
] as const;

/**
 * Ports below this are never forwarded: binding them on the Mac needs no root
 * since macOS 10.14, but no CLI login uses one and a box must not be able to
 * shadow a system service's port.
 */
export const MIN_CALLBACK_PORT = 1024;

export interface LoopbackCallback {
  /** The port the box listens on, and the one the browser will call on this machine. */
  port: number;
  /** `localhost`, `127.0.0.1` or `[::1]`, as the redirect names it. */
  host: string;
  /** The redirect's path (`/callback`), so the forward knows when it has been used. */
  path: string;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

function parseHttp(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

function fromRedirect(raw: string): LoopbackCallback | null {
  const r = parseHttp(raw);
  // A loopback callback is plain http: nothing on a box's loopback has a cert
  // the Mac's browser would accept.
  if (!r || r.protocol !== 'http:' || !isLoopbackHost(r.hostname)) return null;
  if (r.port === '') return null;
  const port = Number(r.port);
  if (!Number.isInteger(port) || port < MIN_CALLBACK_PORT || port > 65_535) return null;
  return { port, host: r.hostname, path: r.pathname || '/' };
}

function directCallback(u: URL): LoopbackCallback | null {
  for (const name of REDIRECT_PARAMS) {
    const v = u.searchParams.get(name);
    if (v) {
      const cb = fromRedirect(v);
      if (cb) return cb;
    }
  }
  return null;
}

/**
 * The loopback callback `url` will redirect to, or null. Looks at the URL's own
 * redirect parameters, then one level into any parameter that is itself an
 * http(s) URL (a sign-in page that wraps the authorize URL in `next=` /
 * `continue=`). The link itself pointing at loopback is not a callback: that is
 * a dev server the box wants shown, which the web URL already covers.
 */
export function detectLoopbackCallback(url: string): LoopbackCallback | null {
  const u = parseHttp(url);
  if (!u) return null;
  const direct = directCallback(u);
  if (direct) return direct;
  for (const v of u.searchParams.values()) {
    const inner = parseHttp(v);
    if (!inner) continue;
    const cb = directCallback(inner);
    if (cb) return cb;
  }
  return null;
}
