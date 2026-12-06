import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { stringify } from 'yaml';
import { E2E_HUB_PORT, E2E_ROOT, REAL_HOME, REPO_ROOT, killStaleHub } from '../lib/env.js';
import { ab, poll, run, sleep, stripAnsi, type RunOptions as ExecOptions } from '../lib/exec.js';
import { readSecretsEnv } from '../lib/home.js';
import { VM_KEY, vmIp } from '../lib/linux.js';
import { latestTarball } from '../lib/pack.js';
import { progress, type Ctx, type ScenarioDef } from '../lib/runner.js';

/**
 * S11: two people on two machines against a control box the run deploys. Person
 * A is this Mac (a scratch HOME); person B is the Linux test VM, which holds no
 * Hetzner token. The control box runs the run's own tarball, served to the VPS
 * through a Cloudflare quick tunnel. Everything the run makes on Hetzner is
 * listed before it starts and checked gone at the end.
 */

// Never the e2e hub's port or a user's real hub (8787).
const PORT_A = E2E_HUB_PORT + 20;
// The tarball server the quick tunnel fronts.
const PORT_PKG = E2E_HUB_PORT + 21;

const A_EMAIL = 'ada@example.com';
const B_EMAIL = 'bob@example.com';
const A_IDENTITY = { name: 'Ada E2E', email: 'ada-commits@example.com' };
const B_IDENTITY = { name: 'Bob E2E', email: 'bob-commits@example.com' };
// The non-LFS repo `hub-test-vm.sh testrepo` makes under the VM's GitHub account.
const TEST_REPO_NAME = 'agentbox-hubtest';
const VM_PROJECT = '~/projects/agentbox-hubtest';
const VM_SCRIPT = join(REPO_ROOT, 'scripts', 'hub-test-vm.sh');
const VM_DIR = join(REAL_HOME, '.agentbox', 'hub-test-vm');
const HCLOUD = 'https://api.hetzner.cloud/v1';

interface Person {
  home: string;
  port: number;
  cookie: string;
  userId: string;
}

/** Ids of every Hetzner resource that existed before the run. */
interface Inventory {
  servers: number[];
  firewalls: number[];
  images: number[];
  sshKeys: number[];
}

interface S11Vars {
  root: string;
  /** 0600 files under the run dir holding the generated passwords. */
  secretsDir: string;
  apiKey: string;
  adminToken: string;
  a: Person;
  b: Person;
  hub: string;
  inventory: Inventory;
  /** Processes the run started on this Mac: the tarball server and the tunnel. */
  pids: number[];
  deployed: boolean;
  vmTouched: boolean;
  /** The base snapshot the control box baked (its description), deleted at the end. */
  bakedImage: string;
  vmDeviceToken: string;
  vmDeviceId: string;
  boxName: string;
  boxId: string;
  /** `<the VM's GitHub account>/agentbox-hubtest`. */
  repo: string;
  /** A's docker box, built by the Mac's own hub beside the control box. */
  localBox: string;
  /** True once the final step tore everything down; the teardown then has nothing to do. */
  tornDown: boolean;
}
const v = (ctx: Ctx) => ctx.vars as unknown as S11Vars;

function expect(cond: unknown, what: string): void {
  if (!cond) throw new Error(what);
}

function writeHome(home: string, port: number): void {
  mkdirSync(join(home, '.agentbox'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'tmux'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, '.agentbox', 'config.yaml'),
    stringify({ schema: 1, relay: { port }, portless: { enabled: false } }),
  );
  writeFileSync(
    join(home, '.agentbox', 'setup-complete.json'),
    JSON.stringify({ completedAt: new Date().toISOString(), provider: 'hetzner' }),
  );
}

