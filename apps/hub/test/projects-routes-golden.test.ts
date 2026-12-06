// Golden responses of the /api/v1 projects, checkouts and checkpoints routes:
// status, raw body (key order included) and the backend calls each request
// made, for every success and error path, recorded from the hand-written
// routes before they moved onto the oRPC contract. The fixture is the proof the
// move changed nothing on the wire; regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/projects-routes-golden.test.ts`).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';
import { createMultiRepoProjectsBackend } from '../app/(projects)/lib/multi-repo-projects';
import { createMultiRepoStore } from '../app/(projects)/lib/multi-repo-store';
import { createRepoProjectsBackend } from '../app/(projects)/lib/repo-projects';
import { createRepoProjectStore } from '../app/(projects)/lib/repo-project-store';

vi.mock('server-only', () => ({}));

const { dispatchProjects } = await import('./_projects-dispatch');

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'projects-routes.golden.json',
);
const MACHINE = '0f1e2d3c-4b5a-4968-8776-655443322110';
const OTHER_MACHINE = '11111111-2222-4333-8444-555555555555';

interface Call {
  method: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  call: string;
  status: number;
  body: string;
  backend: unknown[];
}

// The projects the backend's getData() reports, keys in the order the real
// listing builds them (project-list.ts, dashboard-state.ts).
const P1 = {
  id: 'p1',
  name: 'web',
  repo: 'web',
  defaultBranch: 'main',
  provider: 'docker',
  createdAt: 1_700_000_000_000,
  lastProvider: 'hetzner',
  lastAgent: 'claude',
  lastUsedAt: 1_700_000_100_000,
  currentBranch: 'main',
  needsSetup: false,
  originUrl: 'git@github.com:acme/web.git',
  custodySlugs: ['github.com__acme__web', 'acme__web'],
  workspaceId: '0123456789abcdef',
};
const P2 = {
  id: 'p2',
  name: 'api',
  repo: 'api',
  defaultBranch: 'dev',
  provider: 'hetzner',
  createdAt: 1_690_000_000_000,
  originUrl: 'https://github.com/acme/api',
  projectSlug: 'acme__api',
  custodySlugs: ['acme__api'],
};

type Calls = unknown[];

/** Multi-repo cards and boxes getData() reports in the scenario's last part. */
let extraProjects: unknown[] = [];
let extraBoxes: unknown[] = [];

