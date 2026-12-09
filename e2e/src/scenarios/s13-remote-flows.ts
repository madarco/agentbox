import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TEST_REPO_NAME,
  asPerson,
  controlBoxIds,
  deleteSnapshot,
  hcloudToken,
  hetznerLeftovers,
  hubApiOk,
  hzList,
  hzText,
  inventory,
  inventoryLine,
  isControlBox,
  serveTarball,
  stopProcesses,
  testAccount,
  writeControlPlaneEnv,
  writeScratchHome,
  type HubAuth,
  type ControlBoxIds,
  type HubCall,
  type HzResource,
  type Inventory,
  type ScratchHome,
} from '../lib/control-box.js';
import { E2E_HUB_PORT, E2E_ROOT, killStaleHub } from '../lib/env.js';
import { parseJsonOutput, poll, run, stripAnsi, type RunResult } from '../lib/exec.js';
import { readSecretsEnv } from '../lib/home.js';
import { latestTarball } from '../lib/pack.js';
import { progress, type Ctx, type ScenarioDef } from '../lib/runner.js';

/**
 * S13: the everyday box flows, with the CLIENT on this Mac and the boxes built
 * and owned by a control box the run deploys. One person (the deploying admin):
 * the point is the client/hub split, not teams (S11 has those).
 *
 * The client must be a different machine from the hub. A URL that names the
 * control box's own loopback (`http://127.0.0.1:<port>`, an SSH forward the hub
 * made) answers on the hub's machine and nowhere else; with `hub expose` the hub
 * and the client share one loopback and such a URL would pass. So the hub is a
 * real `hub deploy hetzner`, and every URL is fetched from this Mac and must
 * serve a marker the run wrote into the box, so an unrelated listener on the same
 * port can never pass the check.
 */

// Clear of the e2e hub's port, S10's (+14..16) and S11's (+20, +21).
const PORT_A = E2E_HUB_PORT + 30;
const PORT_PKG = E2E_HUB_PORT + 31;
const A_EMAIL = 'ada@example.com';

/** The web service the test repo's agentbox.yaml declares (`python3 -m http.server 8080`). */
const WEB_PORT = 8080;

const WEB_URL_BUG =
  "a hub-owned Hetzner box's web URL is the control box's own SSH forward (http://127.0.0.1:<port>), which only the control box can open; fix pending (docs/release-e2e-backlog.md, S13)";
const VNC_URL_BUG =
  "a hub-owned Hetzner box's VNC URL is the control box's own SSH forward, like its web URL; fix pending (docs/release-e2e-backlog.md, S13)";
const DOWNLOAD_BUG =
  'download.workspace from a hub-owned box runs on the control box with a cwd that does not exist there (docs/remote-hub-backlog.md)';

interface S13Vars {
  root: string;
  secretsDir: string;
  apiKey: string;
  adminToken: string;
  a: ScratchHome;
  hub: string;
  inventory: Inventory;
  pids: number[];
  deployed: boolean;
  tornDown: boolean;
  /** The test account's PAT, for `gh` and the clone; never logged. */
  ghToken: string;
  /** `<test account>/agentbox-hubtest`. */
  repo: string;
  defaultBranch: string;
  /** The client's checkout of the test repo: every client command runs from it. */
  clone: string;
  /** The control box's server and firewall, read right after the deploy. */
  controlBox: ControlBoxIds;
  /** The base snapshot the control box baked, if this run made it; deleted at the end. */
  bakedImageId: number;
  boxName: string;
  boxId: string;
  /** What the box serves at `/e2e-web-<run>.txt` on its web port. */
  webToken: string;
  checkpoint: string;
  ckBox: string;
  e2bBox: string;
}
const v = (ctx: Ctx) => ctx.vars as unknown as S13Vars;

function expect(cond: unknown, what: string): void {
  if (!cond) throw new Error(what);
}

const operator = (ctx: Ctx): HubAuth => ({
  apiKey: v(ctx).apiKey,
  adminToken: v(ctx).adminToken,
});
const apiOk = <T>(ctx: Ctx, path: string, init: HubCall = {}) =>
  hubApiOk<T>(v(ctx).hub, ctx.log, path, operator(ctx), init);

/** The client CLI, from the client's checkout. */
function client(ctx: Ctx, args: string[], timeoutMs = 300_000, allowFail = false) {
  return asPerson(v(ctx).a, args, { cwd: v(ctx).clone, log: ctx.log, timeoutMs, allowFail });
}

/** A shell command in a box as its user, from /workspace, opened by the client. */
function boxSh(
  ctx: Ctx,
  box: string,
  script: string,
  opts: { allowFail?: boolean; timeoutMs?: number } = {},
): Promise<RunResult> {
  return asPerson(v(ctx).a, ['shell', box, '--', 'bash', '-lc', `cd /workspace && ${script}`], {
    cwd: v(ctx).clone,
    log: ctx.log,
    allowFail: opts.allowFail,
    timeoutMs: opts.timeoutMs ?? 300_000,
  });
}