/** Run the e2e CLI as A: A's HOME and relay port, no host GitHub token or claude login. */
function as(p: { home: string; port: number }, args: string[], opts: ExecOptions = {}) {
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

type Auth = { cookie: string } | { bearer: string } | { apiKey: string; adminToken: string };

async function api(
  ctx: Ctx,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown; quiet?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const hub = v(ctx).hub;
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
    ctx.log,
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

async function apiOk<T>(
  ctx: Ctx,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown; quiet?: boolean } = {},
): Promise<T> {
  const r = await api(ctx, path, auth, init);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${String(r.status)}: ${init.quiet ? '' : JSON.stringify(r.body).slice(0, 400)}`,
    );
  }
  return r.body as T;
}

const operator = (ctx: Ctx): Auth => ({ apiKey: v(ctx).apiKey, adminToken: v(ctx).adminToken });

/**
 * A session for `email` from a one-time sign-in link (the hub's testing aid,
 * `hub.signInLinks`): A's admin credential mints it, the link sets the cookie.
 * Neither the link nor the cookie is logged.
 */
async function linkSession(ctx: Ctx, email: string): Promise<{ cookie: string; userId: string }> {
  const minted = await apiOk<{ path: string }>(ctx, '/api/v1/members/sign-in-link', operator(ctx), {
    body: { user: email },
    quiet: true,
  });
  const res = await fetch(`${v(ctx).hub}${minted.path}`, { redirect: 'manual' });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  writeFileSync(ctx.log, `\n> sign-in link for ${email} -> ${String(res.status)}\n`, {
    flag: 'a',
  });
  expect(cookie, `the sign-in link for ${email} set no cookie (${String(res.status)})`);
  const me = await apiOk<{ user: { id: string; email: string } }>(ctx, '/api/v1/me', { cookie });
  expect(me.user.email === email, `the link signed in ${me.user.email}, want ${email}`);
  return { cookie, userId: me.user.id };
}

// ── Hetzner ──

function hcloudToken(): string {
  const t = readSecretsEnv().get('HCLOUD_TOKEN');
  if (!t) throw new Error('no HCLOUD_TOKEN in ~/.agentbox/secrets.env');
  return t;
}

async function hcloud<T>(path: string, method = 'GET'): Promise<{ status: number; body: T }> {
  const res = await fetch(`${HCLOUD}${path}`, {
    method,
    headers: { authorization: `Bearer ${hcloudToken()}` },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

interface HzResource {
  id: number;
  name?: string;
  description?: string;
  created?: string;
  labels?: Record<string, string>;
  public_net?: { ipv4?: { ip?: string } };
}

async function hzList(
  kind: 'servers' | 'firewalls' | 'images' | 'ssh_keys',
): Promise<HzResource[]> {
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

async function inventory(): Promise<Inventory> {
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

function describe(r: HzResource): string {
  return `${String(r.id)} ${r.name ?? r.description ?? ''} ${JSON.stringify(r.labels ?? {})}`;
}

/**
 * The run's own resources among the new ones: the control box (its name and
 * labels), the box (named after the run), the bake's snapshot and throwaway
 * server. Anything else new was made by someone else sharing the account.
 */
function ours(ctx: Ctx, r: HzResource): boolean {
  const deploy = deployRecord(ctx);
  const text = `${r.name ?? ''} ${r.description ?? ''} ${JSON.stringify(r.labels ?? {})}`;
  return (
    text.includes(`e2e-${ctx.opts.runId}-`) ||
    (deploy?.serverId !== undefined && r.id === deploy.serverId) ||
    (deploy?.firewallId !== undefined && r.id === Number(deploy.firewallId)) ||
    (v(ctx).bakedImage !== undefined && text.includes(v(ctx).bakedImage))
  );
}

function deployRecord(ctx: Ctx): { serverId?: number; firewallId?: number | string } | undefined {
  const a = v(ctx).a;
  if (!a) return undefined;
  const f = join(a.home, '.agentbox', 'control-plane', 'deploy.json');
  return existsSync(f)
    ? (JSON.parse(readFileSync(f, 'utf8')) as { serverId?: number; firewallId?: number })
    : undefined;
}

// ── The Linux VM (person B's computer) ──

const SSH_OPTS = [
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

/** One command on the VM as `dev`. `quiet` keeps its output out of the step log. */
function vm(
  ctx: Ctx,
  cmd: string,
  opts: { allowFail?: boolean; timeoutMs?: number; quiet?: boolean; input?: string } = {},
) {
  return run('ssh', ['-i', VM_KEY, ...SSH_OPTS, `dev@${vmIp()}`, cmd], {
    ...(opts.quiet ? {} : { log: ctx.log }),
    allowFail: opts.allowFail ?? false,
    timeoutMs: opts.timeoutMs ?? 120_000,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
}

/**
 * A long command on the VM, detached in tmux from the test project (an ssh
 * session can drop mid-create). Output goes to /tmp/s11-<name>.out, ending with
 * an `EXIT <code>` line.
 */
async function vmStart(ctx: Ctx, name: string, cmd: string): Promise<void> {
  const script = [
    `cd ${VM_PROJECT}`,
    `${cmd} > /tmp/s11-${name}.out 2>&1`,
    `echo "EXIT $?" >> /tmp/s11-${name}.out`,
    '',
  ].join('\n');
  await vm(ctx, `rm -f /tmp/s11-${name}.out; cat > /tmp/s11-${name}.sh`, { input: script });
  await vm(
    ctx,
    `tmux kill-session -t s11-${name} 2>/dev/null; tmux new -d -s s11-${name} 'bash /tmp/s11-${name}.sh'`,
  );
}

async function vmOutput(ctx: Ctx, name: string): Promise<string> {
  const r = await vm(ctx, `cat /tmp/s11-${name}.out 2>/dev/null || true`, {
    quiet: true,
    allowFail: true,
  });
  return r.stdout;
}

/** Wait for a {@link vmStart} command to end; returns its exit code and output (logged). */
async function vmWait(
  ctx: Ctx,
  name: string,
  timeoutMs: number,
): Promise<{ exitCode: number; out: string }> {
  const out = await poll(
    `the VM's ${name}`,
    async () => {
      const o = await vmOutput(ctx, name);
      return /^EXIT \d+$/m.test(o) ? o : undefined;
    },
    { timeoutMs, intervalMs: 5000 },
  );
  writeFileSync(ctx.log, `\n--- VM ${name} ---\n${out}\n`, { flag: 'a' });
  const exitCode = Number(/^EXIT (\d+)$/m.exec(out)?.[1] ?? '1');
  return { exitCode, out };
}

function hubTestVm(ctx: Ctx, args: string[], timeoutMs: number) {
  // The script keeps its state under the real HOME.
  return run('bash', [VM_SCRIPT, ...args], { log: ctx.log, timeoutMs, env: { HOME: REAL_HOME } });
}

// ── A's adopted box: read it directly over ssh, as its user ──

/** The box's public IP (from Hetzner, by its name label) and the key A's adoption pulled. */
async function boxSsh(ctx: Ctx, script: string) {
  const servers = await hzList('servers');
  const server = servers.find((s) => s.labels?.['agentbox.box'] === v(ctx).boxName);
  expect(server, `no Hetzner server is labelled agentbox.box=${v(ctx).boxName}`);
  const ip = server?.public_net?.ipv4?.ip ?? '';
  const boxes = join(v(ctx).a.home, '.agentbox', 'boxes');
  const exact = join(boxes, String(server?.id), 'ssh', 'id_ed25519');
  // A adopted one box only, so its one key is this box's whatever the dir is named.
  const key = existsSync(exact)
    ? exact
    : (readdirSync(boxes)
        .map((d) => join(boxes, d, 'ssh', 'id_ed25519'))
        .find((f) => existsSync(f)) ?? exact);
  expect(existsSync(key), `A's adoption left no box key under ${boxes}`);
  return run(
    'ssh',
    ['-i', key, ...SSH_OPTS, `vscode@${ip}`, `bash -lc ${JSON.stringify(script)}`],
    {
      log: ctx.log,
      timeoutMs: 120_000,
    },
  );
}

