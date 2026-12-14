import type { TenantScope } from '@agentbox/core';
import { timingSafeEqual } from 'node:crypto';

/** Constant-time string compare (length leak only, like the HTTP handlers accept). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Whether an `/admin/*` request may proceed on the full relay/hub.
 *
 * Local callers are the host CLI/tray — always allowed. `isLocal` must be the
 * {@link isLocalRequest} verdict, never a bare loopback-peer check: a tunnel
 * connects from loopback too. Any other caller is allowed only when it presents the
 * configured admin bearer: the control box is network-reachable behind Caddy,
 * and its own resident worker + the PC (phase 4) reach `/admin/*` through the
 * public URL. Fail-closed: with no admin token configured the gate stays
 * local-only, so a laptop relay (which never sets one) exposes nothing new.
 */
export function adminGateAllows(
  isLocal: boolean,
  bearer: string | undefined,
  adminToken: string,
): boolean {
  if (isLocal) return true;
  if (adminToken.length === 0) return false;
  return Boolean(bearer) && timingSafeEqualStr(bearer ?? '', adminToken);
}

/**
 * Enrolled devices, as the relay sees them (multi-PC Phase 1b). Injected by the
 * hub, which owns the devices table; the relay never opens it.
 */
export interface RelayDeviceAuth {
  /** The device a token belongs to, or null (unknown, revoked, malformed). */
  verify(
    token: string,
  ): { id: string; label: string; tenant?: TenantScope; userId?: string | null } | null;
  /** Called with the device id the moment it is revoked. Returns an unsubscribe. */
  onRevoked(listener: (deviceId: string) => void): () => void;
  /**
   * The person an enrolled machine belongs to: a user id, null for a device of
   * nobody, undefined for a machine that is no device. Optional: without it,
   * host requests are routed as if no box had an owner.
   */
  ownerOf?(deviceId: string): string | null | undefined;
  /**
   * A person's enrolled, non-revoked computers. Optional: without it, an owned
   * box with no usable origin is served only by computers that reported a
   * checkout of its repo.
   */
  devicesOf?(userId: string): { id: string; label: string }[];
  /** An enrolled, non-revoked device's label, for messages naming that PC. */
  labelOf?(deviceId: string): string | undefined;
}

/** Whether a socket peer address is loopback (IPv4 range, `::1`, IPv4-mapped). */
export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
  return a === '::1' || a.startsWith('127.');
}

/** A `Host`-shaped value naming this machine: localhost, `*.localhost`, 127.x, [::1]; any port. */
function isLocalHostName(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v.length === 0) return false;
  let name: string;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end < 0) return false;
    name = v.slice(1, end);
    const rest = v.slice(end + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) return false;
  } else {
    const m = /^([^:]+)(?::\d+)?$/.exec(v);
    if (!m) return false;
    name = m[1]!;
  }
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    name === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
  );
}

type HeaderBag = Record<string, string | string[] | undefined>;

function headerValues(headers: HeaderBag, name: string): string[] {
  const v = headers[name];
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/**
 * Headers only a tunnel or a generic reverse proxy adds. Any one of them means
 * the loopback peer is a relay for someone else: cloudflared (`cf-*`,
 * `cdn-loop`), tailscale serve/funnel (`tailscale-*`), nginx-style `x-real-ip`,
 * RFC 7239 `forwarded`, `via`.
 */
function hasTunnelHeader(headers: HeaderBag): boolean {
  for (const name of Object.keys(headers)) {
    const n = name.toLowerCase();
    if (
      n.startsWith('cf-') ||
      n.startsWith('tailscale-') ||
      n === 'cdn-loop' ||
      n === 'forwarded' ||
      n === 'via' ||
      n === 'x-real-ip' ||
      n === 'true-client-ip' ||
      n === 'x-client-ip'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a request really comes from this machine, so loopback trust applies.
 *
 * A loopback peer alone is not enough: `hub expose --tunnel` (cloudflared,
 * tailscale funnel) and any local reverse proxy connect from 127.0.0.1 on behalf
 * of a remote caller. So the request must also name this machine in `Host` and
 * carry no tunnel header. `X-Forwarded-For` / `X-Forwarded-Host` are tolerated
 * only when every hop they list is local too: that is the Portless proxy
 * (`https://agentbox.localhost`) relaying a browser on this machine, and a
 * proxy relaying anyone else lists that caller's address there.
 */
export function isLocalRequest(remoteAddress: string | undefined, headers: HeaderBag): boolean {
  if (!isLoopbackAddress(remoteAddress)) return false;
  const host = headerValues(headers, 'host');
  if (host.length !== 1 || !isLocalHostName(host[0]!)) return false;
  if (hasTunnelHeader(headers)) return false;
  for (const v of headerValues(headers, 'x-forwarded-for')) {
    for (const hop of v.split(',')) {
      if (!isLoopbackAddress(hop.trim())) return false;
    }
  }
  for (const v of headerValues(headers, 'x-forwarded-host')) {
    for (const h of v.split(',')) {
      if (!isLocalHostName(h)) return false;
    }
  }
  return true;
}
