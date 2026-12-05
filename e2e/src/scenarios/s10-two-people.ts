import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { E2E_HUB_PORT, E2E_ROOT, REAL_HOME, killStaleHub } from '../lib/env.js';
import {
  ab,
  poll,
  run,
  sleep,
  type RunOptions as ExecOptions,
  type RunResult,
} from '../lib/exec.js';
import { hubFetch } from '../lib/hub.js';
import type { Ctx, ScenarioDef } from '../lib/runner.js';

/**
 * S10: two people on one hub. One machine plays both: person A's HOME runs the
 * hub (`hub expose`, the password profile), person B's HOME is a
 * second computer enrolled with `hub login`, and a third HOME is B's second
 * computer, enrolled the same way. Each HOME has its own relay port,
 * never the e2e hub's or 8787. Ground truth is read from `/api/v1` and from
 * inside the box.
 */

// Two ports the e2e hub (E2E_HUB_PORT) and a user's real hub (8787) never use.
const PORT_A = E2E_HUB_PORT + 14;
const PORT_B = E2E_HUB_PORT + 15;
// B's second computer.
const PORT_B2 = E2E_HUB_PORT + 16;
const HUB = `http://127.0.0.1:${String(PORT_A)}`;

const A_EMAIL = 'ada@example.com';
const B_EMAIL = 'bob@example.com';
const A_IDENTITY = { name: 'Ada E2E', email: 'ada-commits@example.com' };
const B_IDENTITY = { name: 'Bob E2E', email: 'bob-commits@example.com' };
// What each person's login looks like inside a box: never a real credential.
const A_MARKER = 'E2EADAMARKER';
const B_MARKER = 'E2EBOBMARKER';
const B_ACCOUNT = 'bob_key';
// The repo both of B's computers have a clone of. Never fetched: only its key matters.
const APP_ORIGIN = 'https://github.com/example/s10-app.git';
const APP_REPO_KEY = 'github.com/example/s10-app';

interface Person {
  home: string;
  port: number;
  /** The better-auth session cookie header. */
  cookie: string;
  userId: string;
}

interface S10Vars {
  root: string;
  repo: string;
  password: { a: string; b: string };
  apiKey: string;
  adminToken: string;
  a: Person;
  b: Person;
  /** B's second computer: its own HOME, relay port and device token. */
  b2: Person;
  bDeviceToken: string;
  bDeviceId: string;
  b2DeviceToken: string;
  b2DeviceId: string;
  /** The cloud-shaped registration the host-reach step makes, forgotten after it. */
  reachBoxId: string;
  boxName: string;
  boxId: string;
  workspaceId: string;
  taskId: string;
}
const v = (ctx: Ctx) => ctx.vars as unknown as S10Vars;

/** Short paths: tmux and ssh sockets live under these HOMEs. */
function scratchRoot(ctx: Ctx): string {
  return join(E2E_ROOT, 's10', `${ctx.opts.runId}-${ctx.target.slug}`);
}

function writeHome(home: string, port: number): void {
  mkdirSync(join(home, '.agentbox'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'tmux'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, '.agentbox', 'config.yaml'),
    stringify({
      schema: 1,
      relay: { port },
      portless: { enabled: false },
      // The agent config volumes are engine-global: never write the user's.
      box: { isolateClaudeConfig: true, isolateCodexConfig: true, isolateOpencodeConfig: true },
    }),
  );
  writeFileSync(
    join(home, '.agentbox', 'setup-complete.json'),
    JSON.stringify({ completedAt: new Date().toISOString(), provider: 'docker' }),
  );
  // Docker Desktop finds its context through ~/.docker.
  const docker = join(REAL_HOME, '.docker');
  if (existsSync(docker)) symlinkSync(docker, join(home, '.docker'));
}

/** Run the e2e CLI as one person: their HOME, their relay port, no GitHub, no host login. */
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
    // A's hub must hold only A's fake login; GitHub is not part of this scenario.
    unsetEnv: ['GH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', ...(opts.unsetEnv ?? [])],
  });
}

type Auth = { cookie: string } | { bearer: string } | { apiKey: string; adminToken: string };

