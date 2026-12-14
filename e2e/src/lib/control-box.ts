import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { stringify } from 'yaml';
import { REAL_HOME } from './env.js';
import { ab, poll, sleep, type RunOptions as ExecOptions } from './exec.js';
import { readSecretsEnv } from './home.js';

/**
 * What the scenarios that deploy a real control box share (S11, S13): a scratch
 * HOME per person on this Mac, the hub's `/api/v1` with each kind of credential,
 * the run's tarball served to the VPS through a Cloudflare quick tunnel, and the
 * Hetzner inventory a run compares before and after so it can prove it left
 * nothing behind.
 */

/** A computer the scenario plays: a scratch HOME with its own relay port. */
export interface ScratchHome {
  home: string;
  port: number;
}

/** The hub-test-vm state dir; `gh-token` there is the test account's PAT. */
export const VM_DIR = join(REAL_HOME, '.agentbox', 'hub-test-vm');
/** The non-LFS repo `hub-test-vm.sh testrepo` keeps under the test account. */
export const TEST_REPO_NAME = 'agentbox-hubtest';

/** A scratch HOME that skips the first-run wizard and never touches Portless. */
export function writeScratchHome(home: string, port: number, provider = 'hetzner'): void {
  mkdirSync(join(home, '.agentbox'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'tmux'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, '.agentbox', 'config.yaml'),
    stringify({ schema: 1, relay: { port }, portless: { enabled: false } }),
  );
  writeFileSync(
    join(home, '.agentbox', 'setup-complete.json'),
    JSON.stringify({ completedAt: new Date().toISOString(), provider }),
  );
}

/** Run the e2e CLI as one person: their HOME and relay port, no host GitHub token or claude login. */
export function asPerson(p: ScratchHome, args: string[], opts: ExecOptions = {}) {
  return ab(args, {
    ...opts,
    env: {
      HOME: p.home,
      AGENTBOX_HOME: join(p.home, '.agentbox'),
      AGENTBOX_RELAY_PORT: String(p.port),
      TMUX_TMPDIR: join(p.home, 'tmux'),
      ...opts.env,
    },
    unsetEnv: ['GH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', ...(opts.unsetEnv ?? [])],
  });
}

/** A browser session, a device token, or the operator's API key + admin token. */
export type HubAuth =
  | { cookie: string }
  | { bearer: string }
  | { apiKey: string; adminToken: string };

export interface HubCall {
  method?: string;
  body?: unknown;
  /** Keep the response body out of the step log (it carries a secret). */
  quiet?: boolean;
}

/** One `/api/v1` call against `hub`, logged (method, path, status, body) to `log`. */
export async function hubApi(
  hub: string,
  log: string,
  path: string,
  auth: HubAuth | null,
  init: HubCall = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { origin: hub };
  if (auth && 'cookie' in auth) headers['cookie'] = auth.cookie;
  if (auth && 'bearer' in auth) headers['authorization'] = `Bearer ${auth.bearer}`;
  if (auth && 'apiKey' in auth) {
    headers['authorization'] = `Bearer ${auth.apiKey}`;
    headers['x-agentbox-admin-token'] = auth.adminToken;
  }
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const res = await fetch(`${hub}${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  writeFileSync(
    log,
    `\n> ${method} ${path} -> ${String(res.status)}\n${init.quiet ? '(body not logged)' : text.slice(0, 2000)}\n`,
    { flag: 'a' },
  );
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

/** {@link hubApi} that throws on a non-2xx answer. */
export async function hubApiOk<T>(
  hub: string,
  log: string,
  path: string,
  auth: HubAuth | null,
  init: HubCall = {},
): Promise<T> {
  const r = await hubApi(hub, log, path, auth, init);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${String(r.status)}: ${init.quiet ? '' : JSON.stringify(r.body).slice(0, 400)}`,
    );
  }
  return r.body as T;
}

/** The test account's PAT (`hub-test-vm.sh`'s `gh-token`) and the login it names. */
export async function testAccount(): Promise<{ token: string; owner: string }> {
  const file = join(VM_DIR, 'gh-token');
  const token = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (!token) throw new Error(`${file} is missing or empty (see docs/hub-testing.md, section 4)`);
  const user = (await (
    await fetch('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, 'user-agent': 'agentbox-e2e' },
    })
  ).json()) as { login?: string };
  if (!user.login) throw new Error("the test account's GitHub token names no account");
  return { token, owner: user.login };
}

/**
 * The env file `hub setup` would have written for a deploy: the hub's keys, the
 * GitHub token the control box acts with, and the env admin. Written 0600.
 */
