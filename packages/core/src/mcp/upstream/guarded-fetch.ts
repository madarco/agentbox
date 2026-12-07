/**
 * The one fetch the hub uses toward a `hub`-placement MCP server and the OAuth
 * endpoints it discovers. Those URLs come from the server (a 401 challenge,
 * resource metadata, authorization-server metadata), so a hostile server could
 * point the hub at its own network: the cloud metadata service, the docker
 * bridge, the hub's loopback.
 *
 * - The server's configured URL (`trustedOrigin`) is the admin's choice and is
 *   reached as configured, plain http only on loopback.
 * - Any other origin must be https and resolve only to public addresses.
 * - Redirects are never followed blindly: a GET follows up to 3 hops, each
 *   re-checked, with every header but `accept` dropped when the origin
 *   changes; any other method answers the 3xx as an error.
 *
 * The address check resolves the name before the request and the request
 * resolves it again, so a DNS answer that changes in between is not caught
 * (backlog: pin the address through a dispatcher).
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { FetchLike } from './client.js';

export class McpFetchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpFetchRefused';
  }
}

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}

/** True for a loopback, private, link-local, metadata or otherwise non-public address. */
export function isNonPublicAddress(addr: string): boolean {
  const kind = isIP(addr);
  if (kind === 4) return blocked.check(addr, 'ipv4');
  if (kind === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
    if (mapped) return blocked.check(mapped[1]!, 'ipv4');
    return blocked.check(addr, 'ipv6');
  }
  return true;
}

function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

export type ResolveHost = (host: string) => Promise<string[]>;

const defaultResolve: ResolveHost = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

export interface GuardOptions {
  /** The server's configured URL: its origin is reached as configured. */
  trustedUrl: string;
  resolve?: ResolveHost;
}

const MAX_HOPS = 3;

/** Refuse a URL the hub must not reach. */
export async function checkFetchTarget(
  raw: string,
  trustedOrigin: string,
  resolve: ResolveHost,
): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new McpFetchRefused(`not a URL: ${raw.slice(0, 100)}`);
  }
  if (u.username || u.password) throw new McpFetchRefused('a URL with credentials is refused');
  if (u.origin === trustedOrigin) {
    if (u.protocol === 'https:') return;
    if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return;
    throw new McpFetchRefused(`${u.origin}: plain http only on loopback`);
  }
  if (u.protocol !== 'https:') {
    throw new McpFetchRefused(`${u.origin}: only https is allowed for a discovered endpoint`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[]);
  if (addrs.length === 0) throw new McpFetchRefused(`${u.hostname} does not resolve`);
  if (addrs.some(isNonPublicAddress)) {
    throw new McpFetchRefused(`${u.hostname} resolves to a non-public address`);
  }
}

/** `base`, behind the checks above. */
export function guardedFetch(base: FetchLike, opts: GuardOptions): FetchLike {
  const trustedOrigin = new URL(opts.trustedUrl).origin;
  const resolve = opts.resolve ?? defaultResolve;
  return async (input, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    let url = input;
    let headers = init.headers;
    for (let hop = 0; ; hop++) {
      await checkFetchTarget(url, trustedOrigin, resolve);
      const res = await base(url, { ...init, headers, redirect: 'manual' });
      if (res.status < 300 || res.status >= 400) return res;
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get('location');
      if (method !== 'GET' || !location || hop >= MAX_HOPS) {
        throw new McpFetchRefused(
          `${new URL(url).origin} answered a redirect (${String(res.status)}), which is not followed for ${method}`,
        );
      }
      const next = new URL(location, url).toString();
      // A secret header must not follow a redirect to another origin.
      if (new URL(next).origin !== new URL(url).origin) {
        const accept = new Headers(headers).get('accept');
        headers = accept ? { accept } : {};
      }
      url = next;
    }
  };
}