/** A backend whose domain methods answer from `script` and record their arguments. */
function stubBackend(calls: Calls, script: Record<string, (...args: unknown[]) => unknown>) {
  const record =
    (name: string) =>
    async (...args: unknown[]) => {
      // A create's trailing meta and scope arguments came after the fixture.
      calls.push({ [name]: name === 'create' ? args.slice(0, 1) : args });
      const fn = script[name];
      if (!fn) throw new Error(`unexpected backend call ${name}`);
      return fn(...args);
    };
  const names = [
    'addProject',
    'createProject',
    'removeProject',
    'repoProjectExists',
    'listBranches',
    'listBots',
    'prepareRestore',
    'create',
    'createPreflight',
    'listCheckouts',
    'reportCheckouts',
    'recordLocalCheckouts',
    'listCheckpoints',
    'removeCheckpoint',
    'setCheckpointDefault',
    'createMultiRepoProject',
    'setMultiRepoProjectRepos',
    'removeMultiRepoProject',
    'multiRepoProjectOfFolderId',
    'registerRepoProject',
    'removeRepoProject',
    'getProjectConfig',
    'setProjectConfig',
  ];
  const backend: Record<string, unknown> = Object.fromEntries(names.map((n) => [n, record(n)]));
  backend.getData = async () => ({
    user: { login: 'u', name: 'u' },
    projects: [P1, P2, ...extraProjects],
    workspaces: [],
    boxes: extraBoxes,
    approvals: [],
    providers: [],
    controlPlane: null,
  });
  return backend as unknown as HubBackend;
}

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  let calls: Calls = [];
  const send = async (label: string, c: Call): Promise<void> => {
    const headers = new Headers(c.headers);
    headers.set('x-agentbox-actor', 'session');
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const mine = calls;
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await dispatchProjects(req);
    // A fire-and-forget backend call (recordLocalCheckouts) lands on the next tick.
    await new Promise((r) => setTimeout(r, 0));
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      body: await res.text(),
      backend: mine,
    });
  };

  // ── no backend (the Postgres/plane path, or a hub that is still booting) ──
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
  await send('unavailable', { method: 'GET', path: '/projects' });
  await send('unavailable', { method: 'POST', path: '/projects', rawBody: 'nope' });
  await send('unavailable', { method: 'DELETE', path: '/projects/p1' });
  await send('unavailable', { method: 'GET', path: '/projects/p1/branches' });
  await send('unavailable', { method: 'GET', path: '/projects/p1/bots' });
  await send('unavailable', { method: 'POST', path: '/projects/p1/restore', rawBody: 'nope' });
  await send('unavailable', { method: 'POST', path: '/projects/p1/create-preflight', body: {} });
  await send('unavailable', { method: 'GET', path: '/projects/p1/seed' });
  await send('unavailable', { method: 'GET', path: '/checkouts?repoKey=bad' });
  await send('unavailable', { method: 'PUT', path: '/checkouts', rawBody: 'nope' });
  await send('unavailable', { method: 'GET', path: '/checkpoints' });
  await send('unavailable', { method: 'DELETE', path: '/checkpoints' });
  await send('unavailable', { method: 'PUT', path: '/checkpoints/default', body: {} });

  let removeAnswer: unknown = { ok: true };
  let branchesAnswer: unknown = { ok: true, current: 'main', branches: ['main', 'origin/dev'] };
  let botsAnswer: unknown = { ok: false, error: 'unknown project p9' };
  let restoreAnswer: unknown = { ok: false, error: 'unknown project p1' };
  let createAnswer: unknown = { ok: true, jobId: 'job-1' };
  let listCheckoutsAnswer: () => unknown = () => [];
  let reportAnswer: unknown = { ok: false, error: 'checkouts.json: not valid JSON' };
  let listCheckpointsAnswer: () => unknown = () => {
    throw new Error('unknown project /nope');
  };
  let removeCheckpointAnswer: unknown = { ok: false, error: 'checkpoint x not found' };
  let defaultAnswer: unknown = { ok: false, error: 'no checkpoint named x for hetzner' };

  const backend = (): HubBackend =>
    stubBackend(calls, {
      addProject: (p) =>
        p === '/srv/fail'
          ? { ok: false, error: 'not a directory: /srv/fail' }
          : { ok: true, id: 'p3', path: p },
      createProject: (input) => {
        const { parent, name } = input as { parent: string; name: string };
        return parent === '/srv/taken'
          ? { ok: false, error: `${parent}/${name} already exists` }
          : { ok: true, id: 'p4', path: `${parent}/${name}` };
      },
      recordLocalCheckouts: () => undefined,
      removeProject: () => removeAnswer,
      repoProjectExists: () => false,
      multiRepoProjectOfFolderId: () => null,
      listBranches: () => branchesAnswer,
      listBots: () => botsAnswer,
      prepareRestore: () => restoreAnswer,
      create: () => createAnswer,
      createPreflight: () => ({
        // Keys in the order the carry gate builds them (sandbox-core carry-gate.ts).
        prompts: [
          {
            id: 'carry:abc',
            topic: 'carry',
            kind: 'select',
            title: 'Copy these files?',
            body: 'Two files',
            choices: [{ value: 'yes', label: 'Yes' }],
            detail: { type: 'file-table', summary: '2 files', rows: [{ path: '.env' }] },
            required: true,
            fallback: { value: 'no', reason: 'nobody answered' },
          },
        ],
        unavailable: [{ topic: 'model-auth', reason: 'no host login here' }],
      }),
      listCheckouts: () => listCheckoutsAnswer(),
      reportCheckouts: () => reportAnswer,
      listCheckpoints: () => listCheckpointsAnswer(),
      removeCheckpoint: () => removeCheckpointAnswer,
      setCheckpointDefault: () => defaultAnswer,
    });
  const live = async (label: string, c: Call): Promise<void> => {
    calls = [];
    globalThis.__AGENTBOX_HUB_BACKEND = backend();
    await send(label, c);
  };

  // ── GET|POST /projects ──
  await live('list', { method: 'GET', path: '/projects' });
  await live('bad json', { method: 'POST', path: '/projects', rawBody: 'nope' });
  await live('empty', { method: 'POST', path: '/projects' });
  await live('array', { method: 'POST', path: '/projects', body: [] });
  await live('string', { method: 'POST', path: '/projects', body: 'x' });
  await live('null', { method: 'POST', path: '/projects', body: null });
  await live('wrong-typed path', { method: 'POST', path: '/projects', body: { path: 5 } });
  await live('both shapes', {
    method: 'POST',
    path: '/projects',
    body: { path: '/srv/a', name: 'x' },
  });
  await live('parent missing', { method: 'POST', path: '/projects', body: { name: 'x' } });
  await live('parent wrong type', {
    method: 'POST',
    path: '/projects',
    body: { parent: 1, name: 'x' },
  });
  await live('bad name', {
    method: 'POST',
    path: '/projects',
    body: { parent: '/srv', name: '.hidden' },
  });
  await live('name missing', { method: 'POST', path: '/projects', body: { parent: '/srv' } });
  await live('bad git', {
    method: 'POST',
    path: '/projects',
    body: { parent: '/srv', name: 'x', git: 'yes' },
  });
  await live('register refused', {
    method: 'POST',
    path: '/projects',
    body: { path: '/srv/fail' },
  });
  await live('register', {
    method: 'POST',
    path: '/projects',
    body: { path: '/srv/a', extra: 1 },
  });
  await live('create refused', {
    method: 'POST',
    path: '/projects',
    body: { parent: '/srv/taken', name: 'x' },
  });
  await live('create', {
    method: 'POST',
    path: '/projects',
    body: { parent: '/srv', name: 'new', git: true },
  });
  await live('create no git', {
    method: 'POST',
    path: '/projects',
    body: { parent: '/srv', name: 'new2' },
  });

  // ── DELETE /projects/{id} ──
  await live('unknown', { method: 'DELETE', path: '/projects/nope' });
  removeAnswer = { ok: false, error: 'project has boxes; delete them first' };
  await live('has boxes', { method: 'DELETE', path: '/projects/p1' });
  removeAnswer = { ok: true };
  await live('removed', { method: 'DELETE', path: '/projects/p2' });

  // ── GET /projects/{id}/branches ──
  await live('unknown', { method: 'GET', path: '/projects/nope/branches' });
  await live('branches', { method: 'GET', path: '/projects/p1/branches' });
  branchesAnswer = { ok: true, current: null, branches: [] };
  await live('detached', { method: 'GET', path: '/projects/p1/branches' });
  branchesAnswer = { ok: false, error: 'not a git repository' };
  await live('not a repo', { method: 'GET', path: '/projects/p1/branches' });

  // ── GET /projects/{id}/seed ──
  await live('unknown', { method: 'GET', path: '/projects/nope/seed' });
  await live('no custody', { method: 'GET', path: '/projects/p1/seed' });
  const entry = (path: string, size: number) => ({
    path,
    size,
    sha256: `sha-${String(size)}`,
    mode: 0o600,
    updatedAt: '2026-11-30T10:00:00.000Z',
  });
  globalThis.__AGENTBOX_HUB_CUSTODY = {
    list: async (prefix?: string) =>
      prefix === 'projects/acme__api/seed'
        ? [
            entry('projects/acme__api/seed/manifest.json', 120),
            entry('projects/acme__api/seed/untracked.tar.gz', 2048),
            entry('projects/acme__api/seed/env.tar.gz', 512),
          ]
        : [],
    get: async (path: string) =>
      path === 'projects/acme__api/seed/manifest.json'
        ? {
            entry: entry(path, 120),
            data: Buffer.from(
              JSON.stringify({
                originUrl: 'https://github.com/acme/api',
                baseBranch: 'dev',
                repoHeadSha: 'a'.repeat(40),
                createdAt: '2026-11-30T09:59:00.000Z',
              }),
            ),
          }
        : null,
  } as unknown as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  await live('nothing pushed', { method: 'GET', path: '/projects/p1/seed' });
  await live('seed', { method: 'GET', path: '/projects/p2/seed' });
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;

  // ── GET /projects/{id}/bots ──
  await live('unknown', { method: 'GET', path: '/projects/p9/bots' });
  botsAnswer = {
    ok: true,
    bots: [
      {
        bot: 'claw',
        latest: '20261130-1000',
        backups: [
          {
            stamp: '20261130-1000',
            agent: 'openclaw',
            state: true,
            boxName: 'claw',
            provider: 'docker',
          },
          { stamp: '20261129-1000', state: false },
        ],
      },
      { bot: 'empty', backups: [] },
    ],
  };
  await live('bots', { method: 'GET', path: '/projects/p1/bots' });

  // ── POST /projects/{id}/restore ──
  const restore = (label: string, body: unknown, rawBody?: string) =>
    live(label, {
      method: 'POST',
      path: '/projects/p1/restore',
      ...(rawBody !== undefined ? { rawBody } : { body }),
    });
  await restore('bad json', undefined, '{');
  await restore('empty', undefined, '');
  await restore('array', []);
  await restore('bot missing', { stamp: 'x' });
  await restore('bot blank', { bot: '  ' });
  await restore('stamp wrong type', { bot: 'claw', stamp: 5 });
  await restore('name wrong type', { bot: 'claw', name: false });
  await restore('provider wrong type', { bot: 'claw', provider: [] });
  await restore('into wrong type', { bot: 'claw', into: 1 });
  await restore('into relative', { bot: 'claw', into: 'rel/dir' });
  await restore('force wrong type', { bot: 'claw', force: 'yes' });
  await restore('persistent wrong type', { bot: 'claw', persistent: 1 });
  await restore('unknown project', { bot: ' claw ' });
  restoreAnswer = { ok: false, error: 'box claw is still running; stop or destroy it' };
  await restore('refused', { bot: 'claw', force: false });
  const prepared = {
    ok: true,
    projectId: 'p7',
    workspace: '/srv/web/.agentbox/bots/claw/workspace',
    bundleDir: '/srv/web/.agentbox/bots/claw/20261130-1000',
    name: 'claw',
    provider: 'docker',
    bot: 'claw',
    stamp: '20261130-1000',
    files: 12,
    agent: 'openclaw',
  };
  restoreAnswer = { ...prepared, persistent: true };
  createAnswer = { ok: false, error: 'provider docker is not configured' };
  await restore('create refused', { bot: 'claw' });
  createAnswer = { ok: true, jobId: 'job-1' };
  await restore('restored', {
    bot: 'claw',
    stamp: '20261130-1000',
    name: 'claw2',
    provider: 'docker',
    into: '/srv/claw2',
    force: true,
    persistent: true,
  });
  restoreAnswer = prepared;
  await restore('restored, persistence unset', { bot: 'claw', into: '' });

  // ── POST /projects/{id}/create-preflight ──
  const preflight = (label: string, body: unknown, rawBody?: string) =>
    live(label, {
      method: 'POST',
      path: '/projects/p1/create-preflight',
      ...(rawBody !== undefined ? { rawBody } : { body }),
    });
  await preflight('bad json', undefined, 'nope');
  await preflight('empty', undefined, '');
  await preflight('non-object', 7);
  await preflight('agent missing', { provider: 'docker' });
  await preflight('agent blank', { agent: '   ' });
  await preflight('agent wrong type', { agent: 3 });
  await preflight('provider wrong type', { agent: 'claude', provider: 1 });
  await preflight('carryAsk wrong type', { agent: 'claude', carryAsk: 'yes' });
  await preflight('preflight', { agent: ' claude ', provider: 'hetzner', carryAsk: true });
  await preflight('preflight minimal', { agent: 'none', ignored: true });
  await live('unknown project', {
    method: 'POST',
    path: '/projects/nope/create-preflight',
    body: { agent: 'claude' },
  });

  // ── GET|PUT /checkouts ──
  await live('list', { method: 'GET', path: '/checkouts' });
  await live('bad repoKey', { method: 'GET', path: '/checkouts?repoKey=https://x/y' });
  await live('bad machineId', { method: 'GET', path: '/checkouts?machineId=laptop' });
  listCheckoutsAnswer = () => [
    {
      repoKey: 'github.com/acme/web',
      machineId: MACHINE,
      folder: '/srv/web',
      label: 'laptop',
      seenAt: '2026-11-30T10:00:00.000Z',
      head: 'main',
    },
  ];
  await live('filtered', {
    method: 'GET',
    path: `/checkouts?repoKey=github.com%2Facme%2Fweb&machineId=${MACHINE}`,
  });
  await live('empty filters', { method: 'GET', path: '/checkouts?repoKey=&machineId=' });
  listCheckoutsAnswer = () => {
    throw new Error('/home/u/.agentbox/checkouts.json: not valid JSON');
  };
  await live('unreadable', { method: 'GET', path: '/checkouts' });

  const report = (
    label: string,
    body: unknown,
    headers?: Record<string, string>,
    rawBody?: string,
  ) =>
    live(label, {
      method: 'PUT',
      path: '/checkouts',
      ...(rawBody !== undefined ? { rawBody } : { body }),
      ...(headers ? { headers } : {}),
    });
  await report('bad json', undefined, undefined, 'nope');
  await report('empty', undefined, undefined, '');
  await report('non-object', [1]);
  await report('machineId missing', { label: 'laptop', entries: [] });
  await report('machineId hostname', { machineId: 'laptop', label: 'laptop', entries: [] });
  await report('label missing', { machineId: MACHINE, entries: [] });
  await report('label blank', { machineId: MACHINE, label: '  ', entries: [] });
  await report('entries not array', { machineId: MACHINE, label: 'l', entries: {} });
  await report('entry not object', { machineId: MACHINE, label: 'l', entries: ['x'] });
  await report('entry bad key', {
    machineId: MACHINE,
    label: 'l',
    entries: [{ repoKey: 'git@github.com:a/b', folder: '/a' }],
  });
  await report('entry relative folder', {
    machineId: MACHINE,
    label: 'l',
    entries: [{ repoKey: 'github.com/a/b', folder: 'a' }],
  });
  await report('entry bad head', {
    machineId: MACHINE,
    label: 'l',
    entries: [{ repoKey: 'github.com/a/b', folder: '/a', head: 1 }],
  });
  await report('removed not array', {
    machineId: MACHINE,
    label: 'l',
    entries: [],
    removed: 'x',
  });
  await report('too many', {
    machineId: MACHINE,
    label: 'l',
    entries: Array.from({ length: 501 }, () => ({ repoKey: 'github.com/a/b', folder: '/a' })),
  });
  const goodReport = {
    machineId: MACHINE,
    label: 'laptop',
    entries: [
      { repoKey: 'github.com/acme/web', folder: '/srv/web', head: 'main' },
      { repoKey: 'local:abc:/srv/x', folder: '/srv/x', head: '' },
    ],
    removed: [{ repoKey: 'github.com/acme/old', folder: '/srv/old', head: 'gone' }],
  };
  await report('another device', goodReport, { 'x-agentbox-device-id': OTHER_MACHINE });
  await report('store error', goodReport, { 'x-agentbox-device-id': MACHINE });
  reportAnswer = {
    ok: true,
    checkouts: [
      {
        repoKey: 'github.com/acme/web',
        machineId: MACHINE,
        folder: '/srv/web',
        label: 'laptop',
        seenAt: '2026-11-30T10:00:00.000Z',
        head: 'main',
      },
    ],
  };
  await report('member session', goodReport);
  const admin = { 'x-agentbox-organization': 'org_default', 'x-agentbox-role': 'admin' };
  await report('reported', goodReport, admin);
  await report('entries absent', { machineId: MACHINE, label: 'laptop' }, admin);

  // ── GET|DELETE /checkpoints, PUT /checkpoints/default ──
  await live('no scope', { method: 'GET', path: '/checkpoints' });
  await live('segment only', { method: 'GET', path: '/checkpoints?segment=0123456789abcdef-web' });
  await live('two scopes', { method: 'GET', path: '/checkpoints?project=/srv/web&repo=x' });
  await live('repo too long', { method: 'GET', path: `/checkpoints?repo=${'r'.repeat(1025)}` });
  await live('subdir without repo', {
    method: 'GET',
    path: '/checkpoints?project=/srv/web&subdir=app',
  });
  await live('bad subdir', { method: 'GET', path: '/checkpoints?repo=x&subdir=../up' });
  await live('throws', { method: 'GET', path: '/checkpoints?project=/nope' });
  const listing = {
    projects: [
      {
        segment: '0123456789abcdef-web',
        projectRoot: '/srv/web',
        label: 'web',
        items: [
          {
            name: 'base',
            provider: 'docker',
            kind: 'merged',
            sourceBoxName: 'b1',
            createdAt: '2026-11-30T10:00:00.000Z',
            isDefault: true,
          },
        ],
      },
      {
        segment: 'fedcba9876543210-api',
        label: 'api',
        repo: 'github.com/acme/api',
        subdir: 'svc',
        items: [],
      },
      { segment: 'aaaaaaaaaaaaaaaa-old', label: 'old', unmatched: true, items: [] },
    ],
  };
  listCheckpointsAnswer = () => listing;
  await live('global', { method: 'GET', path: '/checkpoints?global=1' });
  await live('global wins', { method: 'GET', path: '/checkpoints?global=1&project=x&repo=y' });
  await live('project', { method: 'GET', path: '/checkpoints?project=/srv/web' });
  await live('repo', {
    method: 'GET',
    path: '/checkpoints?repo=git%40github.com%3Aacme%2Fapi.git&subdir=svc%2F',
  });
  listCheckpointsAnswer = () => {
    throw new Error('disk on fire');
  };
  await live('conflict', { method: 'GET', path: '/checkpoints?repo=x' });

  await live('no scope', { method: 'DELETE', path: '/checkpoints?ref=base' });
  await live('bad segment', { method: 'DELETE', path: '/checkpoints?segment=web&ref=base' });
  await live('ref missing', { method: 'DELETE', path: '/checkpoints?project=/srv/web' });
  await live('bad ref', { method: 'DELETE', path: '/checkpoints?project=/srv/web&ref=..' });
  await live('bad provider', {
    method: 'DELETE',
    path: '/checkpoints?project=/srv/web&ref=base&provider=Docker',
  });
  await live('not found', { method: 'DELETE', path: '/checkpoints?project=/srv/web&ref=x' });
  removeCheckpointAnswer = { ok: false, error: 'checkpoint base is in use' };
  await live('conflict', { method: 'DELETE', path: '/checkpoints?repo=x&ref=base' });
  removeCheckpointAnswer = {
    ok: true,
    removed: ['docker', 'hetzner'],
    clearedKeys: ['box.defaultCheckpointDocker'],
    warnedKeys: [],
    clearedHubDefaults: ['hetzner'],
  };
  await live('removed', {
    method: 'DELETE',
    path: '/checkpoints?repo=x&subdir=svc&ref=base&provider=hetzner',
  });
  removeCheckpointAnswer = { ok: true, removed: [], clearedKeys: [], warnedKeys: [] };
  await live('segment', {
    method: 'DELETE',
    path: '/checkpoints?segment=0123456789abcdef-web&ref=base&provider=',
  });

  const setDefault = (label: string, body: unknown, rawBody?: string) =>
    live(label, {
      method: 'PUT',
      path: '/checkpoints/default',
      ...(rawBody !== undefined ? { rawBody } : { body }),
    });
  await setDefault('bad json', undefined, 'nope');
  await setDefault('empty', undefined, '');
  await setDefault('non-object', 'x');
  await setDefault('repo missing', { provider: 'hetzner', ref: 'base' });
  await setDefault('provider missing', { repo: 'x', ref: 'base' });
  await setDefault('docker', { repo: 'x', provider: 'docker', ref: 'base' });
  await setDefault('ref missing', { repo: 'x', provider: 'hetzner' });
  await setDefault('ref wrong type', { repo: 'x', provider: 'hetzner', ref: 5 });
  await setDefault('bad subdir', { repo: 'x', provider: 'hetzner', ref: 'base', subdir: 1 });
  await setDefault('not found', { repo: 'x', provider: 'hetzner', ref: 'x' });
  defaultAnswer = {
    ok: true,
    provider: 'hetzner',
    ref: 'base',
    repo: 'github.com/acme/api',
    subdir: 'svc',
    previous: 'old',
  };
  await setDefault('set', { repo: 'x', subdir: 'svc/', provider: 'hetzner', ref: 'base' });
  defaultAnswer = { ok: true, provider: 'hetzner', ref: null, repo: 'github.com/acme/api' };
  await setDefault('cleared', { repo: 'x', subdir: '', provider: 'hetzner', ref: null });

  // ── multi-repo projects (added after the hand-written routes) ──
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  await send('unavailable', { method: 'POST', path: '/projects/multi-repo', body: {} });
  await send('unavailable', { method: 'PUT', path: '/projects/mr-0/repos', body: {} });
  await send('unavailable', { method: 'GET', path: '/projects/mr-0/config' });
  await send('unavailable', { method: 'PUT', path: '/projects/mr-0/config', body: {} });

  let seq = 0;
  const slice = createMultiRepoProjectsBackend(
    { notify: () => {} },
    createMultiRepoStore({
      dir: mkdtempSync(join(tmpdir(), 'mr-golden-')),
      newId: () => `mr-${(++seq).toString(16).padStart(16, '0')}`,
      now: () => new Date('2026-12-02T10:00:00.000Z'),
    }),
  );
  const mr = (label: string, c: Call): Promise<void> => {
    calls = [];
    const b = backend() as unknown as Record<string, unknown>;
    const scripted = stubBackend(calls, {
      createMultiRepoProject: (...a) =>
        slice.createMultiRepoProject(...(a as Parameters<typeof slice.createMultiRepoProject>)),
      setMultiRepoProjectRepos: (...a) =>
        slice.setMultiRepoProjectRepos(...(a as Parameters<typeof slice.setMultiRepoProjectRepos>)),
      removeMultiRepoProject: (...a) =>
        slice.removeMultiRepoProject(...(a as Parameters<typeof slice.removeMultiRepoProject>)),
      getProjectConfig: (...a) =>
        slice.getProjectConfig(...(a as Parameters<typeof slice.getProjectConfig>)),
      setProjectConfig: (...a) =>
        slice.setProjectConfig(...(a as Parameters<typeof slice.setProjectConfig>)),
    }) as unknown as Record<string, unknown>;
    globalThis.__AGENTBOX_HUB_BACKEND = { ...b, ...scripted } as unknown as HubBackend;
    return send(label, c);
  };
  const MR = '/projects/multi-repo';
  const API = 'git@github.com:acme/api.git';
  const WEB = 'https://github.com/acme/web.git';
  await mr('get repo project', { method: 'GET', path: '/projects/p1' });
  await mr('get unknown', { method: 'GET', path: '/projects/nope' });
  await mr('mr bad json', { method: 'POST', path: MR, rawBody: 'nope' });
  await mr('mr empty', { method: 'POST', path: MR, body: {} });
  await mr('mr no repos', { method: 'POST', path: MR, body: { name: 'shop' } });
  await mr('mr zero repos', { method: 'POST', path: MR, body: { name: 'shop', repos: [] } });
  await mr('mr repos not a list', { method: 'POST', path: MR, body: { name: 'shop', repos: 'x' } });
  await mr('mr url missing', { method: 'POST', path: MR, body: { name: 'shop', repos: [{}] } });
  await mr('mr credential', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: 'https://x:tok@github.com/acme/api.git' }] },
  });
  await mr('mr local path', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: '/srv/api' }] },
  });
  await mr('mr same folder', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API }, { url: 'git@github.com:other/api.git' }] },
  });
  await mr('mr two primaries', {
    method: 'POST',
    path: MR,
    body: {
      name: 'shop',
      repos: [
        { url: API, primary: true },
        { url: WEB, primary: true },
      ],
    },
  });
  await mr('mr bad folder', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API, path: 'a/b' }] },
  });
  await mr('mr created', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API }, { url: WEB, path: 'site', primary: true }] },
  });
  await mr('mr bad machine', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API }], host: { machineId: 'x y', folder: '/f' } },
  });
  await mr('mr relative folder', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API }], host: { machineId: MACHINE, folder: 'f' } },
  });
  const host = { machineId: MACHINE, folder: '/home/u/shop', label: 'laptop' };
  await mr('mr linked', {
    method: 'POST',
    path: MR,
    body: { name: 'shop', repos: [{ url: API }, { url: WEB }], host },
  });
  await mr('mr linked again', {
    method: 'POST',
    path: MR,
    body: { name: 'renamed', repos: [{ url: API }], host },
  });
  await mr('mr other device', {
    method: 'POST',
    path: MR,
    headers: { 'x-agentbox-device-id': OTHER_MACHINE },
    body: { name: 'shop', repos: [{ url: API }], host },
  });
  const ID = 'mr-0000000000000001';
  extraProjects = [
    {
      id: ID,
      name: 'shop',
      kind: 'multi-repo',
      repo: 'site',
      defaultBranch: 'main',
      provider: 'docker',
      createdAt: 1,
    },
  ];
  await mr('get multi-repo', { method: 'GET', path: `/projects/${ID}` });
  await mr('repos of a repo project', {
    method: 'PUT',
    path: '/projects/p1/repos',
    body: { repos: [{ url: API }] },
  });
  await mr('repos unknown', {
    method: 'PUT',
    path: '/projects/mr-00000000000000ff/repos',
    body: { repos: [{ url: API }] },
  });
  await mr('repos missing', { method: 'PUT', path: `/projects/${ID}/repos`, body: {} });
  await mr('repos ok', {
    method: 'PUT',
    path: `/projects/${ID}/repos`,
    body: { repos: [{ url: API, primary: true }] },
  });
  const cfg = `/projects/${ID}/config`;
  await mr('config of a repo project', { method: 'GET', path: '/projects/p1/config' });
  await mr('config unknown', { method: 'GET', path: '/projects/mr-00000000000000ff/config' });
  await mr('config empty', { method: 'GET', path: cfg });
  await mr('config put repo project', {
    method: 'PUT',
    path: '/projects/p1/config',
    body: { config: 'services: {}\n' },
  });
  await mr('config put missing', { method: 'PUT', path: cfg, body: {} });
  await mr('config put not a string', { method: 'PUT', path: cfg, body: { config: 5 } });
  await mr('config put bad yaml', { method: 'PUT', path: cfg, body: { config: 'services: [\n' } });
  await mr('config put not a mapping', { method: 'PUT', path: cfg, body: { config: '- a\n' } });
  await mr('config put too big', {
    method: 'PUT',
    path: cfg,
    body: { config: `# ${'x'.repeat(64 * 1024)}\n` },
  });
  await mr('config put bad repos', { method: 'PUT', path: cfg, body: { config: 'repos: 5\n' } });
  await mr('config put ok', {
    method: 'PUT',
    path: cfg,
    body: { config: 'services:\n  web:\n    command: pnpm dev\nservice: {}\n' },
  });
  await mr('config put new repos', {
    method: 'PUT',
    path: cfg,
    body: {
      config: `repos:\n  - url: ${API}\n    path: api\n  - url: ${WEB}\n    path: web\n`,
    },
  });
  await mr('config get stored', { method: 'GET', path: cfg });
  await mr('config put clear', { method: 'PUT', path: cfg, body: { config: '' } });
  extraBoxes = [{ id: 'b1', projectId: ID }];
  await mr('delete with boxes', { method: 'DELETE', path: `/projects/${ID}` });
  extraBoxes = [];
  await mr('delete', { method: 'DELETE', path: `/projects/${ID}` });
  extraProjects = [];
  await mr('delete again', { method: 'DELETE', path: `/projects/${ID}` });

  // ── repo projects registered by URL (`hub project push`) ──
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  await send('unavailable', { method: 'POST', path: '/projects/repo', body: {} });
  const repoSlice = createRepoProjectsBackend(
    { notify: () => {} },
    createRepoProjectStore({
      file: join(mkdtempSync(join(tmpdir(), 'repo-golden-')), 'repo-projects.json'),
      now: () => new Date('2026-12-06T10:00:00.000Z'),
    }),
  );
  const rp = (label: string, c: Call): Promise<void> => {
    calls = [];
    const b = backend() as unknown as Record<string, unknown>;
    const scripted = stubBackend(calls, {
      registerRepoProject: (...a) =>
        repoSlice.registerRepoProject(...(a as Parameters<typeof repoSlice.registerRepoProject>)),
      repoProjectExists: (...a) =>
        repoSlice.repoProjectExists(...(a as Parameters<typeof repoSlice.repoProjectExists>)),
      removeRepoProject: (...a) =>
        repoSlice.removeRepoProject(...(a as Parameters<typeof repoSlice.removeRepoProject>)),
    }) as unknown as Record<string, unknown>;
    globalThis.__AGENTBOX_HUB_BACKEND = { ...b, ...scripted } as unknown as HubBackend;
    return send(label, c);
  };
  const RP = '/projects/repo';
  await rp('repo bad json', { method: 'POST', path: RP, rawBody: 'nope' });
  await rp('repo empty', { method: 'POST', path: RP, body: {} });
  await rp('repo not a string', { method: 'POST', path: RP, body: { repoUrl: 5 } });
  await rp('repo credential', {
    method: 'POST',
    path: RP,
    body: { repoUrl: 'https://x:tok@github.com/acme/api.git' },
  });
  await rp('repo local path', { method: 'POST', path: RP, body: { repoUrl: '/srv/api' } });
  await rp('repo created', { method: 'POST', path: RP, body: { repoUrl: API } });
  await rp('repo again', {
    method: 'POST',
    path: RP,
    body: { repoUrl: 'https://github.com/acme/api' },
  });
  const registered = (await repoSlice.registerRepoProject(
    { repoUrl: API },
    {
      organizationId: 'org_default',
      teamId: 'team_default',
    },
  )) as { ok: true; project: { id: string } };
  extraProjects = [
    {
      id: registered.project.id,
      name: 'acme/api',
      repo: 'acme/api',
      defaultBranch: 'main',
      provider: 'cloud',
      createdAt: 1,
    },
  ];
  extraBoxes = [{ id: 'b2', projectId: registered.project.id }];
  await rp('repo delete with boxes', {
    method: 'DELETE',
    path: `/projects/${registered.project.id}`,
  });
  extraBoxes = [];
  await rp('repo delete', { method: 'DELETE', path: `/projects/${registered.project.id}` });
  extraProjects = [];

  return out;
}

afterEach(() => {
  extraProjects = [];
  extraBoxes = [];
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
});

describe('projects, checkouts and checkpoints routes (golden)', () => {
  it('answer exactly as recorded', async () => {
    const got = await scenario();
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, `${JSON.stringify(got, null, 2)}\n`);
      return;
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got.map((r) => r.call)).toEqual(want.map((r) => r.call));
    for (let i = 0; i < want.length; i++) expect(got[i]).toEqual(want[i]);
  });
});