async function api(
  ctx: Ctx,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const headers: Record<string, string> = { origin: HUB };
  if (auth && 'cookie' in auth) headers['cookie'] = auth.cookie;
  if (auth && 'bearer' in auth) headers['authorization'] = `Bearer ${auth.bearer}`;
  if (auth && 'apiKey' in auth) {
    headers['authorization'] = `Bearer ${auth.apiKey}`;
    headers['x-agentbox-admin-token'] = auth.adminToken;
  }
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const res = await fetch(`${HUB}${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  writeFileSync(
    ctx.log,
    `\n> ${method} ${path} -> ${String(res.status)}\n${text.slice(0, 2000)}\n`,
    {
      flag: 'a',
    },
  );
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // not JSON
  }
  return { status: res.status, body, headers: res.headers };
}

async function apiOk<T>(
  ctx: Ctx,
  path: string,
  auth: Auth | null,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  const r = await api(ctx, path, auth, init);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(
      `${init.method ?? 'GET'} ${path} -> ${String(r.status)}: ${JSON.stringify(r.body).slice(0, 400)}`,
    );
  }
  return r.body as T;
}

async function signIn(
  ctx: Ctx,
  email: string,
  password: string,
): Promise<{ cookie: string; userId: string }> {
  const r = await api(ctx, '/api/auth/sign-in/email', null, { body: { email, password } });
  if (r.status !== 200) throw new Error(`sign-in as ${email} -> ${String(r.status)}`);
  const cookie = r.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  const me = await apiOk<{ user: { id: string } }>(ctx, '/api/v1/me', { cookie });
  return { cookie, userId: me.user.id };
}

/**
 * Enroll `p`'s HOME as a computer of `owner`: `hub login --no-browser` waits for
 * its code, which `reader` (an owner) sees waiting and `owner` approves.
 */
async function enroll(
  ctx: Ctx,
  p: Person,
  owner: Person,
  reader: Person,
): Promise<{ id: string; token: string }> {
  const login = as(p, ['hub', 'login', HUB, '--no-browser'], {
    log: ctx.log,
    timeoutMs: 180_000,
  });
  // Awaited below; a step that fails first must not leave it rejecting unhandled.
  login.catch(() => undefined);
  // `run` writes the CLI's output only once it exits, so read the waiting code from
  // the hub (an owner sees it) rather than from the screen it would be read on.
  const code = await poll(
    'the enrollment code',
    async () => {
      const pending = await apiOk<{ pending?: { userCode: string }[] }>(
        ctx,
        '/api/v1/devices/pending',
        reader,
      );
      return pending.pending?.find((x) => x.userCode)?.userCode;
    },
    { timeoutMs: 60_000, intervalMs: 1000 },
  );
  const approved = await apiOk<{ device: { id: string; userId: string | null } }>(
    ctx,
    '/api/v1/devices/approve',
    owner,
    { body: { userCode: code } },
  );
  expect(approved.device.userId === owner.userId, 'the device does not belong to its approver');
  await login;
  const device = JSON.parse(
    readFileSync(join(p.home, '.agentbox', 'control-plane', 'device.json'), 'utf8'),
  ) as { token?: string; deviceId?: string };
  expect(device.token, `${p.home}: device.json has no token`);
  expect(device.deviceId === approved.device.id, 'device.json names another device');
  return { id: approved.device.id, token: device.token ?? '' };
}

/** A computer's hub log (`~/.agentbox/hub.log`), from byte `from` on. */
function hubLog(p: { home: string }, from = 0): string {
  const f = join(p.home, '.agentbox', 'hub.log');
  return existsSync(f) ? readFileSync(f).subarray(from).toString('utf8') : '';
}

function hubLogSize(p: { home: string }): number {
  const f = join(p.home, '.agentbox', 'hub.log');
  return existsSync(f) ? statSync(f).size : 0;
}

/** That computer's hub is up and its relay holds the control box's host-action stream. */
async function draining(ctx: Ctx, p: Person, what: string): Promise<void> {
  const up = await fetch(`http://127.0.0.1:${String(p.port)}/healthz`).then(
    (r) => r.ok,
    () => false,
  );
  const from = up ? 0 : hubLogSize(p);
  if (!up)
    await as(p, ['hub', 'start', '--local', '--no-open'], { log: ctx.log, timeoutMs: 120_000 });
  await poll(
    `${what} draining host actions from the hub`,
    async () =>
      /host-reach: (streaming host actions|long polling for host actions)/.test(hubLog(p, from)),
    { timeoutMs: 90_000, intervalMs: 1000 },
  );
}

/** A clone of APP_ORIGIN holding a data file, as a person's computer would have it. */
async function appClone(ctx: Ctx, dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => run('git', args, { cwd: dir, log: ctx.log });
  await git(['init', '-q', '-b', 'main']);
  await git(['remote', 'add', 'origin', APP_ORIGIN]);
  writeFileSync(join(dir, 'data.csv'), 'id,value\n1,s10\n');
  await git(['add', 'data.csv']);
  await git([
    '-c',
    'user.name=S10',
    '-c',
    'user.email=s10@example.com',
    'commit',
    '-q',
    '-m',
    'data',
  ]);
}

interface ApiApproval {
  id: string;
  boxId: string;
  command?: string;
}

interface RpcAnswer {
  exitCode?: number;
  stderr?: string;
}