export function writeControlPlaneEnv(
  home: string,
  env: {
    ghToken: string;
    adminToken: string;
    apiKey: string;
    authSecret: string;
    adminEmail: string;
    adminPassword: string;
  },
): void {
  const cp = join(home, '.agentbox', 'control-plane');
  mkdirSync(cp, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(cp, 'control-plane.env'),
    [
      `GH_TOKEN=${env.ghToken}`,
      `AGENTBOX_RELAY_ADMIN_TOKEN=${env.adminToken}`,
      `AGENTBOX_HUB_API_KEY=${env.apiKey}`,
      'AGENTBOX_HUB_PROFILE=hetzner',
      'AGENTBOX_HUB_AUTH=on',
      `BETTER_AUTH_SECRET=${env.authSecret}`,
      `AGENTBOX_HUB_ADMIN_EMAIL=${env.adminEmail}`,
      `AGENTBOX_HUB_ADMIN_PASSWORD=${env.adminPassword}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
}

/** The deploy's own record in a scratch HOME: the control box's server and firewall ids. */
export function deployRecord(
  home: string,
): { serverId?: number; firewallId?: number | string } | undefined {
  const f = join(home, '.agentbox', 'control-plane', 'deploy.json');
  return existsSync(f)
    ? (JSON.parse(readFileSync(f, 'utf8')) as { serverId?: number; firewallId?: number })
    : undefined;
}

/**
 * Serve `tarball` from this Mac behind a Cloudflare quick tunnel, so a fresh VPS
 * can `npm install` the run's own build. Returns the tarball's public URL and the
 * pids to stop once the deploy has installed it ({@link stopProcesses}).
 */
export async function serveTarball(opts: {
  root: string;
  port: number;
  tarball: string;
  log: string;
  /** Receives the pids as soon as they exist, so a teardown can stop them after a timeout. */
  onPids: (pids: number[]) => void;
}): Promise<string> {
  const dir = join(opts.root, 'pkg');
  mkdirSync(dir, { recursive: true });
  copyFileSync(opts.tarball, join(dir, basename(opts.tarball)));
  const out = (name: string) => openSync(join(opts.root, name), 'a');
  const server = spawn('python3', ['-m', 'http.server', String(opts.port), '--bind', '127.0.0.1'], {
    cwd: dir,
    detached: true,
    stdio: ['ignore', out('pkg-server.log'), out('pkg-server.log')],
  });
  server.unref();
  const tunnelLog = join(opts.root, 'tunnel.log');
  const tunnel = spawn(
    'cloudflared',
    ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${String(opts.port)}`],
    { detached: true, stdio: ['ignore', out('tunnel.log'), out('tunnel.log')] },
  );
  tunnel.unref();
  opts.onPids([server.pid ?? 0, tunnel.pid ?? 0].filter((p) => p > 0));
  const base = await poll(
    'the quick tunnel URL',
    async () =>
      /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(
        existsSync(tunnelLog) ? readFileSync(tunnelLog, 'utf8') : '',
      )?.[0],
    { timeoutMs: 60_000, intervalMs: 1000 },
  );
  const url = `${base}/${basename(opts.tarball)}`;
  // A fresh quick-tunnel name takes a moment to resolve.
  await poll(
    'the tarball through the tunnel',
    async () => (await fetch(url, { method: 'HEAD' }).catch(() => null))?.ok,
    { timeoutMs: 120_000, intervalMs: 3000 },
  );
  writeFileSync(opts.log, `\ntarball served at ${url}\n`, { flag: 'a' });
  return url;
}

/** SIGTERM each process group (falling back to the process); missing ones are ignored. */
export function stopProcesses(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  }
}

// ── Hetzner ──

const HCLOUD = 'https://api.hetzner.cloud/v1';

export function hcloudToken(): string {
  const t = readSecretsEnv().get('HCLOUD_TOKEN');
  if (!t) throw new Error('no HCLOUD_TOKEN in ~/.agentbox/secrets.env');
  return t;
}

