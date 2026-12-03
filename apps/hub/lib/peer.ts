// Peer-address plumbing for the loopback-gated Next routes (custody byte-read).
//
// A Next route handler only sees a Web `Request`, which carries no socket peer
// address — so the custom server (server.ts) stamps the loopback verdict onto a
// trusted header before handing the request to Next. server.ts owns the single
// node:http socket, so `req.socket.remoteAddress` there is the real peer; it
// STRIPS any client-supplied copy of this header first, so a remote caller can
// never forge "I'm loopback". The route reads {@link PEER_LOOPBACK_HEADER}: `'1'`
// means the request came from this machine (a loopback peer, a local `Host` and no
// tunnel headers — `isLocalRequest` in @agentbox/relay, because `hub expose
// --tunnel` connects from loopback on behalf of the internet), anything else
// (incl. absence) means it did not.
//
// Why this exists: the localhost hub binds 0.0.0.0 (Step 2 — docker boxes reach
// the embedded relay at host.docker.internal:8787), so the token profile's routes
// are LAN-reachable. Most are metadata-only or box-scoped, but a custody byte-read
// returns real credential bytes, so it must stay loopback-only on the token
// profile (see custody-auth.ts).

/** Trusted header carrying the loopback verdict from server.ts to a Next route. */
export const PEER_LOOPBACK_HEADER = 'x-agentbox-peer-loopback';

/**
 * Whether a socket peer address is loopback. Mirrors the relay's own
 * `isLoopbackAddress` (packages/relay/src/admin-gate.ts) — duplicated (not imported)
 * because @agentbox/relay pulls execa into Next's bundle. Accepts the IPv4 range,
 * IPv6 `::1`, and the IPv4-mapped-IPv6 form node reports for a v4 loopback client.
 */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
  return a === '::1' || a.startsWith('127.');
}

/**
 * Trusted header carrying a verified device id from server.ts to the gate and the
 * routes. Same contract as {@link PEER_LOOPBACK_HEADER}: server.ts strips any
 * client-supplied copy, verifies `Authorization: Bearer` against the devices
 * table, and sets this only on a match. Only the embedded server can do that, so
 * the gate ignores it on the vercel profile.
 */
export const DEVICE_ID_HEADER = 'x-agentbox-device-id';

/**
 * Trusted headers carrying the verified device's organization and team (stored
 * when it was enrolled), set by server.ts next to {@link DEVICE_ID_HEADER} under
 * the same strip-then-stamp contract.
 */
export const DEVICE_ORGANIZATION_HEADER = 'x-agentbox-device-organization';
export const DEVICE_TEAM_HEADER = 'x-agentbox-device-team';
/** The verified device's user, from its row. Same contract; absent when the row names none. */
export const DEVICE_USER_HEADER = 'x-agentbox-device-user';
/** The role the verified device acts with: its owner's current one. Same contract. */
export const DEVICE_ROLE_HEADER = 'x-agentbox-device-role';

/**
 * Trusted header carrying the request's source address, for display and
 * per-source limits (device enrollment). server.ts strips any client copy and
 * sets it from the socket peer — or, when that peer is loopback (Caddy, or a
 * tunnel daemon, on the same host), from the last `X-Forwarded-For` entry,
 * which is the one that proxy appended.
 */
export const SOURCE_IP_HEADER = 'x-agentbox-source-ip';

/** See {@link SOURCE_IP_HEADER}. */
export function sourceAddress(peer: string | undefined, forwardedFor: string | undefined): string {
  const p = peer ?? '';
  if (isLoopbackAddress(p) && forwardedFor) {
    const last = forwardedFor.split(',').pop()?.trim() ?? '';
    if (last) return last;
  }
  return p.startsWith('::ffff:') ? p.slice('::ffff:'.length) : p;
}