/** What a box's `agentbox-ctl cp fromHost data.csv /workspace/` sends its hub. */
async function boxCpFromHost(ctx: Ctx, boxToken: string, timeoutMs: number): Promise<RpcAnswer> {
  const res = await fetch(`${HUB}/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${boxToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'cp.fromHost',
      params: { sources: ['data.csv'], dest: '/workspace/' },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  writeFileSync(ctx.log, `\n> POST /rpc cp.fromHost -> ${String(res.status)}\n${text}\n`, {
    flag: 'a',
  });
  try {
    return JSON.parse(text) as RpcAnswer;
  } catch {
    return { stderr: text };
  }
}

const operator = (ctx: Ctx): Auth => ({ apiKey: v(ctx).apiKey, adminToken: v(ctx).adminToken });

interface ApiBox {
  id: string;
  name?: string;
  state?: string;
  status?: string;
  owner?: { id: string; name: string };
  createdBy?: { id: string; name: string };
  subscriptions?: Record<string, string>;
  accounts?: Record<string, string>;
  [k: string]: unknown;
}

async function theBox(ctx: Ctx): Promise<ApiBox> {
  const r = await apiOk<{ boxes: ApiBox[] }>(ctx, '/api/v1/boxes', operator(ctx));
  const box = r.boxes.find((b) => b.name === v(ctx).boxName && !b.id.startsWith('job:'));
  if (!box) throw new Error(`box ${v(ctx).boxName} is not listed on the hub`);
  return box;
}

/**
 * Read the box straight from the docker engine, as its user. The box was built by
 * A's hub on this machine's engine; B's CLI, playing another computer, has no
 * container to exec into (a docker box lives on the engine that built it).
 */
function boxSh(ctx: Ctx, script: string, user = 'vscode'): Promise<RunResult> {
  return run(
    'docker',
    ['exec', '-u', user, `agentbox-${v(ctx).boxName}`, 'bash', '-lc', `cd /workspace && ${script}`],
    { log: ctx.log, timeoutMs: 120_000 },
  );
}

/** `POST /boxes/{id}/attach`: what attach, shell and open ask before opening a terminal. */
async function attachStatus(ctx: Ctx, auth: Auth): Promise<number> {
  return (await api(ctx, `/api/v1/boxes/${v(ctx).boxId}/attach`, auth, { body: {} })).status;
}

/**
 * Every place a login can sit in the box: the credential file and every process's
 * env, read as root so no process is skipped. Prints only the markers found.
 */
const LOGIN_PLACES =
  '{ cat /home/vscode/.claude/.credentials.json; ' +
  "for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < \"$f\"; done; } 2>/dev/null " +
  `| grep -a -o -E '${A_MARKER}|${B_MARKER}' | sort | uniq -c`;

function expect(cond: unknown, what: string): void {
  if (!cond) throw new Error(what);
}

export const s10: ScenarioDef = {
  id: 's10',
  title: 'Two people, one hub',
  covers: [
    'TEAM-001',
    'TEAM-002',
    'TEAM-003',
    'TEAM-004',
    'TEAM-005',
    'TEAM-006',
    'TEAM-007',
    'TEAM-008',
    'TEAM-009',
  ],
  boxes: 1,
  skipOn: (t) =>
    t.kind === 'docker'
      ? undefined
      : 'runs on the docker targets only: the hub is an exposed loopback hub on the runner',
  steps: [
    {
      name: 'A sets up a hub with users, invites B; B registers and enrolls a computer',
      covers: ['TEAM-001'],
      fn: async (ctx) => {
        const root = scratchRoot(ctx);
        rmSync(root, { recursive: true, force: true });
        const a = { home: join(root, 'A'), port: PORT_A, cookie: '', userId: '' };
        const b = { home: join(root, 'B'), port: PORT_B, cookie: '', userId: '' };
        const b2 = { home: join(root, 'B2'), port: PORT_B2, cookie: '', userId: '' };
        for (const p of [a, b, b2]) {
          writeHome(p.home, p.port);
          killStaleHub(p.port, p.home);
        }
        const vars: Partial<S10Vars> = {
          root,
          a,
          b,
          b2,
          repo: join(root, 'repo'),
          boxName: ctx.box(),
          password: {
            a: `a-${randomBytes(9).toString('hex')}`,
            b: `b-${randomBytes(9).toString('hex')}`,
          },
          apiKey: randomBytes(32).toString('hex'),
          adminToken: randomBytes(32).toString('hex'),
        };
        Object.assign(ctx.vars, vars);

        // `hub setup` prompts; a pre-seeded env file is the scripted way in (docs/hub-testing.md).
        const cp = join(a.home, '.agentbox', 'control-plane');
        mkdirSync(cp, { recursive: true, mode: 0o700 });
        writeFileSync(
          join(cp, 'control-plane.env'),
          [
            `AGENTBOX_RELAY_ADMIN_TOKEN=${v(ctx).adminToken}`,
            `AGENTBOX_HUB_API_KEY=${v(ctx).apiKey}`,
            `BETTER_AUTH_SECRET=${randomBytes(32).toString('base64')}`,
            `AGENTBOX_HUB_ADMIN_EMAIL=${A_EMAIL}`,
            `AGENTBOX_HUB_ADMIN_PASSWORD=${v(ctx).password.a}`,
            '',
          ].join('\n'),
          { mode: 0o600 },
        );
        // A's default claude login, as `hub credentials push` would leave it on the hub's
        // machine. Fake: the box never reaches Anthropic in this scenario.
        writeFileSync(
          join(a.home, '.agentbox', 'claude-credentials.json'),
          JSON.stringify({
            claudeAiOauth: {
              accessToken: `sk-ant-oat01-${A_MARKER}`,
              refreshToken: `sk-ant-ort01-${A_MARKER}`,
              expiresAt: 4102444800000,
              // claude blanks the tokens of a login Anthropic refuses but keeps its scopes.
              scopes: ['user:inference', `e2e:${A_MARKER}`],
              subscriptionType: 'max',
            },
          }),
          { mode: 0o600 },
        );

        // A docker box calls home at host.docker.internal: Docker Desktop reaches the
        // Mac's loopback through it, a Linux docker bridge does not, so on Linux the
        // hub listens on every interface (random keys, for the minutes the step runs).
        const bind = ctx.target.host === 'linux' ? '0.0.0.0' : '127.0.0.1';
        await as(a, ['hub', 'expose', '--bind', bind, '--no-autostart'], {
          log: ctx.log,
          timeoutMs: 180_000,
        });
        await poll('A hub /healthz', async () => (await fetch(`${HUB}/healthz`)).ok, {
          timeoutMs: 60_000,
          intervalMs: 1000,
        });

        Object.assign(a, await signIn(ctx, A_EMAIL, v(ctx).password.a));
        const me = await apiOk<{ role: string }>(ctx, '/api/v1/me', a);
        expect(me.role === 'owner', `A's role is ${me.role}, want owner`);

        const inv = await apiOk<{ path: string }>(ctx, '/api/v1/invitations', a, {
          body: { email: B_EMAIL, role: 'member' },
        });
        const token = inv.path.split('/').pop() ?? '';
        await apiOk(ctx, '/api/v1/invitations/register', null, {
          body: { token, name: 'Bob', password: v(ctx).password.b },
        });
        Object.assign(b, await signIn(ctx, B_EMAIL, v(ctx).password.b));
        const bMe = await apiOk<{ role: string }>(ctx, '/api/v1/me', b);
        expect(bMe.role === 'member', `B's role is ${bMe.role}, want member`);

        for (const [p, identity] of [
          [a, A_IDENTITY],
          [b, B_IDENTITY],
        ] as const) {
          await apiOk(ctx, '/api/v1/me/git-identity', p, { method: 'PUT', body: { identity } });
        }
        // B's own subscription: a claude API key, B's only claude account.
        await apiOk(ctx, '/api/v1/accounts', b, {
          body: {
            agent: 'claude',
            id: B_ACCOUNT,
            kind: 'api-key',
            // The shape claude accepts (40+ characters after the prefix).
            token: `sk-ant-api03-${B_MARKER}${'x'.repeat(48)}`,
          },
        });

        // Make default: an API key is used only once chosen (else the person's default login).
        await apiOk(ctx, '/api/v1/accounts/default', b, {
          method: 'PUT',
          body: { agent: 'claude', account: B_ACCOUNT },
        });

        // B's computer: `hub login` waits for the code to be approved; B approves it.
        const device = await enroll(ctx, b, b, a);
        v(ctx).bDeviceToken = device.token;
        v(ctx).bDeviceId = device.id;
        const devices = await apiOk<{ devices: { id: string; userId: string | null }[] }>(
          ctx,
          '/api/v1/devices',
          b,
        );
        expect(
          devices.devices.some((d) => d.id === device.id && d.userId === b.userId),
          "B's device is not listed as B's",
        );
      },
    },
    {
      name: 'B creates a box for A: A owns it, runs on A’s login and commits as A',
      covers: ['TEAM-002'],
      fn: async (ctx) => {
        const { a, b, repo } = v(ctx);
        mkdirSync(repo, { recursive: true });
        await run('git', ['init', '-q', '-b', 'main'], { cwd: repo, log: ctx.log });
        await run(
          'git',
          [
            '-c',
            'user.name=S10',
            '-c',
            'user.email=s10@example.com',
            'commit',
            '-q',
            '--allow-empty',
            '-m',
            'init',
          ],
          { cwd: repo, log: ctx.log },
        );
        const project = await apiOk<{ id: string }>(ctx, '/api/v1/projects', a, {
          body: { path: repo },
        });
        // B's CLI cannot route a docker create to another machine's hub (docker
        // stays on the machine that builds it), so B asks through the API with
        // their device token: the call behind New box > Run for.
        const created = await apiOk<{ jobId: string }>(
          ctx,
          '/api/v1/boxes',
          { bearer: v(ctx).bDeviceToken },
          {
            body: {
              projectId: project.id,
              provider: 'docker',
              agent: 'claude',
              name: v(ctx).boxName,
              ownerUserId: a.userId,
            },
          },
        );
        const job = await poll(
          `create job ${created.jobId}`,
          async () => {
            const r = await apiOk<{ job?: { status: string }; status?: string }>(
              ctx,
              `/api/v1/jobs/${created.jobId}`,
              operator(ctx),
            );
            const status = r.job?.status ?? r.status;
            return status && !['queued', 'running'].includes(status) ? status : undefined;
          },
          { timeoutMs: 30 * 60_000, intervalMs: 5000 },
        );
        if (job !== 'done') {
          const logs = await api(ctx, `/api/v1/jobs/${created.jobId}/logs`, operator(ctx));
          throw new Error(`create job ended ${job}: ${String(logs.body).slice(-800)}`);
        }
        const box = await theBox(ctx);
        v(ctx).boxId = box.id;
        ctx.note(`box ${box.id}`);
        expect(box.owner?.id === a.userId, `owner is ${JSON.stringify(box.owner)}, want A`);
        expect(
          box.createdBy?.id === b.userId,
          `createdBy is ${JSON.stringify(box.createdBy)}, want B`,
        );
        // A is the hub's first owner, whose login is the agent's default account.
        expect(
          box.subscriptions?.['claude'] === 'claude/default',
          `subscriptions are ${JSON.stringify(box.subscriptions)}, want claude/default (A's)`,
        );

        const ident = await boxSh(ctx, 'git config user.name; git config user.email');
        expect(
          ident.stdout.includes(A_IDENTITY.email) && ident.stdout.includes(A_IDENTITY.name),
          `the box commits as "${ident.stdout.trim()}", want ${A_IDENTITY.name} <${A_IDENTITY.email}>`,
        );
        const login = await boxSh(ctx, 'cat ~/.claude/.credentials.json');
        expect(login.stdout.includes(A_MARKER), "A's login is not in the box's credential file");
      },
    },
    {
      name: 'B is refused attach with the assign hint; B assigns it to self and A’s login leaves',
      covers: ['TEAM-003'],
      fn: async (ctx) => {
        const { a, b, boxName } = v(ctx);
        const refused = await as(b, ['attach', boxName], {
          log: ctx.log,
          allowFail: true,
          timeoutMs: 120_000,
        });
        const said = `${refused.stdout}\n${refused.stderr}`;
        expect(refused.exitCode !== 0, 'B attached to A’s box');
        expect(
          said.includes('agentbox assign') && /ada/i.test(said),
          `the refusal does not name the owner and \`agentbox assign\`: ${said.trim().slice(-300)}`,
        );

        const assigned = await as(b, ['assign', boxName], { log: ctx.log, timeoutMs: 360_000 });
        expect(/is now Bob's/.test(assigned.stdout), `assign said: ${assigned.stdout.trim()}`);

        const box = await theBox(ctx);
        expect(box.owner?.id === b.userId, `owner is ${JSON.stringify(box.owner)}, want B`);
        expect(box.createdBy?.id === b.userId, 'the creator changed with the owner');
        expect(
          box.subscriptions?.['claude'] === `claude/${B_ACCOUNT}`,
          `subscriptions are ${JSON.stringify(box.subscriptions)}, want claude/${B_ACCOUNT}`,
        );

        const ident = await boxSh(ctx, 'git config user.name; git config user.email');
        expect(
          ident.stdout.includes(B_IDENTITY.email) && ident.stdout.includes(B_IDENTITY.name),
          `the box commits as "${ident.stdout.trim()}", want ${B_IDENTITY.name} <${B_IDENTITY.email}>`,
        );
        const places = await boxSh(ctx, LOGIN_PLACES, 'root');
        expect(!places.stdout.includes(A_MARKER), "A's login is still in the box (file or env)");
        expect(places.stdout.includes(B_MARKER), "B's key is nowhere in the box (file or env)");

        // The hub's attach rule both ways: the new owner may, the previous one is refused.
        const bMay = await attachStatus(ctx, { bearer: v(ctx).bDeviceToken });
        expect(bMay === 200, `attach as B -> ${String(bMay)}, want 200`);
        const aMay = await attachStatus(ctx, a);
        expect(aMay === 403, `attach as A -> ${String(aMay)}, want 403 not_box_owner`);
      },
    },
    {
      name: 'B enrolls a second computer: both are listed as B’s, and it sees and opens B’s box',
      covers: ['TEAM-007'],
      group: 'second-computer',
      fn: async (ctx) => {
        const { a, b, b2, boxName } = v(ctx);
        // The same person on another computer: B's session, B's id.
        b2.cookie = b.cookie;
        b2.userId = b.userId;
        const device = await enroll(ctx, b2, b, a);
        v(ctx).b2DeviceToken = device.token;
        v(ctx).b2DeviceId = device.id;
        expect(device.id !== v(ctx).bDeviceId, 'the second computer enrolled as the first one');

        interface DeviceRow {
          id: string;
          userId: string | null;
          revokedAt?: string | null;
          user?: { id: string; name: string };
        }
        const live = (rows: DeviceRow[]) => rows.filter((d) => !d.revokedAt);
        // B's own view, from the CLI on the second computer.
        const listed = await as(b2, ['hub', 'devices', 'list', '--json'], { log: ctx.log });
        const cli = JSON.parse(listed.stdout.slice(listed.stdout.indexOf('{'))) as {
          devices: DeviceRow[];
          current?: string;
        };
        const mine = live(cli.devices).filter((d) => d.userId === b.userId);
        expect(
          mine.length === 2 &&
            mine.some((d) => d.id === v(ctx).bDeviceId) &&
            mine.some((d) => d.id === device.id),
          `hub devices list shows B's computers as ${JSON.stringify(mine.map((d) => d.id))}, want both`,
        );
        expect(cli.current === device.id, `the list marks ${String(cli.current)} as this computer`);
        // A's view: every computer, each with its owner.
        const forA = await apiOk<{ devices: DeviceRow[] }>(ctx, '/api/v1/devices', a);
        for (const id of [v(ctx).bDeviceId, device.id]) {
          const row = forA.devices.find((d) => d.id === id);
          expect(
            row?.userId === b.userId && row.user?.name === 'Bob',
            `A sees device ${id} as ${JSON.stringify(row?.user ?? row?.userId)}, want Bob`,
          );
        }

        // The box was assigned to B from the first computer; the second sees it as B's.
        const ls = await as(b2, ['ls', '-g', '-j'], { log: ctx.log });
        const boxes = JSON.parse(ls.stdout.slice(ls.stdout.indexOf('['))) as ApiBox[];
        const box = boxes.find((x) => x.name === boxName);
        expect(box, `agentbox ls on B's second computer does not list ${boxName}`);
        expect(
          box?.owner?.id === b.userId,
          `ls on the second computer gives owner ${JSON.stringify(box?.owner)}, want B`,
        );
        const may = await attachStatus(ctx, { bearer: device.token });
        expect(may === 200, `attach from B's second computer -> ${String(may)}, want 200`);
      },
    },
    {
      name: 'only the computer a box came from auto-approves its copies; B’s other one asks',
      covers: ['TEAM-008'],
      group: 'second-computer',
      fn: async (ctx) => {
        const { b, b2, root } = v(ctx);
        // Both computers have a clone of the repo. The second reports its own, so the
        // hub may hand it the box's copies; the first is the box's origin.
        const b1Clone = join(root, 'b1-work', 'app');
        const b2Work = join(root, 'b2-work');
        await appClone(ctx, b1Clone);
        const b2Clone = join(b2Work, 'app');
        await appClone(ctx, b2Clone);
        // What the CLI reports on every create and agent command (a member may not
        // `workspace add`), sent with the second computer's own token. The computer
        // checks the key against its clone's origin before it serves anything.
        const repoKey = APP_REPO_KEY;
        await apiOk(
          ctx,
          '/api/v1/checkouts',
          { bearer: v(ctx).b2DeviceToken },
          {
            method: 'PUT',
            body: {
              machineId: v(ctx).b2DeviceId,
              label: 'bob-desktop',
              entries: [{ repoKey, folder: realpathSync(b2Clone), head: 'main' }],
            },
          },
        );

        // What a cloud create from B's first computer registers with the hub (its
        // machine as the origin, the folder it was made from); no sandbox behind it.
        // The box's own side is a script calling /rpc with the box token.
        const boxToken = randomBytes(24).toString('hex');
        const reachBoxId = `${ctx.box('-cp')}-${randomBytes(3).toString('hex')}`;
        const reg = await fetch(`${HUB}/admin/register-box`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${v(ctx).bDeviceToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            boxId: reachBoxId,
            token: boxToken,
            name: ctx.box('-cp'),
            kind: 'cloud',
            backend: 'hetzner',
            originUrl: APP_ORIGIN,
            repoKey,
            originMachineId: v(ctx).bDeviceId,
            originMachineLabel: 'bob-laptop',
            originFolder: realpathSync(b1Clone),
          }),
        });
        expect(reg.status === 204, `register-box as B's first computer -> ${String(reg.status)}`);
        v(ctx).reachBoxId = reachBoxId;
        const listed = await apiOk<{ boxes: ApiBox[] }>(ctx, '/api/v1/boxes', operator(ctx));
        const regBox = listed.boxes.find((x) => x.id === reachBoxId);
        expect(
          regBox?.owner?.id === b.userId,
          `the registered box's owner is ${JSON.stringify(regBox?.owner)}, want B`,
        );

        const approvalsOf = async (): Promise<ApiApproval[]> =>
          (
            await apiOk<{ approvals: ApiApproval[] }>(ctx, '/api/v1/approvals', operator(ctx))
          ).approvals.filter((x) => x.boxId === reachBoxId);

        // 1. The creating computer is on: it takes the copy and approves it itself.
        await draining(ctx, b, "B's first computer");
        await draining(ctx, b2, "B's second computer");
        const b1From = hubLogSize(b);
        const b2From = hubLogSize(b2);
        // Watch the hub's approvals for as long as the copy is in flight.
        let inFlight = true;
        let askedOnHub = false;
        const watch = (async () => {
          while (inFlight) {
            if ((await approvalsOf().catch(() => [])).length > 0) askedOnHub = true;
            await sleep(500);
          }
        })();
        const first = await boxCpFromHost(ctx, boxToken, 240_000).finally(() => {
          inFlight = false;
        });
        await watch;
        ctx.note(
          `first copy: exit ${String(first.exitCode)} (${(first.stderr ?? '').trim().split('\n')[0] ?? ''})`,
        );
        const b1Saw = hubLog(b, b1From);
        expect(
          b1Saw.includes(`host-reach: executing cp.fromHost for box ${reachBoxId}`),
          "B's first computer (the origin) did not take the copy",
        );
        expect(
          b1Saw.includes(`auto-approved host action for ${reachBoxId}`),
          "B's first computer asked instead of auto-approving a contained copy of its own box",
        );
        expect(!askedOnHub, 'the copy from the creating computer raised an approval on the hub');
        expect(
          !hubLog(b2, b2From).includes(`for box ${reachBoxId}`),
          "B's second computer was handed the copy while the creating computer was on",
        );
        expect(
          !/denied/i.test(first.stderr ?? ''),
          `the auto-approved copy came back denied: ${first.stderr ?? ''}`,
        );

        // 2. The creating computer is off: the same box's copy goes to B's other
        // computer, which asks, even though it is B's own and has the repo.
        await as(b, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
        killStaleHub(b.port, b.home);
        // The hub counts a machine present for relay.hostReachTimeoutMs (60s) after it
        // was last heard from; until then the copy would wait for the first computer.
        await sleep(70_000);
        const b2From2 = hubLogSize(b2);
        const second = boxCpFromHost(ctx, boxToken, 300_000);
        second.catch(() => undefined);
        const approval = await poll(
          "the second computer's approval on the hub",
          async () => (await approvalsOf())[0],
          { timeoutMs: 120_000, intervalMs: 1000 },
        );
        const b2Saw = hubLog(b2, b2From2);
        expect(
          b2Saw.includes(`host-reach: executing cp.fromHost for box ${reachBoxId}`),
          "the approval is not the second computer's: it never took the copy",
        );
        expect(
          !b2Saw.includes(`auto-approved host action for ${reachBoxId}`),
          "B's second computer auto-approved a copy of a box it did not create",
        );
        await apiOk(ctx, `/api/v1/approvals/${encodeURIComponent(approval.id)}/answer`, b, {
          body: { answer: 'n' },
        });
        const denied = await second;
        expect(
          denied.exitCode === 10 || /denied/i.test(denied.stderr ?? ''),
          `the denied copy answered exit ${String(denied.exitCode)}: ${denied.stderr ?? ''}`,
        );
        // The first computer comes back for the steps after this one, and the
        // registration goes before B's removal would try to stop it.
        await draining(ctx, b, "B's first computer");
        await apiOk(ctx, '/admin/forget-box', operator(ctx), { body: { boxId: reachBoxId } });
        v(ctx).reachBoxId = '';
      },
    },
    {
      name: 'B revokes the second computer: its token is refused at once, the first and the box stay',
      covers: ['TEAM-009'],
      group: 'second-computer',
      fn: async (ctx) => {
        const { b, b2 } = v(ctx);
        const before = await theBox(ctx);
        // A computer's device token revokes only itself: from the first computer the
        // CLI is refused and points to the Devices page, signed in.
        const fromCli = await as(b, ['hub', 'devices', 'revoke', v(ctx).b2DeviceId], {
          log: ctx.log,
          allowFail: true,
        });
        const said = `${fromCli.stdout}\n${fromCli.stderr}`;
        expect(
          fromCli.exitCode !== 0 && /Devices page/.test(said),
          `revoke with the first computer's device token: exit ${String(fromCli.exitCode)}: ${said.trim().slice(-300)}`,
        );
        // B, signed in (the Devices page's Revoke).
        await apiOk(ctx, `/api/v1/devices/${encodeURIComponent(v(ctx).b2DeviceId)}/revoke`, b, {
          body: {},
        });
        const cut = await api(ctx, '/api/v1/boxes', { bearer: v(ctx).b2DeviceToken });
        expect(cut.status === 401, `the revoked token answered ${String(cut.status)}, want 401`);
        const ls = await as(b2, ['ls', '-g', '-j'], { log: ctx.log, allowFail: true });
        expect(ls.exitCode !== 0, 'agentbox ls on the revoked computer still succeeds');
        const kept = await api(ctx, '/api/v1/boxes', { bearer: v(ctx).bDeviceToken });
        expect(kept.status === 200, `the first computer's token answered ${String(kept.status)}`);
        const may = await attachStatus(ctx, { bearer: v(ctx).bDeviceToken });
        expect(may === 200, `attach from the first computer -> ${String(may)}, want 200`);
        const after = await theBox(ctx);
        expect(
          after.owner?.id === b.userId &&
            (after.state ?? after.status) === (before.state ?? before.status),
          `the box changed: owner ${JSON.stringify(after.owner)}, state ${String(after.state ?? after.status)}`,
        );
        await as(b2, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
      },
    },
    {
      name: 'B puts a task on A’s list',
      covers: ['TEAM-004'],
      fn: async (ctx) => {
        const { a, b, repo } = v(ctx);
        const ws = await as(a, ['workspace', 'add', repo, '--json'], { log: ctx.log, cwd: repo });
        const wsId = (JSON.parse(ws.stdout.slice(ws.stdout.indexOf('{'))) as { id: string }).id;
        v(ctx).workspaceId = wsId;
        const added = await as(
          b,
          [
            'tasks',
            'add',
            'e2e: review the retry PR',
            '-w',
            wsId,
            '--for',
            A_EMAIL,
            '--no-manager',
            '--json',
          ],
          { log: ctx.log },
        );
        const task = JSON.parse(added.stdout.slice(added.stdout.indexOf('{'))) as {
          id: string;
          assigneeUserId?: string;
          authorUserId?: string;
        };
        v(ctx).taskId = task.id;
        // Read back from the hub, not from what the CLI printed.
        const listed = await apiOk<{
          tasks: { id: string; assigneeUserId?: string; authorUserId?: string }[];
        }>(ctx, `/api/v1/tasks?workspaceId=${encodeURIComponent(wsId)}`, a);
        const t = listed.tasks.find((x) => x.id === task.id);
        expect(t, `task ${task.id} is not on the hub`);
        expect(t?.assigneeUserId === a.userId, `assignee is ${String(t?.assigneeUserId)}, want A`);
        expect(t?.authorUserId === b.userId, `author is ${String(t?.authorUserId)}, want B`);
        const mine = await apiOk<{ tasks: { id: string }[] }>(
          ctx,
          '/api/v1/tasks?assigneeUserId=me',
          a,
        );
        expect(
          mine.tasks.some((x) => x.id === task.id),
          "the task is not on A's own list",
        );
      },
    },
    {
      name: 'A removes B: B’s computer is cut off, B’s box stops with no owner, B’s name stays',
      covers: ['TEAM-005'],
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

        const cut = await api(ctx, '/api/v1/boxes', { bearer: v(ctx).bDeviceToken });
        expect(cut.status === 401, `B's device token answered ${String(cut.status)}, want 401`);

        const removal = await poll(
          'the removal to finish everything but the key rotation',
          async () => {
            const r = await apiOk<{
              removal: { status: string; steps: { name: string; status: string }[] };
            }>(ctx, `/api/v1/members/${m?.id ?? ''}/removal`, a);
            return ['awaiting-rotation', 'done'].includes(r.removal.status) ? r.removal : undefined;
          },
          { timeoutMs: 5 * 60_000, intervalMs: 3000 },
        );
        ctx.note(
          `removal ${removal.status}: ${removal.steps.map((s) => `${s.name}=${s.status}`).join(', ')}`,
        );

        const box = await poll(
          'B’s box stopped and unassigned',
          async () => {
            const bx = await theBox(ctx);
            const state = bx.state ?? bx.status;
            return !bx.owner && state !== 'running' ? bx : undefined;
          },
          { timeoutMs: 5 * 60_000, intervalMs: 3000 },
        );
        ctx.note(`box after removal: state ${String(box.state ?? box.status)}, no owner`);

        const tasks = await apiOk<{
          tasks: { id: string; author?: { id: string; name: string } }[];
        }>(ctx, `/api/v1/tasks?workspaceId=${encodeURIComponent(v(ctx).workspaceId)}`, a);
        const t = tasks.tasks.find((x) => x.id === v(ctx).taskId);
        expect(
          t?.author?.name === 'Bob',
          `the task's author reads ${JSON.stringify(t?.author)}, want Bob`,
        );
        const activity = await apiOk<{
          events: { type: string; actorUserId?: string; boxId?: string }[];
        }>(ctx, `/api/v1/activity?type=box.assigned&box=${encodeURIComponent(v(ctx).boxId)}`, a);
        expect(
          activity.events.some((e) => e.actorUserId === b.userId),
          "the reassign is no longer recorded as B's",
        );
      },
    },
  ],
  edges: [
    {
      name: 'a localhost hub with no users answers as before',
      covers: ['TEAM-006'],
      fn: async () => {
        // The run's own e2e hub: a plain local hub, no users.
        const r = await hubFetch('/api/v1/boxes');
        expect(r.ok, `GET /boxes on the local hub -> ${String(r.status)}`);
        const body = (await r.json()) as { boxes?: ApiBox[] };
        const owned = (body.boxes ?? []).filter((x) => x.owner || x.createdBy || x.access);
        expect(
          owned.length === 0,
          `local-hub boxes carry owner fields: ${owned.map((x) => x.id).join(', ')}`,
        );
        const anon = await hubFetch('/api/v1/boxes', { token: null });
        expect(anon.status === 401, `no token -> ${String(anon.status)}, want 401`);
        const members = await hubFetch('/api/v1/members');
        expect(
          members.status === 404,
          `GET /members on the local hub -> ${String(members.status)}, want 404`,
        );
      },
    },
  ],
  teardown: async (ctx) => {
    const vars = v(ctx);
    if (!vars.root) return;
    if (vars.boxId && vars.apiKey) {
      await api(ctx, `/api/v1/boxes/${vars.boxId}/destroy`, operator(ctx), { body: {} }).catch(
        () => undefined,
      );
      await poll(
        'the S10 box destroyed',
        async () => {
          const r = await api(ctx, '/api/v1/boxes', operator(ctx));
          const boxes = (r.body as { boxes?: ApiBox[] }).boxes ?? [];
          return !boxes.some((b) => b.id === vars.boxId);
        },
        { timeoutMs: 5 * 60_000, intervalMs: 3000 },
      ).catch(() => undefined);
    }
    if (vars.reachBoxId) {
      await api(ctx, '/admin/forget-box', operator(ctx), {
        body: { boxId: vars.reachBoxId },
      }).catch(() => undefined);
    }
    for (const p of [vars.b2, vars.b, vars.a]) {
      if (!p) continue;
      await as(p, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
      killStaleHub(p.port, p.home);
    }
    rmSync(vars.root, { recursive: true, force: true });
  },
};