/** `gh` as the test account (its repo is private to it). */
function gh(ctx: Ctx, args: string[], allowFail = false) {
  return run('gh', args, {
    log: ctx.log,
    env: { GH_TOKEN: v(ctx).ghToken },
    allowFail,
    timeoutMs: 120_000,
  });
}

interface ApiBox {
  id: string;
  name?: string;
  provider?: string;
  state?: string;
  status?: string;
  branch?: string;
  hostedHere?: boolean;
}

async function hubBoxes(ctx: Ctx): Promise<ApiBox[]> {
  return (await apiOk<{ boxes: ApiBox[] }>(ctx, '/api/v1/boxes')).boxes;
}

async function hubBox(ctx: Ctx, name: string): Promise<ApiBox | undefined> {
  return (await hubBoxes(ctx)).find((b) => b.name === name && !b.id.startsWith('job:'));
}

async function waitState(ctx: Ctx, name: string, want: string[], timeoutMs = 15 * 60_000) {
  return poll(
    `${name} state in [${want.join(',')}] on the control box`,
    async () => {
      const b = await hubBox(ctx, name);
      const s = b?.state ?? b?.status;
      return b && s && want.includes(s) ? b : undefined;
    },
    { timeoutMs, intervalMs: 5000 },
  );
}

/** The last non-empty stdout line: `--print` commands may log a notice first. */
function lastLine(r: RunResult): string {
  return r.stdout.trim().split('\n').pop()?.trim() ?? '';
}