interface ApiBox {
  id: string;
  name?: string;
  provider?: string;
  state?: string;
  status?: string;
  owner?: { id: string; name: string } | null;
  createdBy?: { id: string; name: string } | null;
  projectId?: string;
}

interface ApiProject {
  id: string;
  name: string;
  repo?: string;
  originUrl?: string | null;
}

async function theBox(ctx: Ctx): Promise<ApiBox> {
  const r = await apiOk<{ boxes: ApiBox[] }>(ctx, '/api/v1/boxes', operator(ctx));
  const box = r.boxes.find((b) => b.name === v(ctx).boxName && !b.id.startsWith('job:'));
  if (!box) throw new Error(`box ${v(ctx).boxName} is not listed on the hub`);
  return box;
}

/** A tarball server on this Mac behind a Cloudflare quick tunnel; returns the tarball's URL. */
async function serveTarball(ctx: Ctx, tarball: string): Promise<string> {
  const dir = join(v(ctx).root, 'pkg');
  mkdirSync(dir, { recursive: true });
  copyFileSync(tarball, join(dir, basename(tarball)));
  const log = (name: string) => openSync(join(v(ctx).root, name), 'a');
  const server = spawn('python3', ['-m', 'http.server', String(PORT_PKG), '--bind', '127.0.0.1'], {
    cwd: dir,
    detached: true,
    stdio: ['ignore', log('pkg-server.log'), log('pkg-server.log')],
  });
  server.unref();
  const tunnelLog = join(v(ctx).root, 'tunnel.log');
  const tunnel = spawn(
    'cloudflared',
    ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${String(PORT_PKG)}`],
    { detached: true, stdio: ['ignore', log('tunnel.log'), log('tunnel.log')] },
  );
  tunnel.unref();
  v(ctx).pids = [server.pid ?? 0, tunnel.pid ?? 0].filter((p) => p > 0);
  const base = await poll(
    'the quick tunnel URL',
    async () =>
      /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(
        existsSync(tunnelLog) ? readFileSync(tunnelLog, 'utf8') : '',
      )?.[0],
    { timeoutMs: 60_000, intervalMs: 1000 },
  );
  const url = `${base}/${basename(tarball)}`;
  // A fresh quick-tunnel name takes a moment to resolve.
  await poll(
    'the tarball through the tunnel',
    async () => (await fetch(url, { method: 'HEAD' }).catch(() => null))?.ok,
    { timeoutMs: 120_000, intervalMs: 3000 },
  );
  writeFileSync(ctx.log, `\ntarball served at ${url}\n`, { flag: 'a' });
  return url;
}

function stopLocalProcesses(ctx: Ctx): void {
  for (const pid of v(ctx).pids ?? []) {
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
  v(ctx).pids = [];
}

/**
 * Everything the run made, in dependency order: the box (through the hub), the
 * snapshot the hub baked, the control box, the VM's state, this Mac's server and
 * tunnel, the generated passwords. Idempotent; each part is best-effort so one
 * failure never leaves the rest standing.
 */
async function tearDown(ctx: Ctx): Promise<string[]> {
  const vars = v(ctx);
  const problems: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (vars.deployed && vars.boxName && vars.a) {
    await attempt('destroy the box', async () => {
      const box = await theBox(ctx).catch(() => null);
      if (!box) return;
      await apiOk(ctx, `/api/v1/boxes/${box.id}/destroy`, operator(ctx), { body: {} });
      await poll(
        'the box gone from the hub',
        async () => {
          const r = await apiOk<{ boxes: ApiBox[] }>(ctx, '/api/v1/boxes', operator(ctx));
          return !r.boxes.some((b) => b.id === box.id);
        },
        { timeoutMs: 6 * 60_000, intervalMs: 5000 },
      );
    });
  }
  if (vars.bakedImage) {
    await attempt('delete the baked snapshot', async () => {
      const img = (await hzList('images')).find((i) => i.description === vars.bakedImage);
      if (img) {
        const r = await hcloud(`/images/${String(img.id)}`, 'DELETE');
        expect(r.status === 204 || r.status === 404, `DELETE image -> ${String(r.status)}`);
      }
    });
  }
  if (vars.deployed && vars.a) {
    await attempt('hub destroy', async () => {
      await as(vars.a, ['hub', 'destroy', '--force', '-y'], {
        log: ctx.log,
        timeoutMs: 10 * 60_000,
      });
      vars.deployed = false;
    });
  }
  if (vars.vmTouched) {
    await attempt('reset the VM', async () => {
      await hubTestVm(ctx, ['reset'], 10 * 60_000);
      vars.vmTouched = false;
    });
  }
  stopLocalProcesses(ctx);
  if (vars.localBox && vars.a) {
    await attempt('destroy the local docker box', async () => {
      await as(vars.a, ['destroy', vars.localBox, '-y', '--force'], {
        log: ctx.log,
        allowFail: true,
        timeoutMs: 180_000,
      });
      await run('docker', ['rm', '-f', `agentbox-${vars.localBox}`], { allowFail: true });
      vars.localBox = '';
    });
  }
  if (vars.a) {
    await as(vars.a, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
    killStaleHub(vars.a.port, vars.a.home);
  }
  if (vars.secretsDir) rmSync(vars.secretsDir, { recursive: true, force: true });
  if (vars.root) rmSync(vars.root, { recursive: true, force: true });
  return problems;
}

/** The run's own resources still on Hetzner (polled: a delete takes a moment to show). */
async function leftovers(ctx: Ctx): Promise<{ ours: string[]; others: string[] }> {
  const before = v(ctx).inventory;
  let mine: string[] = [];
  let others: string[] = [];
  for (let i = 0; i < 24; i++) {
    const fresh = await newSince(before);
    const all = Object.entries(fresh).flatMap(([kind, xs]) => xs.map((x) => ({ kind, x })));
    mine = all.filter(({ x }) => ours(ctx, x)).map(({ kind, x }) => `${kind} ${describe(x)}`);
    others = all.filter(({ x }) => !ours(ctx, x)).map(({ kind, x }) => `${kind} ${describe(x)}`);
    if (mine.length === 0) break;
    await sleep(5000);
  }
  return { ours: mine, others };
}

export const s11: ScenarioDef = {
  id: 's11',
  title: 'Two people, two machines, a deployed control box',
  covers: ['TEAM-010', 'TEAM-011', 'TEAM-012', 'TEAM-013', 'TEAM-014', 'TEAM-015', 'TEAM-016'],
  boxes: 2,
  skipOn: (t) =>
    t.id === 'team@hetzner' ? undefined : 'runs only on the opt-in team@hetzner target',
  steps: [
    {
      name: 'A deploys a control box from the run’s tarball and invites B; B enrolls the Linux VM, approving its own code',
      covers: ['TEAM-010'],
      fn: async (ctx) => {
        const root = join(E2E_ROOT, 's11', ctx.opts.runId);
        rmSync(root, { recursive: true, force: true });
        const a: Person = { home: join(root, 'A'), port: PORT_A, cookie: '', userId: '' };
        const b: Person = { home: '', port: 0, cookie: '', userId: '' };
        const secretsDir = join(ctx.opts.runDir, 'secrets-s11');
        mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
        const vars: Partial<S11Vars> = {
          root,
          secretsDir,
          a,
          b,
          pids: [],
          deployed: false,
          vmTouched: false,
          boxName: ctx.box(),
          apiKey: randomBytes(32).toString('hex'),
          adminToken: randomBytes(32).toString('hex'),
        };
        Object.assign(ctx.vars, vars);
        writeHome(a.home, a.port);
        killStaleHub(a.port, a.home);

        // What the account holds before the run, so the end can tell what the run left.
        v(ctx).inventory = await inventory();
        const inv = v(ctx).inventory;
        ctx.note(
          `Hetzner before: ${String(inv.servers.length)} servers, ${String(inv.firewalls.length)} firewalls, ${String(inv.images.length)} snapshots, ${String(inv.sshKeys.length)} ssh keys`,
        );

        // Generated passwords live in 0600 files, deleted at teardown.
        const pw = (who: string) => {
          const f = join(secretsDir, `${who}.password`);
          writeFileSync(f, `${who}-${randomBytes(12).toString('hex')}`, { mode: 0o600 });
          return readFileSync(f, 'utf8');
        };
        const ghToken = readFileSync(join(VM_DIR, 'gh-token'), 'utf8').trim();
        expect(ghToken, `${VM_DIR}/gh-token is empty`);
        const ghUser = (await (
          await fetch('https://api.github.com/user', {
            headers: { authorization: `Bearer ${ghToken}`, 'user-agent': 'agentbox-e2e' },
          })
        ).json()) as { login?: string };
        expect(ghUser.login, "the VM's GitHub token names no account");
        const ghOwner = ghUser.login ?? '';
        v(ctx).repo = `${ghOwner}/${TEST_REPO_NAME}`;
        // A's machine: the Hetzner key only, and the env `hub setup` would have written.
        writeFileSync(join(a.home, '.agentbox', 'secrets.env'), `HCLOUD_TOKEN=${hcloudToken()}\n`, {
          mode: 0o600,
        });
        const cp = join(a.home, '.agentbox', 'control-plane');
        mkdirSync(cp, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(cp, 'control-plane.env'),
          [
            `GH_TOKEN=${ghToken}`,
            `AGENTBOX_RELAY_ADMIN_TOKEN=${v(ctx).adminToken}`,
            `AGENTBOX_HUB_API_KEY=${v(ctx).apiKey}`,
            'AGENTBOX_HUB_PROFILE=hetzner',
            'AGENTBOX_HUB_AUTH=on',
            `BETTER_AUTH_SECRET=${randomBytes(32).toString('base64')}`,
            `AGENTBOX_HUB_ADMIN_EMAIL=${A_EMAIL}`,
            `AGENTBOX_HUB_ADMIN_PASSWORD=${pw('ada')}`,
            '',
          ].join('\n'),
          { mode: 0o600 },
        );

        const tarball = latestTarball();
        const pkgUrl = await serveTarball(ctx, tarball);
        v(ctx).deployed = true;
        await as(a, ['hub', 'deploy', 'hetzner', '--package', pkgUrl, '--sign-in-links'], {
          log: ctx.log,
          timeoutMs: 35 * 60_000,
        });
        // The VPS installed the package; the tunnel is no longer needed.
        stopLocalProcesses(ctx);
        const target = JSON.parse(
          (await as(a, ['hub', 'target', '--json'], { timeoutMs: 60_000 })).stdout,
        ) as { url: string; mode: string };
        expect(target.mode === 'remote', `A's CLI targets a ${target.mode} hub, want remote`);
        v(ctx).hub = target.url.replace(/\/+$/, '');
        const health = (await (await fetch(`${v(ctx).hub}/healthz`)).json()) as {
          version?: string;
        };
        const version = (await as(a, ['--version'])).stdout.trim();
        expect(
          health.version === version,
          `the control box runs ${String(health.version)}, the run's tarball is ${version}`,
        );
        ctx.note(`control box ${v(ctx).hub} runs ${version}`);

        Object.assign(a, await linkSession(ctx, A_EMAIL));
        await apiOk(ctx, '/api/v1/me/git-identity', a, {
          method: 'PUT',
          body: { identity: A_IDENTITY },
        });
        // On a hub with two members the default GitHub account serves only its
        // first owner, so the test account's repos get an account of their own.
        await as(a, ['hub', 'git-account', 'add', '--owner', ghOwner, '--token-stdin'], {
          log: ctx.log,
          input: `${ghToken}\n`,
          timeoutMs: 120_000,
        });

        const invite = await apiOk<{ path: string }>(ctx, '/api/v1/invitations', a, {
          body: { email: B_EMAIL, role: 'member' },
        });
        await apiOk(ctx, '/api/v1/invitations/register', null, {
          body: { token: invite.path.split('/').pop() ?? '', name: 'Bob', password: pw('bob') },
          quiet: true,
        });
        Object.assign(b, await linkSession(ctx, B_EMAIL));
        const bMe = await apiOk<{ role: string }>(ctx, '/api/v1/me', b);
        expect(bMe.role === 'member', `B's role is ${bMe.role}, want member`);
        await apiOk(ctx, '/api/v1/me/git-identity', b, {
          method: 'PUT',
          body: { identity: B_IDENTITY },
        });

        // B's computer: a clean VM with the same CLI and no Hetzner token.
        v(ctx).vmTouched = true;
        await hubTestVm(ctx, ['reset'], 10 * 60_000);
        await run('scp', ['-i', VM_KEY, ...SSH_OPTS, tarball, `dev@${vmIp()}:/home/dev/s11.tgz`], {
          log: ctx.log,
          timeoutMs: 300_000,
        });
        await vm(
          ctx,
          'sudo npm install -g --no-fund --no-audit /home/dev/s11.tgz >/dev/null && rm -f /home/dev/s11.tgz && agentbox --version',
          { timeoutMs: 600_000 },
        );
        // The vault seeds provider keys and agent logins; B's computer keeps neither.
        await vm(
          ctx,
          [
            'rm -f ~/.agentbox/*-credentials.json',
            ': > ~/.agentbox/secrets.env',
            `printf '%s' '${JSON.stringify({ completedAt: new Date().toISOString(), provider: 'hetzner' })}' > ~/.agentbox/setup-complete.json`,
          ].join(' && '),
        );
        await hubTestVm(ctx, ['testrepo'], 300_000);
        const origin = await vm(ctx, `git -C ${VM_PROJECT} remote get-url origin`);
        expect(
          origin.stdout.includes(v(ctx).repo),
          `the VM's test repo is ${origin.stdout.trim()}, want ${v(ctx).repo}`,
        );

        await vmStart(ctx, 'login', `agentbox hub login ${v(ctx).hub} --no-browser`);
        const code = await poll(
          "the VM's enrollment code",
          async () => /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(await vmOutput(ctx, 'login'))?.[1],
          { timeoutMs: 120_000, intervalMs: 2000 },
        );
        // B approves its own computer with its own session; A approves nothing.
        const approved = await apiOk<{ device: { id: string; userId: string | null } }>(
          ctx,
          '/api/v1/devices/approve',
          b,
          { body: { userCode: code } },
        );
        expect(approved.device.userId === b.userId, "the VM's device is not B's");
        const login = await vmWait(ctx, 'login', 180_000);
        expect(login.exitCode === 0, `hub login on the VM exited ${String(login.exitCode)}`);
        const device = JSON.parse(
          (await vm(ctx, 'cat ~/.agentbox/control-plane/device.json', { quiet: true })).stdout,
        ) as { token?: string; deviceId?: string };
        expect(device.token, "the VM's device.json has no token");
        expect(device.deviceId === approved.device.id, "the VM's device.json names another device");
        v(ctx).vmDeviceToken = device.token ?? '';
        v(ctx).vmDeviceId = device.deviceId ?? '';

        const devices = await apiOk<{ devices: { id: string; userId: string | null }[] }>(
          ctx,
          '/api/v1/devices',
          a,
        );
        expect(
          devices.devices.some((d) => d.id === v(ctx).vmDeviceId && d.userId === b.userId),
          "A does not see the VM as B's computer",
        );
        expect(
          devices.devices.some((d) => d.userId === a.userId),
          "the deploy did not enroll A's Mac as A's computer",
        );
      },
    },
    {
      name: 'A registers a project from the Mac with hub project push: the control box lists it before any box, once, with its seed',
      covers: ['TEAM-016'],
      fn: async (ctx) => {
        const { a, root } = v(ctx);
        // The test repo's origin; nothing is cloned or fetched, the push reads it locally.
        const originUrl = `https://github.com/${v(ctx).repo}.git`;
        const repo = join(root, 'push-repo');
        mkdirSync(repo, { recursive: true });
        await run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
        writeFileSync(join(repo, 'README.md'), '# s11 project push\n');
        await run(
          'git',
          [
            '-c',
            'user.name=e2e',
            '-c',
            'user.email=e2e@example.com',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            'init',
            '--allow-empty',
          ],
          { cwd: repo },
        );
        await run('git', ['remote', 'add', 'origin', originUrl], { cwd: repo });
        // Untracked, not ignored: what the seed carries.
        writeFileSync(join(repo, 'notes.txt'), 'not committed\n');

        const before = await apiOk<{ projects: ApiProject[] }>(ctx, '/api/v1/projects', a);
        const sameRepo = (p: ApiProject) =>
          (p.originUrl ?? '').replace(/\.git$/, '').endsWith(v(ctx).repo);
        expect(
          !before.projects.some(sameRepo),
          'the control box lists the test repo before the push',
        );

        const pushed = await as(a, ['hub', 'project', 'push'], {
          cwd: repo,
          log: ctx.log,
          timeoutMs: 300_000,
        });
        const said = stripAnsi(`${pushed.stdout}\n${pushed.stderr}`);
        expect(
          /Registered project/.test(said),
          `push did not register: ${said.trim().slice(-300)}`,
        );

        const after = await apiOk<{ projects: ApiProject[] }>(ctx, '/api/v1/projects', a);
        const listed = after.projects.filter(sameRepo);
        expect(
          listed.length === 1,
          `the control box lists ${String(listed.length)} projects for the repo, want 1`,
        );
        const project = listed[0]!;
        expect(
          project.originUrl === originUrl,
          `the project's origin is ${String(project.originUrl)}`,
        );
        ctx.note(`project ${project.name} (${project.id}) listed after the push`);

        // A re-push finds it registered: still one card.
        const again = await as(a, ['hub', 'project', 'push'], {
          cwd: repo,
          log: ctx.log,
          timeoutMs: 300_000,
        });
        expect(
          /Already registered/.test(stripAnsi(again.stdout + again.stderr)),
          're-push did not report the project as already registered',
        );
        const twice = await apiOk<{ projects: ApiProject[] }>(ctx, '/api/v1/projects', a);
        expect(twice.projects.filter(sameRepo).length === 1, 'a re-push added a second card');

        const seed = await apiOk<{
          custodyAvailable?: boolean;
          seed: { hasUntracked: boolean } | null;
        }>(ctx, `/api/v1/projects/${project.id}/seed`, a);
        expect(seed.custodyAvailable === true, 'the project has no custody on the control box');
        expect(seed.seed?.hasUntracked, 'the control box holds no untracked-files seed for it');

        // Its id is a project id a hub create takes: the preflight answers for it.
        const pre = await apiOk<{ unavailable: { topic: string }[] }>(
          ctx,
          `/api/v1/projects/${project.id}/create-preflight`,
          a,
          { body: { agent: 'claude' } },
        );
        expect(
          pre.unavailable.some((u) => u.topic === 'carry'),
          'the preflight does not treat the project as a repo the control box clones',
        );
      },
    },
    {
      name: 'the control box bakes the Hetzner base',
      fn: async (ctx) => {
        const { a } = v(ctx);
        await as(a, ['prepare', '--provider', 'hetzner'], {
          log: ctx.log,
          timeoutMs: 45 * 60_000,
        });
        const status = await as(a, ['prepare', '--status', '--provider', 'hetzner'], {
          log: ctx.log,
          timeoutMs: 120_000,
        });
        const desc = /agentbox-base-[a-z0-9]+/.exec(status.stdout)?.[0];
        expect(desc, `prepare --status names no base: ${status.stdout.trim().slice(-300)}`);
        const img = (await hzList('images')).find((i) => i.description === desc);
        expect(img, `the base ${String(desc)} is not a snapshot on Hetzner`);
        expect(
          !v(ctx).inventory.images.includes(img?.id ?? -1),
          `the base ${String(desc)} existed before the run: the hub reused it instead of baking`,
        );
        v(ctx).bakedImage = desc ?? '';
        ctx.note(`baked ${String(desc)} (snapshot ${String(img?.id)})`);
      },
    },
    {
      name: 'B creates a Hetzner box for A from the VM, which holds no Hetzner token; A owns it and attaches from the Mac',
      covers: ['TEAM-011'],
      fn: async (ctx) => {
        const { a, b, boxName } = v(ctx);
        const keys = await vm(
          ctx,
          'grep -c HCLOUD ~/.agentbox/secrets.env; printenv HCLOUD_TOKEN | wc -c',
          { allowFail: true },
        );
        expect(
          keys.stdout.trim().split(/\s+/).join(',') === '0,0',
          `the VM holds a Hetzner token (${keys.stdout.trim()})`,
        );

        await vmStart(
          ctx,
          'create',
          `agentbox create --provider hetzner --owner ${A_EMAIL} -n ${boxName} -y`,
        );
        const created = await vmWait(ctx, 'create', 25 * 60_000);
        expect(created.exitCode === 0, `create on the VM exited ${String(created.exitCode)}`);

        const box = await theBox(ctx);
        v(ctx).boxId = box.id;
        expect(box.provider === 'hetzner', `the box runs on ${String(box.provider)}`);
        expect(box.owner?.id === a.userId, `owner is ${JSON.stringify(box.owner)}, want A`);
        expect(
          box.createdBy?.id === b.userId,
          `createdBy is ${JSON.stringify(box.createdBy)}, want B`,
        );
        // The repo stays one project: the box (keyed by B's folder) takes the place
        // of the card A's push registered, not a second card beside it.
        const projects = await apiOk<{ projects: ApiProject[] }>(ctx, '/api/v1/projects', a);
        const forRepo = projects.projects.filter((p) =>
          (p.originUrl ?? '').replace(/\.git$/, '').endsWith(v(ctx).repo),
        );
        expect(
          forRepo.length === 1 && forRepo[0]?.id === box.projectId,
          `the repo is listed as ${String(forRepo.length)} projects (${forRepo.map((p) => p.id).join(', ')}), want one holding the box`,
        );

        // A's terminal on the box, from the Mac: the attach gate passes and ssh reaches it.
        const shell = await as(
          a,
          ['shell', boxName, '--', 'git', '-C', '/workspace', 'remote', 'get-url', 'origin'],
          {
            log: ctx.log,
            timeoutMs: 300_000,
          },
        );
        expect(
          shell.stdout.includes(v(ctx).repo),
          `A's shell on the box reads origin ${shell.stdout.trim()}`,
        );
        const may = await api(ctx, `/api/v1/boxes/${box.id}/attach`, a, { body: {} });
        expect(may.status === 200, `attach as A -> ${String(may.status)}, want 200`);

        // B, from the VM, is refused and told whose box it is and how to take it over.
        const refused = await vm(ctx, `cd ${VM_PROJECT} && agentbox attach ${boxName}`, {
          allowFail: true,
          timeoutMs: 180_000,
        });
        const said = `${refused.stdout}\n${refused.stderr}`;
        expect(refused.exitCode !== 0, "B attached to A's box");
        expect(
          said.includes('agentbox assign') && /ada/i.test(said),
          `the refusal does not name the owner and \`agentbox assign\`: ${said.trim().slice(-300)}`,
        );
      },
    },
    {
      name: 'B takes the box over with assign from the VM, may attach from it, and the box commits as B',
      covers: ['TEAM-012'],
      fn: async (ctx) => {
        const { b, boxName } = v(ctx);
        const assigned = await vm(ctx, `cd ${VM_PROJECT} && agentbox assign ${boxName}`, {
          timeoutMs: 420_000,
        });
        expect(/is now Bob's/.test(assigned.stdout), `assign said: ${assigned.stdout.trim()}`);
        const box = await theBox(ctx);
        expect(box.owner?.id === b.userId, `owner is ${JSON.stringify(box.owner)}, want B`);
        const may = await api(
          ctx,
          `/api/v1/boxes/${box.id}/attach`,
          {
            bearer: v(ctx).vmDeviceToken,
          },
          { body: {} },
        );
        expect(may.status === 200, `attach with the VM's token -> ${String(may.status)}, want 200`);

        // The box's git identity is B's now. Read straight from the box, as its user.
        const commit = await boxSsh(
          ctx,
          'cd /workspace && git -c commit.gpgsign=false commit --allow-empty -qm s11-as-bob && git log -1 --format=%an%n%ae',
        );
        const [name, email] = commit.stdout.trim().split('\n').slice(-2);
        expect(
          name === B_IDENTITY.name && email === B_IDENTITY.email,
          `the box commits as ${String(name)} <${String(email)}>, want B's identity`,
        );
      },
    },
    {
      name: 'B opens a terminal on the box from the VM',
      covers: ['TEAM-012'],
      group: 'vm-terminal',
      // The box's Cloud Firewall admits the control box and the admin's computer
      // only; a computer without the Hetzner key cannot add its own address.
      expectedFail:
        "a member's computer with no Hetzner key cannot reach a hub-built Hetzner box over SSH: the box firewall admits only the control box and the deploying admin's IP (docs/release-e2e-backlog.md)",
      fn: async (ctx) => {
        const shell = await vm(
          ctx,
          `cd ${VM_PROJECT} && agentbox shell ${v(ctx).boxName} -- git -C /workspace log -1 --format=%an`,
          { allowFail: true, timeoutMs: 300_000 },
        );
        expect(
          shell.exitCode === 0 && shell.stdout.includes(B_IDENTITY.name),
          `B's shell from the VM exited ${String(shell.exitCode)}: ${`${shell.stdout}\n${shell.stderr}`.trim().slice(-400)}`,
        );
      },
    },
    {
      name: 'A removes B: the VM is cut off at once, B’s box stops with no owner',
      covers: ['TEAM-013'],
      fn: async (ctx) => {
        const { a, b } = v(ctx);
        const members = await apiOk<{ members: { id: string; userId: string }[] }>(
          ctx,
          '/api/v1/members',
          a,
        );
        const m = members.members.find((x) => x.userId === b.userId);
        expect(m, 'B is not a member');
        await apiOk(ctx, `/api/v1/members/${m?.id ?? ''}`, a, { method: 'DELETE' });

        const cut = await api(ctx, '/api/v1/boxes', { bearer: v(ctx).vmDeviceToken });
        expect(
          cut.status === 401,
          `the VM's device token answered ${String(cut.status)}, want 401`,
        );
        const ls = await vm(ctx, `cd ${VM_PROJECT} && agentbox ls -g -j`, {
          allowFail: true,
          timeoutMs: 120_000,
        });
        expect(ls.exitCode !== 0, "the VM still lists the hub's boxes after B's removal");

        const box = await poll(
          'B’s box stopped and unassigned',
          async () => {
            const bx = await theBox(ctx);
            const state = bx.state ?? bx.status;
            return !bx.owner && state !== 'running' ? bx : undefined;
          },
          { timeoutMs: 8 * 60_000, intervalMs: 5000 },
        );
        ctx.note(`box after removal: state ${String(box.state ?? box.status)}, no owner`);
      },
    },
    {
      name: 'A builds a docker box on the Mac beside the control box: listed under This Mac, pushed, an approval answered there, destroyed',
      covers: ['TEAM-015'],
      fn: async (ctx) => {
        const { a, root } = v(ctx);
        const name = ctx.box('-local');
        // A plain repo with a local bare origin: the push lands on disk, no GitHub.
        const origin = join(root, 'local-origin.git');
        const repo = join(root, 'local-repo');
        mkdirSync(repo, { recursive: true });
        await run('git', ['init', '-q', '--bare', origin]);
        await run('git', ['init', '-q', '-b', 'main'], { cwd: repo });
        writeFileSync(join(repo, 'README.md'), '# s11 local box\n');
        const git = (args: string[]) =>
          run(
            'git',
            [
              '-c',
              'user.name=e2e',
              '-c',
              'user.email=e2e@example.com',
              '-c',
              'commit.gpgsign=false',
              ...args,
            ],
            { cwd: repo },
          );
        await git(['add', '.']);
        await git(['commit', '-qm', 'init']);
        await git(['remote', 'add', 'origin', origin]);
        await git(['push', '-q', 'origin', 'main']);

        v(ctx).localBox = name;
        const created = await as(a, ['create', '-y', '-n', name, '--provider', 'docker'], {
          cwd: repo,
          log: ctx.log,
          timeoutMs: 20 * 60_000,
          env: { AGENTBOX_CARRY: 'skip' },
        });
        const said = stripAnsi(`${created.stdout}\n${created.stderr}`);
        expect(
          said.includes('Built on this Mac: it stops when this Mac sleeps'),
          'the create did not print the one-line notice',
        );
        expect(
          !/not supported|is refused|inactive/i.test(said),
          `the create warned about local docker: ${said.trim().slice(-300)}`,
        );

        // `ls`: a section per hub, the box under This Mac, no inactive tag.
        const ls = stripAnsi((await as(a, ['ls'], { cwd: repo, timeoutMs: 120_000 })).stdout);
        const mac = ls.indexOf('This Mac');
        expect(ls.includes('Control box ') && mac !== -1, `ls has no per-hub sections:\n${ls}`);
        expect(ls.indexOf(name) > mac, `the box is not listed under This Mac:\n${ls}`);
        expect(!ls.includes('(inactive)'), `ls tags the box inactive:\n${ls}`);
        const listed = JSON.parse(
          (await as(a, ['ls', '--json'], { cwd: repo, timeoutMs: 120_000 })).stdout,
        ) as { name?: string; task?: string; hub?: { name?: string } }[];
        const row = listed.find((b) => (b.name ?? b.task) === name);
        expect(row?.hub?.name === 'local', `ls --json: ${JSON.stringify(row?.hub)}, want local`);

        // A box op reaches the hub that owns it: the push goes through this Mac's hub.
        await as(a, ['git', 'push', name], { cwd: repo, log: ctx.log, timeoutMs: 180_000 });
        const refs = await run('git', ['--git-dir', origin, 'for-each-ref', '--format=%(refname)']);
        expect(
          refs.stdout.includes(`refs/heads/agentbox/${name}`),
          `the push did not reach the origin: ${refs.stdout.trim()}`,
        );

        // An approval raised by the box waits on this Mac's hub and is answered there.
        const outside = join(root, 'outside-the-workspace.md');
        const copy = run(
          'docker',
          [
            'exec',
            '-u',
            'vscode',
            `agentbox-${name}`,
            'bash',
            '-lc',
            `agentbox-ctl cp toHost /workspace/README.md ${JSON.stringify(outside)}`,
          ],
          { allowFail: true, timeoutMs: 300_000 },
        );
        const pending = await poll(
          'the approval on this Mac’s hub',
          async () => {
            const r = await as(a, ['hub', 'approvals', 'list', '--json'], {
              cwd: repo,
              allowFail: true,
              timeoutMs: 60_000,
            });
            if (r.exitCode !== 0) return undefined;
            const all = JSON.parse(r.stdout) as { id: string; hub?: string }[];
            return all.find((x) => x.hub === 'local');
          },
          { timeoutMs: 3 * 60_000, intervalMs: 3000 },
        );
        await as(a, ['hub', 'approvals', 'answer', pending.id, 'n'], {
          cwd: repo,
          log: ctx.log,
          timeoutMs: 60_000,
        });
        const denied = await copy;
        expect(denied.exitCode !== 0, 'the copy went through after a "no"');
        expect(!existsSync(outside), 'the denied copy wrote the file');

        await as(a, ['destroy', name, '-y', '--force'], {
          cwd: repo,
          log: ctx.log,
          timeoutMs: 180_000,
        });
        const left = await run('docker', ['ps', '-a', '--format', '{{.Names}}']);
        expect(!left.stdout.includes(`agentbox-${name}`), 'the container outlived destroy');
        v(ctx).localBox = '';
      },
    },
    {
      name: 'the teardown leaves nothing the run made on Hetzner',
      covers: ['TEAM-014'],
      fn: async (ctx) => {
        const problems = await tearDown(ctx);
        v(ctx).tornDown = true;
        const left = await leftovers(ctx);
        if (left.others.length > 0) {
          ctx.note(`new on Hetzner but not the run's: ${left.others.join('; ')}`);
        }
        expect(problems.length === 0, `the teardown hit: ${problems.join('; ')}`);
        expect(left.ours.length === 0, `left on Hetzner: ${left.ours.join('; ')}`);
        ctx.note('Hetzner leftover check: nothing the run made is left');
      },
    },
  ],
  teardown: async (ctx) => {
    const vars = v(ctx);
    if (!vars.root || vars.tornDown) return;
    const problems = await tearDown(ctx);
    for (const p of problems) writeFileSync(ctx.log, `\n!! ${p}\n`, { flag: 'a' });
    if (!vars.inventory) return;
    const left = await leftovers(ctx);
    const line = left.ours.length
      ? `s11 teardown: LEFT on Hetzner: ${left.ours.join('; ')}`
      : 's11 teardown: nothing the run made is left on Hetzner';
    writeFileSync(ctx.log, `\n${line}\n`, { flag: 'a' });
    progress(line);
  },
};
