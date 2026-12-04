import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { E2E_HUB_PORT, E2E_ROOT, REAL_HOME, killStaleHub } from '../lib/env.js';
import { ab, poll, run, type RunOptions as ExecOptions, type RunResult } from '../lib/exec.js';
import { hubFetch } from '../lib/hub.js';
import type { Ctx, ScenarioDef } from '../lib/runner.js';

/**
 * S10: two people on one hub. One machine plays both: person A's HOME runs the
 * hub (`hub expose`, the password profile), person B's HOME is a
 * second computer enrolled with `hub login`. Each HOME has its own relay port,
 * never the e2e hub's or 8787. Ground truth is read from `/api/v1` and from
 * inside the box.
 */

// Two ports the e2e hub (E2E_HUB_PORT) and a user's real hub (8787) never use.
const PORT_A = E2E_HUB_PORT + 14;
const PORT_B = E2E_HUB_PORT + 15;
const HUB = `http://127.0.0.1:${String(PORT_A)}`;

const A_EMAIL = 'ada@example.com';
const B_EMAIL = 'bob@example.com';
const A_IDENTITY = { name: 'Ada E2E', email: 'ada-commits@example.com' };
const B_IDENTITY = { name: 'Bob E2E', email: 'bob-commits@example.com' };
// What each person's login looks like inside a box: never a real credential.
const A_MARKER = 'E2EADAMARKER';
const B_MARKER = 'E2EBOBMARKER';
const B_ACCOUNT = 'bob_key';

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
  bDeviceToken: string;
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
  covers: ['TEAM-001', 'TEAM-002', 'TEAM-003', 'TEAM-004', 'TEAM-005', 'TEAM-006'],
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
        writeHome(a.home, a.port);
        writeHome(b.home, b.port);
        killStaleHub(PORT_A, a.home);
        killStaleHub(PORT_B, b.home);
        const vars: Partial<S10Vars> = {
          root,
          a,
          b,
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
        const login = as(b, ['hub', 'login', HUB, '--no-browser'], {
          log: ctx.log,
          timeoutMs: 180_000,
        });
        // Awaited below; a step that fails first must not leave it rejecting unhandled.
        login.catch(() => undefined);
        // `run` writes the CLI's output only once it exits, so read the waiting code from
        // the hub (an owner sees it) rather than from the screen B would read it on.
        const code = await poll(
          "B's enrollment code",
          async () => {
            const pending = await apiOk<{ pending?: { userCode: string }[] }>(
              ctx,
              '/api/v1/devices/pending',
              a,
            );
            return pending.pending?.find((x) => x.userCode)?.userCode;
          },
          { timeoutMs: 60_000, intervalMs: 1000 },
        );
        const approved = await apiOk<{ device: { id: string; userId: string | null } }>(
          ctx,
          '/api/v1/devices/approve',
          b,
          { body: { userCode: code } },
        );
        expect(approved.device.userId === b.userId, 'the device does not belong to B');
        await login;
        const device = JSON.parse(
          readFileSync(join(b.home, '.agentbox', 'control-plane', 'device.json'), 'utf8'),
        ) as { token?: string };
        expect(device.token, "B's device.json has no token");
        v(ctx).bDeviceToken = device.token ?? '';
        const devices = await apiOk<{ devices: { id: string; userId: string | null }[] }>(
          ctx,
          '/api/v1/devices',
          b,
        );
        expect(
          devices.devices.some((d) => d.id === approved.device.id && d.userId === b.userId),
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
    for (const p of [vars.b, vars.a]) {
      if (!p) continue;
      await as(p, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
      killStaleHub(p.port, p.home);
    }
    rmSync(vars.root, { recursive: true, force: true });
  },
};