function isLoopback(url: string): boolean {
  try {
    return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** `<base>/<file>`, keeping the base's path and dropping any query or fragment. */
function fileUrl(base: string, file: string): string {
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/${file}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

/**
 * Fetch `url` from THIS machine (the client) until it answers 200 and `ok`
 * accepts the body. The failure names a loopback URL as such: that is the
 * hub's machine, not the client's.
 */
async function answersFromClient(
  ctx: Ctx,
  url: string,
  ok: (body: string) => boolean,
  what: string,
): Promise<void> {
  let last = 'no answer';
  try {
    await poll(
      `${what} to answer from the client`,
      async () => {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
          const body = await res.text();
          last = `HTTP ${String(res.status)}: ${body.trim().slice(0, 120)}`;
          return res.ok && ok(body);
        } catch (err) {
          last =
            err instanceof Error
              ? err.cause instanceof Error
                ? err.cause.message
                : err.message
              : String(err);
          return false;
        }
      },
      { timeoutMs: 120_000, intervalMs: 5000 },
    );
  } catch {
    const where = isLoopback(url)
      ? " (a loopback URL: it names the control box's own machine, not this one)"
      : '';
    throw new Error(`${what} ${url} did not answer from the client${where}: ${last}`);
  }
  writeFileSync(ctx.log, `\n${what} ${url} answered from the client\n`, { flag: 'a' });
}

function webFile(ctx: Ctx): string {
  return `e2e-web-${ctx.opts.runId}.txt`;
}

/** The marker the box serves, read from inside the box: the service itself is up. */
async function serviceUpInBox(ctx: Ctx, box: string): Promise<void> {
  await poll(
    `${box}'s web service on :${String(WEB_PORT)}, from inside the box`,
    async () => {
      const r = await boxSh(
        ctx,
        box,
        `curl -fsS --max-time 10 http://127.0.0.1:${String(WEB_PORT)}/${webFile(ctx)}`,
        { allowFail: true, timeoutMs: 120_000 },
      );
      return r.exitCode === 0 && r.stdout.trim() === v(ctx).webToken;
    },
    { timeoutMs: 5 * 60_000, intervalMs: 10_000 },
  );
}

/** `agentbox url <box> --print` on the client, then GET the marker from the client. */
async function clientWebCheck(ctx: Ctx, box: string): Promise<void> {
  const url = lastLine(await client(ctx, ['url', box, '--print']));
  expect(/^https?:\/\//.test(url), `url --print gave "${url}"`);
  ctx.note(`url --print: ${url}`);
  await answersFromClient(
    ctx,
    fileUrl(url, webFile(ctx)),
    (b) => b.trim() === v(ctx).webToken,
    'the web URL',
  );
}

/** `GET /api/v1/boxes/:id/web`, as the tray calls it at click time, then GET the marker. */
async function hubWebCheck(ctx: Ctx, box: string): Promise<void> {
  const b = await hubBox(ctx, box);
  expect(b, `${box} is not listed on the control box`);
  const web = await apiOk<{ url: string }>(ctx, `/api/v1/boxes/${b?.id ?? ''}/web`);
  ctx.note(`GET /boxes/:id/web: ${web.url}`);
  await answersFromClient(
    ctx,
    fileUrl(web.url, webFile(ctx)),
    (body) => body.trim() === v(ctx).webToken,
    "the hub's web URL",
  );
}

/** The noVNC viewer page itself, not a hub page that merely mentions VNC. */
const isNoVnc = (html: string) => /novnc/i.test(html) && /<script/i.test(html);

/** A marker in the box user's home: outside /workspace, so a restore that resets the repo keeps it. */
const HOME_MARKER = '~/e2e-ck-marker.txt';

/** E2B sandboxes still alive whose agentbox name is `name`. */
async function e2bSandboxesNamed(name: string): Promise<string[]> {
  const apiKey = readSecretsEnv().get('E2B_API_KEY');
  if (!apiKey) return [];
  const { Sandbox } = await import('e2b');
  const ids: string[] = [];
  for (const state of ['running', 'paused'] as const) {
    const pages = Sandbox.list({ apiKey, query: { state: [state] } });
    while (pages.hasNext) {
      for (const s of await pages.nextItems()) {
        if ((s.metadata?.['agentbox.name'] ?? s.metadata?.['name']) === name) ids.push(s.sandboxId);
      }
    }
  }
  return ids;
}

const noE2b = (): string | undefined =>
  readSecretsEnv().has('E2B_API_KEY')
    ? undefined
    : 'no E2B_API_KEY in ~/.agentbox/secrets.env (the public-URL half needs one)';

/**
 * The run's own resources among the new ones on Hetzner: the control box (by the
 * ids its deploy recorded), the boxes and the checkpoint (all named after this
 * scenario's box on this target, so another target's boxes in the same run are
 * not taken for ours), the bake's snapshot (by id).
 */
function ours(ctx: Ctx, r: HzResource): boolean {
  const vars = v(ctx);
  return (
    hzText(r).includes(ctx.box()) ||
    isControlBox(vars.controlBox, r) ||
    (Boolean(vars.bakedImageId) && r.id === vars.bakedImageId)
  );
}

/** Everything the run made, in dependency order. Idempotent and best-effort per part. */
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
  if (vars.deployed && vars.hub) {
    await attempt('destroy the run’s boxes', async () => {
      const mine = (await hubBoxes(ctx)).filter(
        (b) => (b.name ?? '').includes(`e2e-${ctx.opts.runId}-`) && !b.id.startsWith('job:'),
      );
      for (const b of mine) await apiOk(ctx, `/api/v1/boxes/${b.id}/destroy`, { body: {} });
      if (mine.length === 0) return;
      await poll(
        'the run’s boxes gone from the control box',
        async () => {
          const left = await hubBoxes(ctx);
          return !mine.some((b) => left.some((x) => x.id === b.id));
        },
        { timeoutMs: 8 * 60_000, intervalMs: 5000 },
      );
    });
    if (vars.checkpoint) {
      await attempt('remove the checkpoint', async () => {
        await client(ctx, ['checkpoint', 'set-default', '--clear'], 120_000);
        await client(ctx, ['checkpoint', 'rm', vars.checkpoint, '-y'], 10 * 60_000);
        vars.checkpoint = '';
      });
    }
  }
  if (vars.e2bBox) {
    await attempt('kill a leaked e2b sandbox', async () => {
      const { Sandbox } = await import('e2b');
      const apiKey = readSecretsEnv().get('E2B_API_KEY');
      for (const id of await e2bSandboxesNamed(vars.e2bBox)) await Sandbox.kill(id, { apiKey });
    });
  }
  if (vars.ghToken && vars.repo && vars.boxName) {
    await attempt('close the PR and delete the branch', async () => {
      const head = `agentbox/${vars.boxName}`;
      const prs = await gh(
        ctx,
        ['pr', 'list', '--repo', vars.repo, '--head', head, '--state', 'open', '--json', 'number'],
        true,
      );
      for (const pr of (prs.exitCode === 0 ? JSON.parse(prs.stdout || '[]') : []) as {
        number: number;
      }[]) {
        await gh(ctx, ['pr', 'close', String(pr.number), '--repo', vars.repo], true);
      }
      await gh(ctx, ['api', '-X', 'DELETE', `repos/${vars.repo}/git/refs/heads/${head}`], true);
    });
  }
  if (vars.bakedImageId) {
    await attempt('delete the baked snapshot', () => deleteSnapshot(vars.bakedImageId));
  }
  if (vars.deployed && vars.a) {
    await attempt('hub destroy', async () => {
      await asPerson(vars.a, ['hub', 'destroy', '--force', '-y'], {
        log: ctx.log,
        timeoutMs: 10 * 60_000,
      });
      vars.deployed = false;
    });
  }
  stopProcesses(vars.pids ?? []);
  vars.pids = [];
  if (vars.a) {
    await asPerson(vars.a, ['hub', 'stop'], { log: ctx.log, allowFail: true, timeoutMs: 60_000 });
    killStaleHub(vars.a.port, vars.a.home);
  }
  if (vars.secretsDir) rmSync(vars.secretsDir, { recursive: true, force: true });
  if (vars.root) rmSync(vars.root, { recursive: true, force: true });
  return problems;
}

export const s13: ScenarioDef = {
  id: 's13',
  title: 'Everyday box flows through a deployed control box',
  covers: [
    'REMOTE-001',
    'REMOTE-002',
    'REMOTE-003',
    'REMOTE-004',
    'REMOTE-005',
    'REMOTE-006',
    'REMOTE-007',
    'REMOTE-008',
    'REMOTE-009',
  ],
  boxes: 3,
  skipOn: (t) =>
    t.id === 'remote@hetzner' ? undefined : 'runs only on the opt-in remote@hetzner target',
  steps: [
    {
      name: 'deploy a control box from the run’s tarball; the client on this Mac targets it',
      fn: async (ctx) => {
        const root = join(E2E_ROOT, 's13', ctx.opts.runId);
        rmSync(root, { recursive: true, force: true });
        const a: ScratchHome = { home: join(root, 'A'), port: PORT_A };
        const secretsDir = join(ctx.opts.runDir, 'secrets-s13');
        mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
        const vars: Partial<S13Vars> = {
          root,
          secretsDir,
          a,
          pids: [],
          deployed: false,
          tornDown: false,
          boxName: ctx.box(),
          ckBox: ctx.box('b'),
          checkpoint: '',
          webToken: `web-${ctx.opts.runId}-${randomBytes(4).toString('hex')}`,
          apiKey: randomBytes(32).toString('hex'),
          adminToken: randomBytes(32).toString('hex'),
        };
        Object.assign(ctx.vars, vars);
        writeScratchHome(a.home, a.port);
        killStaleHub(a.port, a.home);

        v(ctx).inventory = await inventory();
        ctx.note(`Hetzner before: ${inventoryLine(v(ctx).inventory)}`);

        const { token, owner } = await testAccount();
        v(ctx).ghToken = token;
        v(ctx).repo = `${owner}/${TEST_REPO_NAME}`;
        v(ctx).defaultBranch = (
          await gh(ctx, ['api', `repos/${v(ctx).repo}`, '-q', '.default_branch'])
        ).stdout.trim();
        expect(v(ctx).defaultBranch, `${v(ctx).repo} reports no default branch`);

        // The client's checkout: a real clone, so its HEAD exists on the remote the
        // control box clones. The token rides a one-shot credential helper read from
        // the env, so it is neither logged nor written into the clone's config.
        const clone = join(root, 'agentbox-hubtest');
        v(ctx).clone = clone;
        await run(
          'git',
          [
            '-c',
            'credential.helper=',
            '-c',
            'credential.helper=!f() { echo username=x-access-token; echo "password=$E2E_GH_TOKEN"; }; f',
            'clone',
            '-q',
            `https://github.com/${v(ctx).repo}.git`,
            clone,
          ],
          { log: ctx.log, env: { E2E_GH_TOKEN: token }, timeoutMs: 180_000 },
        );
        expect(
          existsSync(join(clone, 'agentbox.yaml')) &&
            readFileSync(join(clone, 'agentbox.yaml'), 'utf8').includes(String(WEB_PORT)),
          `${v(ctx).repo} has no agentbox.yaml serving :${String(WEB_PORT)} (re-create it with scripts/hub-test-vm.sh testrepo)`,
        );

        // Generated passwords live in 0600 files, deleted at teardown.
        const pwFile = join(secretsDir, 'ada.password');
        writeFileSync(pwFile, `ada-${randomBytes(12).toString('hex')}`, { mode: 0o600 });
        // The client's provider keys: the deploy carries them to the control box.
        const secrets = readSecretsEnv();
        const e2b = secrets.get('E2B_API_KEY');
        writeFileSync(
          join(a.home, '.agentbox', 'secrets.env'),
          `HCLOUD_TOKEN=${hcloudToken()}\n${e2b ? `E2B_API_KEY=${e2b}\n` : ''}`,
          { mode: 0o600 },
        );
        writeControlPlaneEnv(a.home, {
          ghToken: token,
          adminToken: v(ctx).adminToken,
          apiKey: v(ctx).apiKey,
          authSecret: randomBytes(32).toString('base64'),
          adminEmail: A_EMAIL,
          adminPassword: readFileSync(pwFile, 'utf8'),
        });

        const tarball = latestTarball();
        const pkgUrl = await serveTarball({
          root,
          port: PORT_PKG,
          tarball,
          log: ctx.log,
          onPids: (pids) => {
            v(ctx).pids = pids;
          },
        });
        v(ctx).deployed = true;
        await asPerson(a, ['hub', 'deploy', 'hetzner', '--package', pkgUrl], {
          log: ctx.log,
          timeoutMs: 35 * 60_000,
        });
        stopProcesses(v(ctx).pids);
        v(ctx).pids = [];
        v(ctx).controlBox = controlBoxIds(a.home);
        expect(v(ctx).controlBox.serverId, 'the deploy recorded no control box server id');

        const target = JSON.parse(
          (await asPerson(a, ['hub', 'target', '--json'], { timeoutMs: 60_000 })).stdout,
        ) as { url: string; mode: string; onThisMachine?: boolean };
        expect(target.mode === 'remote', `the client targets a ${target.mode} hub, want remote`);
        expect(target.onThisMachine === false, 'the client thinks the control box is this machine');
        v(ctx).hub = target.url.replace(/\/+$/, '');
        const health = (await (await fetch(`${v(ctx).hub}/healthz`)).json()) as {
          version?: string;
        };
        const version = lastLine(await asPerson(a, ['--version']));
        expect(
          health.version === version,
          `the control box runs ${String(health.version)}, the run's tarball is ${version}`,
        );
        ctx.note(`control box ${v(ctx).hub} runs ${version}`);
      },
    },
    {
      name: 'the client’s `prepare --provider hetzner` bakes on the control box',
      fn: async (ctx) => {
        await client(ctx, ['prepare', '--provider', 'hetzner'], 45 * 60_000);
        const status = await client(ctx, ['prepare', '--status', '--provider', 'hetzner'], 120_000);
        const desc = /agentbox-base-[a-z0-9]+/.exec(status.stdout)?.[0];
        expect(desc, `prepare --status names no base: ${status.stdout.trim().slice(-300)}`);
        const img = (await hzList('images')).find((i) => i.description === desc);
        expect(img, `the base ${String(desc)} is not a snapshot on Hetzner`);
        // Only a snapshot this run made is ours to delete.
        if (img && !v(ctx).inventory.images.includes(img.id)) v(ctx).bakedImageId = img.id;
        ctx.note(`base ${String(desc)} (snapshot ${String(img?.id)})`);
      },
    },
    {
      name: 'create from the client is built by the control box; the client lists it and holds an adopted copy it does not host',
      covers: ['REMOTE-001'],
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        await client(
          ctx,
          ['create', '--provider', 'hetzner', '-y', '-n', boxName, '--carry', 'skip'],
          30 * 60_000,
        );
        const box = await hubBox(ctx, boxName);
        expect(box, `${boxName} is not listed on the control box`);
        v(ctx).boxId = box?.id ?? '';
        expect(box?.provider === 'hetzner', `the box runs on ${String(box?.provider)}`);
        const servers = await hzList('servers');
        expect(
          servers.some((s) => s.labels?.['agentbox.box'] === boxName),
          `no Hetzner server is labelled agentbox.box=${boxName}`,
        );

        // `ls` on the client lists it under the control box, not this Mac.
        const listed = parseJsonOutput<{ name?: string; hub?: { name?: string; url?: string } }[]>(
          (await client(ctx, ['ls', '-g', '--json'], 120_000)).stdout,
        );
        const rows = listed.filter((b) => b.name === boxName);
        expect(rows.length > 0, `ls -g --json on the client does not list ${boxName}`);
        const hubOf = (b: (typeof rows)[number]) => (b.hub?.url ?? '').replace(/\/+$/, '');
        expect(
          rows.some((b) => hubOf(b) === v(ctx).hub && b.hub?.name !== 'local'),
          `ls --json tags ${boxName} with ${JSON.stringify(rows.map((b) => b.hub))}, want the control box ${v(ctx).hub}`,
        );

        // A box op from the client adopts it and reaches it.
        const head = await boxSh(ctx, boxName, 'git rev-parse --abbrev-ref HEAD');
        expect(
          lastLine(head) === `agentbox/${boxName}`,
          `the box is on "${lastLine(head)}", want agentbox/${boxName}`,
        );

        // The client's own hub lists the adopted copy as one it does not host.
        await asPerson(v(ctx).a, ['hub', 'start', '--local', '--no-open'], {
          log: ctx.log,
          timeoutMs: 120_000,
        });
        const local = JSON.parse(
          (
            await asPerson(v(ctx).a, ['hub', 'target', '--json', '--local'], {
              timeoutMs: 60_000,
            })
          ).stdout,
        ) as { url: string; token: string };
        const localBoxes = await hubApiOk<{ boxes: ApiBox[] }>(
          local.url.replace(/\/+$/, ''),
          ctx.log,
          '/api/v1/boxes',
          { bearer: local.token },
        );
        const copy = localBoxes.boxes.find((b) => b.name === boxName && !b.id.startsWith('job:'));
        expect(copy, "the client's own hub holds no adopted copy of the box");
        expect(
          copy?.hostedHere === false,
          `the client's hub reads hostedHere ${String(copy?.hostedHere)} for the control box's box, want false`,
        );
      },
    },
    {
      name: 'the box’s web service is up and serves the run’s marker (checked inside the box)',
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        await client(
          ctx,
          ['wait', boxName, '--units', 'web', '--timeout', String(10 * 60_000), '-j'],
          11 * 60_000,
        );
        await boxSh(ctx, boxName, `printf '%s' '${v(ctx).webToken}' > ${webFile(ctx)}`);
        await serviceUpInBox(ctx, boxName);
      },
    },
    {
      name: '`url --print` gives the client a web URL that answers from the client',
      covers: ['REMOTE-002'],
      expectedFail: WEB_URL_BUG,
      fn: (ctx) => clientWebCheck(ctx, v(ctx).boxName),
    },
    {
      name: 'the hub’s GET /boxes/:id/web (what the tray and web UI open) answers from the client',
      covers: ['REMOTE-002'],
      expectedFail: WEB_URL_BUG,
      fn: (ctx) => hubWebCheck(ctx, v(ctx).boxName),
    },
    {
      name: '`screen --print` gives the client a VNC URL that answers from the client',
      covers: ['REMOTE-003'],
      expectedFail: VNC_URL_BUG,
      fn: async (ctx) => {
        const url = lastLine(await client(ctx, ['screen', v(ctx).boxName, '--print']));
        expect(/^https?:\/\//.test(url), `screen --print gave "${url}"`);
        ctx.note(`screen --print: ${url.replace(/password=[^&]+/, 'password=…')}`);
        await answersFromClient(ctx, url, isNoVnc, 'the VNC URL');
      },
    },
    {
      name: 'the hub’s GET /boxes/:id/vnc answers from the client',
      covers: ['REMOTE-003'],
      expectedFail: VNC_URL_BUG,
      fn: async (ctx) => {
        const vnc = await apiOk<{ url: string }>(ctx, `/api/v1/boxes/${v(ctx).boxId}/vnc`, {
          quiet: true,
        });
        await answersFromClient(ctx, vnc.url, isNoVnc, "the hub's VNC URL");
      },
    },
    {
      name: 'a commit pushed from the box (`agentbox-ctl git push`, through the control box’s relay) lands on GitHub',
      covers: ['REMOTE-004'],
      group: 'git',
      fn: async (ctx) => {
        const { boxName, repo } = v(ctx);
        const file = `e2e-push-${ctx.opts.runId}.txt`;
        const subject = `e2e ${ctx.opts.runId}: pushed from a hub-owned box`;
        await boxSh(
          ctx,
          boxName,
          [
            `printf 'pushed\\n' > ${file}`,
            `git add ${file}`,
            `git -c user.name='AgentBox E2E' -c user.email=e2e@example.com -c commit.gpgsign=false commit -qm '${subject}'`,
          ].join(' && '),
        );
        const pushed = await boxSh(ctx, boxName, 'agentbox-ctl git push', {
          allowFail: true,
          timeoutMs: 300_000,
        });
        const said = `${pushed.stdout}\n${pushed.stderr}`;
        expect(
          pushed.exitCode === 0,
          `agentbox-ctl git push exited ${String(pushed.exitCode)}${
            /did not send all necessary objects|shallow/i.test(said)
              ? ' (the shallow-clone push limitation, docs/remote-hub-backlog.md)'
              : ''
          }: ${said.trim().slice(-400)}`,
        );
        const head = await gh(ctx, [
          'api',
          `repos/${repo}/branches/${encodeURIComponent(`agentbox/${boxName}`)}`,
          '-q',
          '.commit.commit.message',
        ]);
        expect(
          head.stdout.split('\n')[0]?.trim() === subject,
          `GitHub's agentbox/${boxName} head is "${head.stdout.trim()}", want "${subject}"`,
        );
      },
    },
    {
      name: '`agentbox git pr create` from the client opens the PR on the test repo',
      covers: ['REMOTE-004'],
      group: 'git',
      fn: async (ctx) => {
        const { boxName, repo, defaultBranch } = v(ctx);
        const title = `e2e ${ctx.opts.runId}: S13 PR from a hub-owned box`;
        await client(ctx, [
          'git',
          'pr',
          'create',
          boxName,
          '--base',
          defaultBranch,
          '--title',
          title,
          '--body',
          'Automated AgentBox e2e run (S13). Closed by the run.',
        ]);
        const prs = JSON.parse(
          (
            await gh(ctx, [
              'pr',
              'list',
              '--repo',
              repo,
              '--head',
              `agentbox/${boxName}`,
              '--state',
              'open',
              '--json',
              'number,title,url',
            ])
          ).stdout || '[]',
        ) as { number: number; title: string; url: string }[];
        const pr = prs.find((p) => p.title === title);
        expect(pr, `no open PR for agentbox/${boxName} titled "${title}"`);
        ctx.note(`PR ${String(pr?.url)}`);
        await gh(ctx, ['pr', 'close', String(pr?.number), '--repo', repo]);
      },
    },
    {
      name: '`agentbox git pull` from the client brings a commit made on GitHub into the box',
      covers: ['REMOTE-004'],
      group: 'git',
      fn: async (ctx) => {
        const { boxName, repo } = v(ctx);
        const file = `e2e-pull-${ctx.opts.runId}.txt`;
        const token = `pulled-${ctx.opts.runId}`;
        await gh(ctx, [
          'api',
          '-X',
          'PUT',
          `repos/${repo}/contents/${file}`,
          '-f',
          `message=e2e ${ctx.opts.runId}: made on GitHub`,
          '-f',
          `content=${Buffer.from(`${token}\n`).toString('base64')}`,
          '-f',
          `branch=agentbox/${boxName}`,
        ]);
        await client(ctx, ['git', 'pull', boxName]);
        const r = await boxSh(ctx, boxName, `cat ${file}`, { allowFail: true });
        expect(
          r.stdout.trim() === token,
          `the box's ${file} reads "${r.stdout.trim()}" after pull`,
        );
      },
    },
    {
      name: 'pause and unpause from the client keep the workspace',
      covers: ['REMOTE-005'],
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        await client(ctx, ['pause', boxName], 20 * 60_000);
        const paused = await waitState(ctx, boxName, ['paused', 'stopped', 'archived']);
        ctx.note(`paused state: ${String(paused.state ?? paused.status)}`);
        await client(ctx, ['unpause', boxName], 20 * 60_000);
        await waitState(ctx, boxName, ['running']);
        const r = await boxSh(ctx, boxName, `cat ${webFile(ctx)}`, { allowFail: true });
        expect(r.stdout.trim() === v(ctx).webToken, 'the workspace lost its marker over pause');
      },
    },
    {
      name: 'stop and start from the client keep the workspace, and the web service comes back',
      covers: ['REMOTE-005'],
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        await client(ctx, ['stop', boxName], 20 * 60_000);
        const stopped = await waitState(ctx, boxName, ['stopped', 'paused']);
        ctx.note(`stopped state: ${String(stopped.state ?? stopped.status)}`);
        await client(ctx, ['start', boxName], 20 * 60_000);
        await waitState(ctx, boxName, ['running']);
        await serviceUpInBox(ctx, boxName);
      },
    },
    {
      name: 'after the restarts the client’s web URL answers again (the forward came back)',
      covers: ['REMOTE-005'],
      expectedFail: WEB_URL_BUG,
      fn: async (ctx) => {
        await clientWebCheck(ctx, v(ctx).boxName);
        await hubWebCheck(ctx, v(ctx).boxName);
      },
    },
    {
      name: '`checkpoint create --set-default` from the client; `checkpoint ls` on the client lists it',
      covers: ['REMOTE-006'],
      group: 'checkpoint',
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        const name = `${boxName}-ck`;
        await boxSh(ctx, boxName, `printf '%s' '${v(ctx).webToken}' > ${HOME_MARKER}`);
        v(ctx).checkpoint = name;
        await client(
          ctx,
          ['checkpoint', 'create', boxName, '--name', name, '--set-default', '-y'],
          45 * 60_000,
        );
        const ls = await client(ctx, ['checkpoint', 'ls'], 120_000);
        expect(
          ls.stdout.includes(name),
          `checkpoint ls on the client lacks ${name}:\n${ls.stdout}`,
        );
      },
    },
    {
      name: 'a plain create from the client starts from the default checkpoint; then the default is cleared and the checkpoint removed',
      covers: ['REMOTE-006'],
      group: 'checkpoint',
      fn: async (ctx) => {
        const { ckBox, checkpoint } = v(ctx);
        await client(
          ctx,
          ['create', '--provider', 'hetzner', '-y', '-n', ckBox, '--carry', 'skip'],
          30 * 60_000,
        );
        const r = await boxSh(ctx, ckBox, `cat ${HOME_MARKER}`, { allowFail: true });
        expect(
          r.stdout.trim() === v(ctx).webToken,
          `the box made with the default checkpoint has no marker ("${r.stdout.trim()}")`,
        );
        await client(ctx, ['destroy', ckBox, '-y'], 20 * 60_000);
        expect(!(await hubBox(ctx, ckBox)), `${ckBox} is still listed after destroy`);
        await client(ctx, ['checkpoint', 'set-default', '--clear'], 120_000);
        await client(ctx, ['checkpoint', 'rm', checkpoint, '-y'], 10 * 60_000);
        const ls = await client(ctx, ['checkpoint', 'ls'], 120_000);
        expect(!ls.stdout.includes(checkpoint), `${checkpoint} is still listed after rm`);
        v(ctx).checkpoint = '';
      },
    },
    {
      name: '`agentbox download` on the client brings a box-made file into the client’s checkout',
      covers: ['REMOTE-007'],
      group: 'download',
      fn: async (ctx) => {
        const file = `e2e-dl-${ctx.opts.runId}.txt`;
        await boxSh(ctx, v(ctx).boxName, `printf 'made in box' > ${file}`);
        await client(ctx, ['download', v(ctx).boxName, '-y'], 10 * 60_000);
        const f = join(v(ctx).clone, file);
        expect(
          existsSync(f) && readFileSync(f, 'utf8') === 'made in box',
          `${f} is missing or wrong after download`,
        );
      },
    },
    {
      name: 'in-box `agentbox-ctl download workspace`, approved on the control box, lands in the client’s checkout',
      covers: ['REMOTE-007'],
      group: 'download-from-box',
      expectedFail: DOWNLOAD_BUG,
      fn: async (ctx) => {
        const { boxName, boxId } = v(ctx);
        const file = `e2e-ctl-dl-${ctx.opts.runId}.txt`;
        await boxSh(ctx, boxName, `printf 'asked from the box' > ${file}`);
        const asked = boxSh(ctx, boxName, 'agentbox-ctl download workspace', {
          allowFail: true,
          timeoutMs: 5 * 60_000,
        });
        const approval = await poll(
          'the download approval on the control box',
          async () => {
            const r = await apiOk<{
              approvals?: { id: string; boxId?: string; boxName?: string }[];
            }>(ctx, '/api/v1/approvals');
            return (r.approvals ?? []).find((x) => x.boxId === boxId || x.boxName === boxName);
          },
          { timeoutMs: 3 * 60_000, intervalMs: 3000 },
        );
        await apiOk(ctx, `/api/v1/approvals/${encodeURIComponent(approval.id)}/answer`, {
          body: { answer: 'y' },
        });
        const done = await asked;
        expect(
          done.exitCode === 0,
          `agentbox-ctl download exited ${String(done.exitCode)}: ${`${done.stdout}\n${done.stderr}`.trim().slice(-400)}`,
        );
        const f = join(v(ctx).clone, file);
        expect(
          existsSync(f),
          `the approved download did not land ${file} in the client's checkout`,
        );
      },
    },
    {
      name: 'the client’s `prepare --provider e2b` bakes on the control box',
      covers: ['REMOTE-008'],
      group: 'e2b',
      skipOn: noE2b,
      fn: async (ctx) => {
        await client(ctx, ['prepare', '--provider', 'e2b'], 45 * 60_000);
        const status = await client(ctx, ['prepare', '--status', '--provider', 'e2b'], 120_000);
        ctx.note(stripAnsi(status.stdout).trim().split('\n').slice(-2).join(' / '));
      },
    },
    {
      name: 'an e2b box created from the client serves its public web URL to the client, then is destroyed',
      covers: ['REMOTE-008'],
      group: 'e2b',
      skipOn: noE2b,
      fn: async (ctx) => {
        const name = ctx.box('e');
        v(ctx).e2bBox = name;
        await client(
          ctx,
          ['create', '--provider', 'e2b', '-y', '-n', name, '--carry', 'skip'],
          30 * 60_000,
        );
        expect(await hubBox(ctx, name), `${name} is not listed on the control box`);
        await client(
          ctx,
          ['wait', name, '--units', 'web', '--timeout', String(10 * 60_000), '-j'],
          11 * 60_000,
        );
        await boxSh(ctx, name, `printf '%s' '${v(ctx).webToken}' > ${webFile(ctx)}`);
        await serviceUpInBox(ctx, name);
        await clientWebCheck(ctx, name);
        await hubWebCheck(ctx, name);
        await client(ctx, ['destroy', name, '-y'], 20 * 60_000);
        expect(!(await hubBox(ctx, name)), `${name} is still listed after destroy`);
        const left = await poll(
          'E2B to drop the sandbox',
          async () => ((await e2bSandboxesNamed(name)).length === 0 ? true : undefined),
          { timeoutMs: 120_000, intervalMs: 10_000 },
        ).catch(() => false);
        expect(left, `E2B still lists a sandbox named ${name}`);
        v(ctx).e2bBox = '';
      },
    },
    {
      name: '`destroy` from the client removes the box from the control box and from Hetzner',
      covers: ['REMOTE-009'],
      fn: async (ctx) => {
        const { boxName } = v(ctx);
        await client(ctx, ['destroy', boxName, '-y'], 20 * 60_000);
        expect(!(await hubBox(ctx, boxName)), `${boxName} is still listed after destroy`);
        await poll(
          'the box’s server gone from Hetzner',
          async () =>
            !(await hzList('servers')).some((s) => s.labels?.['agentbox.box'] === boxName),
          { timeoutMs: 5 * 60_000, intervalMs: 10_000 },
        );
      },
    },
    {
      name: 'the teardown leaves nothing the run made on Hetzner',
      covers: ['REMOTE-009'],
      fn: async (ctx) => {
        const problems = await tearDown(ctx);
        v(ctx).tornDown = true;
        const left = await hetznerLeftovers(v(ctx).inventory, (r) => ours(ctx, r));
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
    const left = await hetznerLeftovers(vars.inventory, (r) => ours(ctx, r));
    const line = left.ours.length
      ? `s13 teardown: LEFT on Hetzner: ${left.ours.join('; ')}`
      : 's13 teardown: nothing the run made is left on Hetzner';
    writeFileSync(ctx.log, `\n${line}\n`, { flag: 'a' });
    progress(line);
  },
};