export async function hcloud<T>(
  path: string,
  method = 'GET',
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${HCLOUD}${path}`, {
    method,
    headers: { authorization: `Bearer ${hcloudToken()}` },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

export interface HzResource {
  id: number;
  name?: string;
  description?: string;
  created?: string;
  labels?: Record<string, string>;
  public_net?: { ipv4?: { ip?: string } };
}

export type HzKind = 'servers' | 'firewalls' | 'images' | 'ssh_keys';

export async function hzList(kind: HzKind): Promise<HzResource[]> {
  const out: HzResource[] = [];
  const extra = kind === 'images' ? '&type=snapshot' : '';
  for (let page = 1; page < 20; page++) {
    const r = await hcloud<Record<string, unknown>>(
      `/${kind}?per_page=50&page=${String(page)}${extra}`,
    );
    if (r.status !== 200) throw new Error(`GET /${kind} -> ${String(r.status)}`);
    const items = (r.body[kind] ?? []) as HzResource[];
    out.push(...items);
    const next = (r.body['meta'] as { pagination?: { next_page?: number | null } } | undefined)
      ?.pagination?.next_page;
    if (!next) break;
  }
  return out;
}

/** Ids of every Hetzner resource that existed before the run. */
export interface Inventory {
  servers: number[];
  firewalls: number[];
  images: number[];
  sshKeys: number[];
}

export async function inventory(): Promise<Inventory> {
  const [servers, firewalls, images, sshKeys] = await Promise.all([
    hzList('servers'),
    hzList('firewalls'),
    hzList('images'),
    hzList('ssh_keys'),
  ]);
  return {
    servers: servers.map((x) => x.id),
    firewalls: firewalls.map((x) => x.id),
    images: images.map((x) => x.id),
    sshKeys: sshKeys.map((x) => x.id),
  };
}

export function inventoryLine(inv: Inventory): string {
  return `${String(inv.servers.length)} servers, ${String(inv.firewalls.length)} firewalls, ${String(inv.images.length)} snapshots, ${String(inv.sshKeys.length)} ssh keys`;
}

/** What exists now and did not before the run, by kind. */
async function newSince(before: Inventory): Promise<Record<string, HzResource[]>> {
  const now = {
    servers: await hzList('servers'),
    firewalls: await hzList('firewalls'),
    images: await hzList('images'),
    sshKeys: await hzList('ssh_keys'),
  };
  return {
    servers: now.servers.filter((x) => !before.servers.includes(x.id)),
    firewalls: now.firewalls.filter((x) => !before.firewalls.includes(x.id)),
    images: now.images.filter((x) => !before.images.includes(x.id)),
    sshKeys: now.sshKeys.filter((x) => !before.sshKeys.includes(x.id)),
  };
}

export function hzText(r: HzResource): string {
  return `${r.name ?? ''} ${r.description ?? ''} ${JSON.stringify(r.labels ?? {})}`;
}

function describeHz(r: HzResource): string {
  return `${String(r.id)} ${r.name ?? r.description ?? ''} ${JSON.stringify(r.labels ?? {})}`;
}

/**
 * The run's own resources still on Hetzner, and the new ones someone else made
 * on the shared account meanwhile (named in the report, never deleted). Polled:
 * a delete takes a moment to show.
 */
export async function hetznerLeftovers(
  before: Inventory,
  isOurs: (r: HzResource) => boolean,
): Promise<{ ours: string[]; others: string[] }> {
  let mine: string[] = [];
  let others: string[] = [];
  for (let i = 0; i < 24; i++) {
    const fresh = await newSince(before);
    const all = Object.entries(fresh).flatMap(([kind, xs]) => xs.map((x) => ({ kind, x })));
    mine = all.filter(({ x }) => isOurs(x)).map(({ kind, x }) => `${kind} ${describeHz(x)}`);
    others = all.filter(({ x }) => !isOurs(x)).map(({ kind, x }) => `${kind} ${describeHz(x)}`);
    if (mine.length === 0) break;
    await sleep(5000);
  }
  return { ours: mine, others };
}

/** The control box a deploy made: its server and firewall ids. */
export interface ControlBoxIds {
  serverId?: number;
  firewallId?: number;
}

/**
 * Read right after the deploy and kept: `hub destroy` purges `deploy.json`, so a
 * leftover check that read it afterwards could not recognise a control box the
 * destroy failed to remove.
 */
export function controlBoxIds(home: string): ControlBoxIds {
  const d = deployRecord(home);
  return {
    ...(d?.serverId !== undefined ? { serverId: Number(d.serverId) } : {}),
    ...(d?.firewallId !== undefined ? { firewallId: Number(d.firewallId) } : {}),
  };
}

/**
 * Is `r` that control box's server or firewall? By id, never by the
 * `agentbox.role=control-plane` label: every control box on the account wears it.
 */
export function isControlBox(ids: ControlBoxIds | undefined, r: HzResource): boolean {
  return ids !== undefined && (r.id === ids.serverId || r.id === ids.firewallId);
}

/**
 * Delete one snapshot by id. Never by description: a base's description is a
 * content hash, so two control boxes baking the same tarball share it.
 */
export async function deleteSnapshot(id: number): Promise<void> {
  const r = await hcloud(`/images/${String(id)}`, 'DELETE');
  if (r.status !== 204 && r.status !== 404) throw new Error(`DELETE image -> ${String(r.status)}`);
}

export const SSH_OPTS = [
  '-o',
  'StrictHostKeyChecking=no',
  '-o',
  'UserKnownHostsFile=/dev/null',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'LogLevel=ERROR',
  '-o',
  'ServerAliveInterval=15',
];
