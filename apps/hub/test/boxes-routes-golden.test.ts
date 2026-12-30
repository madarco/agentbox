// Golden responses of the boxes domain's /api/v1 routes (boxes, jobs): status,
// body text, cache header, and what each call asked of the backend, for every
// success and error path. Recorded from the hand-written routes before they
// moved onto the oRPC contract; the fixture is the proof the move changed
// nothing on the wire. Regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/boxes-routes-golden.test.ts`).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SkillsStore } from '../app/(skills)/lib/skills';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchBoxes } from './_boxes-dispatch';
import { memStore } from './_skills-mem-store';

vi.mock('server-only', () => ({}));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'boxes-routes.golden.json',
);

interface Call {
  method?: string;
  path: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}
interface Recorded {
  call: string;
  status: number;
  /** The body as text, so key order is part of the record. */
  body: string;
  cacheControl?: string;
  backend?: unknown[];
}

const BOXES = [
  {
    id: 'b1',
    projectId: 'p1',
    repo: 'app',
    branch: 'agentbox/b1',
    task: 'Fix it',
    displayName: null,
    agent: 'claude',
    status: 'running',
    createdAt: 1700000000000,
    lastActivity: 1700000000000,
    host: 'local · docker',
    provider: 'docker',
    readyAt: 1700000001000,
    commits: null,
    filesTouched: null,
    error: null,
    webUrl: 'http://127.0.0.1:3000/',
    vncUrl: 'http://127.0.0.1:6080/vnc.html?password=s3cret',
    state: 'running',
    name: 'alpha',
    projectRoot: '/src/app',
    projectIndex: 1,
    vncEnabled: true,
    persistent: false,
    gitWorktrees: [{ kind: 'root', branch: 'agentbox/b1' }],
    hasGit: true,
    supportsBackup: undefined,
    agentStatus: { claude: { state: 'working', sessionTitle: 'Fix it', sessionId: 's-1' } },
    claudeSessionTitle: 'Fix it',
    claudeActivity: 'working',
    shellCount: 2,
    originUrl: 'https://user:tok@github.com/o/app.git',
    lastAgent: 'claude',
    agents: ['claude'],
    subscriptions: { claude: { account: 'work', kind: 'login' } },
    tasks: { total: 2, done: 1 },
    managerId: '0123456789abcdef',
    pr: { repo: 'o/app', number: 3, state: 'open', url: 'https://github.com/o/app/pull/3' },
    aFieldOfTheFuture: { kept: [1, null] },
  },
  {
    // A cloud row, in another key order than the docker one.
    name: 'alpha-two',
    id: 'b2',
    projectId: 'p1',
    provider: 'hetzner',
    status: 'paused',
    state: 'paused',
    previewUrls: { 8080: 'https://8080-tok.proxy.example/' },
    sandboxId: 'sb-2',
    size: 'cx23',
    location: 'nbg1',
    vncUrl: null,
    webUrl: null,
    topology: 'control-plane',
    projectIndex: 2,
    projectRoot: '/src/app',
  },
  { id: 'job:j9', projectId: 'p1', status: 'creating', task: 'new box', error: null },
];

interface World {
  /** Overrides for one call: method name -> the value it answers. */
  answers: Record<string, unknown>;
  log: unknown[];
}

/** The call without the caller's scope, which the fixture predates. */
function withoutScope(args: unknown[]): unknown[] {
  const isScope = (a: unknown) => typeof a === 'object' && a !== null && 'organizationId' in a;
  const out = args
    .filter((a) => !isScope(a))
    .map((a) => {
      if (typeof a !== 'object' || a === null || !('tenant' in a)) return a;
      const { tenant: _tenant, ...rest } = a;
      return Object.keys(rest).length > 0 ? rest : undefined;
    });
  // The meta a create passes only to reach its scope.
  if (args.length > out.length && out.length > 1 && out.at(-1) === undefined) out.pop();
  return out;
}

function makeBackend(w: World): HubBackend {
  const defaults: Record<string, unknown> = {
    getData: {
      user: { login: 'u', name: 'u' },
      projects: [],
      workspaces: [],
      boxes: BOXES,
      approvals: [],
      providers: [],
      controlPlane: null,
    },
    start: { ok: true },
    pause: { ok: true },
    resume: { ok: true },
    stop: { ok: true },
    screen: { ok: true },
    destroy: { ok: true },
    rename: { ok: true },
    create: { ok: true, jobId: 'job-1' },
    getJob: {
      id: 'j1',
      status: 'running',
      logPath: '/tmp/none.log',
      boxId: 'b1',
      login: { required: true, phase: 'awaiting-code', url: 'https://x.example/auth' },
      warnings: ['no checkpoint'],
      provider: 'docker',
      name: 'alpha',
      agent: 'claude-code',
      createdAt: '2026-01-01T00:00:00.000Z',
      startedAt: '2026-01-01T00:00:01.000Z',
      steps: [{ step: 'provision', ms: 12, ok: true }],
    },
    listJobs: [
      {
        id: 'j1',
        status: 'failed',
        boxId: undefined,
        error: 'boom',
        provider: 'docker',
        name: 'alpha',
        agent: 'none',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        finishedAt: '2026-01-01T00:00:02.000Z',
        steps: [{ step: 'provision', ms: 12, ok: false }],
        errorCategory: 'unknown',
      },
      { id: 'j2', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z', warnings: ['w'] },
    ],
    submitLoginCode: { ok: true },
    gitCheckout: { ok: true, stdout: 'out', stderr: 'err' },
    gitNewBranch: { ok: true, stdout: 'out' },
    gitPull: { ok: true },
    gitPush: { ok: true, stderr: 'pushed' },
    gitPushHost: { ok: true, stdout: '', stderr: '' },
    getGit: { ok: true, branch: 'agentbox/b1', dirty: true, ahead: 1, behind: 0 },
    listBranches: { ok: true, current: 'main', branches: ['main', 'origin/main'] },
    getServices: {
      source: 'live',
      services: [
        {
          name: 'web',
          state: 'running',
          pid: 12,
          restarts: 0,
          lastExitCode: null,
          blockedOn: [],
          command: 'pnpm dev',
          probed: true,
        },
      ],
      tasks: [{ name: 'install', state: 'done' }],
      ports: [{ port: 3000, service: null }],
    },
    restartService: { ok: true },
    createCheckpoint: {
      ok: true,
      name: 'cp1',
      kind: 'layered',
      ref: 'cp1',
      provider: 'docker',
      dir: '/x/cp1',
      setDefaultKey: undefined,
    },
    getAgentState: {
      agents: { claude: { state: 'idle', updatedAt: 'x' } },
      claude: { state: 'idle', updatedAt: 'x' },
    },
    addBoxAgent: { kind: 'ok', boxId: 'b1', agents: ['claude', 'openclaw'] },
    switchBoxAccount: {
      kind: 'ok',
      boxId: 'b1',
      agent: 'claude',
      from: 'work',
      to: 'home',
      how: 'login',
      restarted: false,
    },
    boxLogSnapshot: { ok: true, stdout: 'line 1\nline 2\n', stderr: '' },
    boxLogAttach: { ok: true, argv: ['printf', 'a\\nb\\n'] },
    openIn: { ok: true },
    uploadBox: { ok: true, mode: 'files', copied: 3, conflicts: ['a.txt'] },
    backupBox: {
      ok: true,
      bot: 'alpha',
      stamp: '2026',
      dir: '/x/bots/alpha/2026',
      agent: 'openclaw',
      state: true,
      databases: ['db.sqlite'],
      files: 4,
      pruned: [],
      wroteGitignore: false,
    },
    prepareClone: {
      ok: true,
      projectId: 'p2',
      workspace: '/x/clone',
      name: 'alpha-clone',
      provider: 'docker',
      files: 5,
      agent: 'openclaw',
      persistent: true,
      sourceBoxId: 'b1',
      carried: { vnc: true },
    },
    syncSkillBoxes: [{ boxId: 'b1', status: 'synced', skills: 2 }],
    vncUrl: { ok: true, url: 'https://vnc.example/?password=p', ttl: 60 },
    webUrl: {
      ok: true,
      url: 'http://127.0.0.1:3000/',
      signInUrl: 'http://127.0.0.1:3000/#token=gw',
      signInPending: false,
    },
    timelineStamp: undefined,
  };
  return new Proxy({} as HubBackend, {
    get(_t, name) {
      if (typeof name !== 'string' || name === 'then') return undefined;
      // The organization guard (boxes-tenant.test.ts): the caller's own boxes here.
      if (name === 'boxInOrganization') return async () => true;
      // Sync, and asked on every attach-like route: no reassign is running here.
      if (name === 'boxReassigning') return () => false;
      // Asked with it, by the attach gate and every listing: none here.
      if (name === 'assignIncomplete') return async () => null;
      // Asked for a box this hub never served skills to: no control box here.
      if (name === 'controlBoxSkills') return async () => null;
      if (name === 'assignIncompleteAll') return async () => new Map();
      return async (...args: unknown[]) => {
        w.log.push({ [name]: withoutScope(args) });
        if (Object.hasOwn(w.answers, name)) return w.answers[name];
        if (!Object.hasOwn(defaults, name)) throw new Error(`unexpected backend.${name}`);
        return defaults[name];
      };
    },
  });
}

const RAW_BODIES: [string, string | undefined][] = [
  ['no body', undefined],
  ['blank', '  '],
  ['not json', '{nope'],
  ['array', '[]'],
  ['null', 'null'],
  ['string', '"y"'],
  ['number', '5'],
  ['empty object', '{}'],
];

const WRITES = [
  '/boxes',
  '/boxes/b1/start',
  '/boxes/b1/destroy',
  '/boxes/b1/account',
  '/boxes/b1/agent',
  '/boxes/b1/backup',
  '/boxes/b1/checkpoint',
  '/boxes/b1/clone',
  '/boxes/b1/git/checkout',
  '/boxes/b1/git/branch',
  '/boxes/b1/git/pull',
  '/boxes/b1/git/push',
  '/boxes/b1/git/push-host',
  '/boxes/b1/open',
  '/boxes/b1/rename',
  '/boxes/b1/services/restart',
  '/boxes/b1/skills/sync',
  '/boxes/b1/upload',
  '/jobs/j1/login-code',
];

const READS = [
  '/boxes',
  '/boxes?live=1',
  '/boxes?live=true',
  '/boxes?live=1&live=0',
  '/boxes?ref=alpha',
  '/boxes?ref=b2',
  '/boxes?ref=1',
  '/boxes?ref=1&project=/src/app',
  '/boxes?ref=2&project=/nope',
  '/boxes?ref=',
  '/boxes?ref=nope',
  '/boxes?ref=b1&ref=b2',
  '/boxes?unknown=1',
  '/boxes/b1',
  '/boxes/b2',
  '/boxes/nope',
  '/boxes/job%3Aj9',
  '/boxes/b1/agent',
  '/boxes/b1/branches',
  '/boxes/nope/branches',
  '/boxes/b1/git',
  '/boxes/b1/logs',
  '/boxes/b1/logs?service=web',
  '/boxes/b1/logs?service=web&tail=5',
  '/boxes/b1/logs?service=web&tail=-5',
  '/boxes/b1/logs?service=web&tail=x',
  '/boxes/b1/logs?daemon=1',
  '/boxes/b1/logs?daemon=1&follow=1',
  '/boxes/b1/logs?follow=1',
  '/boxes/job%3Aj9/logs?daemon=1',
  '/boxes/b1/perf',
  '/boxes/b1/services',
  '/boxes/b1/skills',
  '/boxes/b1/vnc',
  '/boxes/b1/vnc?ttl=60',
  '/boxes/b1/vnc?ttl=abc',
  '/boxes/b1/vnc?ttl=0',
  '/boxes/b1/vnc?ttl=60&ttl=abc',
  '/boxes/b1/vnc?loopback=1',
  '/boxes/b1/vnc?loopback=yes',
  '/boxes/job%3Aj9/vnc',
  '/boxes/b1/web',
  '/boxes/job%3Aj9/web',
  '/jobs',
  '/jobs/j1',
];

const ID_ISSUE = 'A1B2C3D4-0000-0000-0000-000000000000';

/** Bodies that reach each field check of a write, by path. */
const BODIES: Record<string, unknown[]> = {
  '/boxes': [
    { projectId: 'p1', agent: 'claude' },
    { projectId: 'p1', agent: 'none' },
    { projectId: 'p1', agent: 'openclaw' },
    { projectId: 'p1', agent: 'nope' },
    { projectId: 'p1', agent: 5 },
    { projectId: 'p1' },
    { agent: 'claude' },
    { projectId: '', repoUrl: '', agent: 'claude' },
    { projectId: 'p1', repoUrl: 'https://github.com/o/r', agent: 'claude' },
    { projectId: 5, repoUrl: 'https://github.com/o/r', agent: 'claude' },
    { projectId: 'p1', repoUrl: 5, agent: 'claude' },
    ...['provider', 'name', 'prompt', 'fromBranch', 'setupWizard', 'agentArgs'].map((k) => ({
      projectId: 'p1',
      agent: 'claude',
      [k]: 5,
    })),
    ...['startAgent', 'foreground', 'opts', 'managerId', 'repoKey', 'requester'].map((k) => ({
      projectId: 'p1',
      agent: 'claude',
      [k]: 5,
    })),
    ...['repoUrlAsWritten', 'projectSubdir'].map((k) => ({
      projectId: 'p1',
      agent: 'claude',
      [k]: 5,
    })),
    { projectId: 'p1', agent: 'claude', provider: 'Bad Name' },
    { projectId: 'p1', agent: 'claude', provider: 'docker:host-1' },
    { projectId: 'p1', agent: 'claude', provider: 'plugin' },
    { projectId: 'p1', agent: 'claude', provider: null },
    { projectId: 'p1', agent: 'claude', agentArgs: ['a', 5] },
    { projectId: 'p1', agent: 'claude', agentArgs: [] },
    { projectId: 'p1', agent: 'claude', managerId: 'xyz' },
    { projectId: 'p1', agent: 'claude', managerId: '0123456789abcdef', repoKey: 'github.com/o/r' },
    { projectId: 'p1', agent: 'claude', repoUrlAsWritten: 'x'.repeat(1025) },
    { repoUrl: 'r', agent: 'claude', projectSubdir: '../x' },
    { repoUrl: 'r', agent: 'claude', requester: {} },
    { repoUrl: 'r', agent: 'claude', requester: { machineId: ID_ISSUE } },
    {
      repoUrl: 'r',
      agent: 'claude',
      requester: { machineId: ID_ISSUE.toLowerCase(), label: 5 },
    },
    {
      repoUrl: 'r',
      agent: 'claude',
      requester: { machineId: ID_ISSUE.toLowerCase(), folder: 'rel' },
    },
    {
      repoUrl: 'https://github.com/o/r',
      repoUrlAsWritten: 'git@work:o/r',
      repoKey: 'github.com/o/r',
      projectSubdir: 'apps/x/',
      requester: { machineId: ID_ISSUE.toLowerCase(), label: 'mac', folder: '/src' },
      agent: 'codex',
      provider: 'hetzner',
      name: 'n',
      prompt: 'do it',
      agentArgs: ['--x'],
      startAgent: true,
      foreground: false,
      fromBranch: 'main',
      setupWizard: true,
      unknownKey: 'ignored',
      opts: {
        image: 'i',
        snapshot: 's1',
        snapshotSource: 'flag',
        hostSnapshot: true,
        withEnv: true,
        envFiles: ['.env'],
        vnc: false,
        persistent: true,
        skills: { none: false, include: ['a-skill'], exclude: ['b'] },
        borrowCredentials: ['codex'],
        accounts: { claude: 'work' },
        llmProxy: 'forward',
        gitIdentity: { name: ' Ada ', email: 'a@example.com' },
        bundleDepth: 3,
        gitPushMode: 'lease',
        carry: [{ src: '/a' }],
        promptAnswers: [{ id: 'carry:1', value: 'yes' }],
        providerOptions: { size: 'cx23', swap: true, timeoutMs: 5 },
        size: 'cx23',
        unknownOpt: 1,
      },
    },
    ...[
      { image: 5 },
      { vnc: 'yes' },
      { snapshot: '../x' },
      { snapshotSource: 'other' },
      { providerOptions: [] },
      { providerOptions: { extraInboundCidrs: 'x' } },
      { providerOptions: { nope: 1 } },
      { providerOptions: { size: {} } },
      { bundleDepth: 'x' },
      { envFiles: 'x' },
      { gitPushMode: 'x' },
      { carry: {} },
      { borrowCredentials: [1] },
      { skills: [] },
      { skills: { none: 'x' } },
      { skills: { include: ['Bad Name'] } },
      { skills: { exclude: 'x' } },
      { accounts: [] },
      { accounts: { claude: 'Bad Name' } },
      { llmProxy: 'reverse' },
      { gitIdentity: 'x' },
      { gitIdentity: { name: 'a\nb', email: 'x' } },
      { gitIdentity: { name: 'a' } },
      { promptAnswers: {} },
      { promptAnswers: [{ id: 'x' }] },
    ].map((opts) => ({ projectId: 'p1', agent: 'claude', opts })),
  ],
  '/boxes/b1/destroy': [{ keepSnapshot: true }, { keepSnapshot: 'yes' }],
  '/boxes/b1/start': [{ ignored: 1 }],
  '/boxes/b1/account': [
    { account: 'home' },
    { account: 'home', agent: 'claude' },
    { account: 'home', agent: '' },
    { account: 'home', agent: 5 },
    { account: '' },
    { account: 5 },
  ],
  '/boxes/b1/agent': [{ agent: 'openclaw' }, { agent: '' }, { agent: 5 }],
  '/boxes/b1/backup': [
    { name: 'n', keep: 2, agent: 'openclaw', all: true, extra: 1 },
    { name: 5 },
    { keep: 'x' },
    { keep: 0 },
    { keep: 1.5 },
    { agent: 5 },
    { all: 'x' },
  ],
  '/boxes/b1/checkpoint': [
    { name: 'n', merged: true, setDefault: false, replace: true, extra: 1 },
    { name: 5 },
    { merged: 5 },
    { setDefault: 5 },
    { replace: 5 },
  ],
  '/boxes/b1/clone': [
    { name: ' n ', provider: 'hetzner', into: '/x', all: true, persistent: false },
    { name: null, provider: null, into: null },
    { name: '', into: 'C:\\x' },
    { name: 5 },
    { provider: 5 },
    { into: 5 },
    { into: 'rel/x' },
    { all: 5 },
    { persistent: 5 },
    { gitIdentity: 5 },
    { gitIdentity: { name: '', email: 'x' } },
    { gitIdentity: { name: ' A ', email: ' a@example.com ' } },
  ],
  '/boxes/b1/git/checkout': [
    { branch: 'x' },
    { branch: 'x', args: ['--', 'f'] },
    { branch: 'x', args: [] },
    { branch: ' ' },
    { branch: 5 },
    { branch: 'x', args: 'f' },
  ],
  '/boxes/b1/git/branch': [
    { name: 'x' },
    { name: 'x', from: 'main' },
    { name: 5 },
    { name: 'x', from: 5 },
  ],
  '/boxes/b1/git/pull': [
    { remote: 'origin', ffOnly: true, args: ['--tags'] },
    { remote: 5 },
    { ffOnly: 5 },
    { args: [5] },
  ],
  '/boxes/b1/git/push': [
    { remote: 'origin', force: true, args: ['--tags'] },
    { remote: 5 },
    { force: 5 },
    { args: 5 },
  ],
  '/boxes/b1/git/push-host': [
    { as: 'x', force: true, args: ['--tags'] },
    { as: 5 },
    { force: 5 },
    { args: 5 },
  ],
  '/boxes/b1/open': [{ app: 'vscode' }, { app: 'nope' }, { app: 5 }],
  '/boxes/b1/rename': [
    { displayName: 'My box' },
    { displayName: '' },
    { displayName: 5 },
    { displayName: 'x'.repeat(61) },
    { displayName: ` ${'x'.repeat(60)} ` },
  ],
  '/boxes/b1/services/restart': [{ name: 'web' }, { name: 5 }],
  '/boxes/b1/upload': [{ all: true }, { all: 'yes' }],
  '/boxes/b1/skills/sync': [{ ignored: 1 }],
  '/jobs/j1/login-code': [{ code: ' abc ' }, { code: ' ' }, { code: 5 }],
};

const ERRORS = ['box b1 not found', 'provider said no'];

const REFUSALS: [string, string, unknown?][] = [
  ['/boxes', 'create', { projectId: 'p1', agent: 'claude' }],
  ...['start', 'pause', 'resume', 'stop', 'screen', 'destroy'].map(
    (a) => [`/boxes/b1/${a}`, a] as [string, string],
  ),
  ['/boxes/b1/backup', 'backupBox'],
  ['/boxes/b1/checkpoint', 'createCheckpoint'],
  ['/boxes/b1/clone', 'prepareClone'],
  ['/boxes/b1/clone', 'create'],
  ['/boxes/b1/git/checkout', 'gitCheckout', { branch: 'x' }],
  ['/boxes/b1/git/branch', 'gitNewBranch', { name: 'x' }],
  ['/boxes/b1/git/pull', 'gitPull'],
  ['/boxes/b1/git/push', 'gitPush'],
  ['/boxes/b1/git/push-host', 'gitPushHost'],
  ['/boxes/b1/open', 'openIn', { app: 'codex' }],
  ['/boxes/b1/rename', 'rename', { displayName: 'x' }],
  ['/boxes/b1/services/restart', 'restartService', { name: 'web' }],
  ['/boxes/b1/upload', 'uploadBox'],
  ['/jobs/j1/login-code', 'submitLoginCode', { code: 'x' }],
];
const READ_REFUSALS: [string, string][] = [
  ['/boxes/b1/branches', 'listBranches'],
  ['/boxes/b1/git', 'getGit'],
  ['/boxes/b1/logs?service=web', 'boxLogSnapshot'],
  ['/boxes/b1/logs?service=web&follow=1', 'boxLogAttach'],
  ['/boxes/b1/vnc', 'vncUrl'],
  ['/boxes/b1/web', 'webUrl'],
];

async function scenario(home: string): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const w: World = { answers: {}, log: [] };
  const backend = makeBackend(w);
  const send = async (call: Call, note = ''): Promise<void> => {
    w.log = [];
    const text = call.rawBody ?? (call.body === undefined ? undefined : JSON.stringify(call.body));
    const method = call.method ?? 'GET';
    const res = await dispatchBoxes(
      new Request(`http://hub.test/api/v1${call.path}`, {
        method,
        headers: {
          'x-agentbox-actor': 'hub-token',
          ...(text === undefined ? {} : { 'content-type': 'application/json' }),
          ...call.headers,
        },
        ...(text === undefined ? {} : { body: text }),
      }),
    );
    // The per-box stream never ends; its first frames are covered elsewhere.
    const body = await res.text();
    const cache = res.headers.get('cache-control');
    out.push({
      call: `${method} ${call.path}${text === undefined ? '' : ` ${text}`}${
        call.headers ? ` ${JSON.stringify(call.headers)}` : ''
      }${note ? ` [${note}]` : ''}`,
      status: res.status,
      body,
      ...(cache ? { cacheControl: cache } : {}),
      ...(w.log.length > 0 ? { backend: [...w.log] } : {}),
    });
  };
  const withAnswers = async (answers: Record<string, unknown>, f: () => Promise<void>) => {
    w.answers = answers;
    await f();
    w.answers = {};
  };

  // No backend, no store.
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  for (const path of READS) await send({ path }, 'no backend');
  for (const path of WRITES) {
    await send({ method: 'POST', path }, 'no backend');
    await send({ method: 'POST', path, rawBody: '{nope' }, 'no backend');
    await send({ method: 'POST', path: path.replace('b1', 'job%3Aj9') }, 'no backend');
  }
  await send({ method: 'POST', path: '/boxes/b1/nope' }, 'no backend');
  await send({ method: 'POST', path: '/boxes/b1/git/nope' }, 'no backend');
  await send({ path: '/jobs/j1/logs' }, 'no backend');

  globalThis.__AGENTBOX_HUB_BACKEND = backend;
  const custody = memStore();
  globalThis.__AGENTBOX_HUB_CUSTODY =
    custody as unknown as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  for (const path of READS) await send({ path });
  for (const path of ['/boxes', '/boxes?ref=alpha', '/boxes/b1', '/boxes/b2', '/boxes/b1/web']) {
    await send({
      path,
      headers: {
        'x-agentbox-actor': 'session',
        'x-agentbox-organization': 'org_default',
        'x-agentbox-role': 'member',
      },
    });
  }
  for (const path of WRITES) {
    for (const [note, rawBody] of RAW_BODIES) {
      await send({ method: 'POST', path, ...(rawBody === undefined ? {} : { rawBody }) }, note);
    }
    await send({ method: 'POST', path: path.replace('b1', 'job%3Aj9'), body: {} });
    for (const body of BODIES[path] ?? []) await send({ method: 'POST', path, body });
  }
  for (const a of ['pause', 'resume', 'stop', 'screen', 'nope']) {
    await send({ method: 'POST', path: `/boxes/b1/${a}` });
  }
  await send({ method: 'POST', path: '/boxes/b1/git/nope', body: {} });
  await send({ method: 'POST', path: '/boxes/job%3Aj9/git/nope', body: {} });

  // The timeline headers reach the backend as the caller's session.
  const session = {
    'x-agentbox-session': 'claude:abc-1',
    'x-agentbox-session-turn': '3;do%20it',
  };
  await send({ method: 'POST', path: '/boxes/b1/stop', headers: session });
  await send({ method: 'POST', path: '/boxes/b1/git/push', body: {}, headers: session });
  await send({
    method: 'POST',
    path: '/boxes',
    body: { projectId: 'p1', agent: 'claude' },
    headers: session,
  });
  // A device's create is attributed to the device, whatever the body says.
  await send({
    method: 'POST',
    path: '/boxes',
    body: {
      repoUrl: 'r',
      agent: 'claude',
      requester: { machineId: ID_ISSUE.toLowerCase(), label: 'mac' },
    },
    headers: { 'x-agentbox-actor': 'device:dev-1', 'x-agentbox-device-id': 'dev-1' },
  });

  for (const error of ERRORS) {
    for (const [path, name, body] of REFUSALS) {
      await withAnswers({ [name]: { ok: false, error } }, () =>
        send({ method: 'POST', path, body: body ?? {} }, `${name}: ${error}`),
      );
    }
    for (const [path, name] of READ_REFUSALS) {
      await withAnswers({ [name]: { ok: false, error } }, () =>
        send({ path }, `${name}: ${error}`),
      );
    }
  }
  await withAnswers({ gitPushHost: { ok: false, error: 'no checkout', exitCode: 64 } }, () =>
    send({ method: 'POST', path: '/boxes/b1/git/push-host', body: {} }, 'exit code'),
  );
  await withAnswers({ boxLogSnapshot: { ok: false, error: 'no such service', exitCode: 3 } }, () =>
    send({ path: '/boxes/b1/logs?service=web' }, 'exit code'),
  );
  await withAnswers({ boxLogSnapshot: { ok: true } }, () =>
    send({ path: '/boxes/b1/logs?service=web' }, 'no stdout'),
  );
  await withAnswers({ getGit: { ok: false } }, () => send({ path: '/boxes/b1/git' }, 'no message'));
  await withAnswers(
    { getGit: { ok: true, branch: undefined, dirty: false, ahead: 0, behind: 0 } },
    () => send({ path: '/boxes/b1/git' }, 'detached'),
  );
  await withAnswers({ vncUrl: { ok: true, url: 'http://127.0.0.1:6080/' } }, () =>
    send({ path: '/boxes/b1/vnc' }, 'no ttl'),
  );
  await withAnswers(
    { webUrl: { ok: true, url: 'http://x/', signInUrl: null, signInPending: true } },
    () => send({ path: '/boxes/b1/web' }, 'pending'),
  );
  await withAnswers(
    { getServices: { source: 'unavailable', services: [], tasks: [], ports: [], error: 'x' } },
    () => send({ path: '/boxes/b1/services' }, 'unavailable'),
  );
  await withAnswers({ getAgentState: null }, () => send({ path: '/boxes/b1/agent' }, 'unknown'));
  await withAnswers({ getAgentState: { agents: {}, claude: null } }, () =>
    send({ path: '/boxes/b1/agent' }, 'no snapshot'),
  );
  for (const r of [{ kind: 'not_found' }, { kind: 'invalid', error: 'unknown agent x' }]) {
    await withAnswers({ addBoxAgent: r }, () =>
      send({ method: 'POST', path: '/boxes/b1/agent', body: { agent: 'x' } }, r.kind),
    );
  }
  for (const kind of ['not_found', 'invalid', 'refused', 'error']) {
    await withAnswers({ switchBoxAccount: { kind, error: `${kind} error` } }, () =>
      send({ method: 'POST', path: '/boxes/b1/account', body: { account: 'x' } }, kind),
    );
  }
  await withAnswers(
    {
      prepareClone: {
        ok: true,
        projectId: 'p2',
        workspace: '/x/clone',
        name: 'alpha-clone',
        provider: 'docker',
        files: 5,
        sourceBoxId: 'b1',
        carried: {},
      },
    },
    () => send({ method: 'POST', path: '/boxes/b1/clone', body: {} }, 'agentless'),
  );
  await withAnswers(
    {
      createCheckpoint: {
        ok: true,
        name: 's',
        kind: 'snapshot',
        ref: 's',
        provider: 'hetzner',
        defaultStore: 'hub',
        repo: 'github.com/o/r',
        subdir: 'apps/x',
      },
    },
    () => send({ method: 'POST', path: '/boxes/b1/checkpoint', body: {} }, 'by repo'),
  );
  await withAnswers({ syncSkillBoxes: [] }, () =>
    send({ method: 'POST', path: '/boxes/b1/skills/sync' }, 'no outcome'),
  );

  // Jobs.
  await withAnswers({ getJob: null }, async () => {
    await send({ path: '/jobs/nope' });
    await send({ path: '/jobs/nope/logs' });
  });
  await withAnswers(
    {
      getJob: {
        id: 'j2',
        status: 'failed',
        logPath: '/x',
        error: 'boom',
        errorCategory: 'unknown',
        finishedAt: 'f',
        warnings: [],
      },
    },
    () => send({ path: '/jobs/j2' }, 'failed'),
  );
  const logPath = join(home, 'queue-j3.log');
  writeFileSync(logPath, 'one\ntwo\npartial');
  await withAnswers({ getJob: { id: 'j3', status: 'done', logPath } }, () =>
    send({ path: '/jobs/j3/logs' }, 'stream'),
  );
  await withAnswers({ listJobs: [] }, () => send({ path: '/jobs' }, 'none'));

  // Skills record.
  await custody.put(
    'boxes/b1/skills.json',
    Buffer.from(JSON.stringify({ at: '2026-01-01T00:00:00.000Z', skills: { gone: 'v1' } })),
  );
  await send({ path: '/boxes/b1/skills' }, 'recorded');
  globalThis.__AGENTBOX_HUB_CUSTODY = {
    ...custody,
    get: () => Promise.reject(new Error('disk gone')),
    list: () => Promise.reject(new Error('disk gone')),
  } as unknown as SkillsStore as unknown as typeof globalThis.__AGENTBOX_HUB_CUSTODY;
  await send({ path: '/boxes/b1/skills' }, 'store fails');

  // Perf.
  const perfLog: unknown[] = [];
  const report = {
    boxId: 'b1',
    buckets: [{ minute: 60000, cpu: 1 }],
    scores: [{ at: 1, score: 2 }],
  };
  const perf = {
    retentionDays: 14,
    read: (id: string) => {
      perfLog.push(['read', id]);
      return id === 'b1' ? report : { boxId: id, buckets: [], scores: [] };
    },
  };
  globalThis.__AGENTBOX_HUB_PERF = perf as unknown as typeof globalThis.__AGENTBOX_HUB_PERF;
  for (const q of [
    '',
    '?since=2026-01-01T00:00:00Z&until=2026-01-01T01:00:00Z',
    '?since=x',
    '?until=x',
    '?since=30m',
    '?since=30m&since=x',
    '?minTokens=10',
    '?minTokens=x',
    '?minTokens=-1',
  ]) {
    await send({ path: `/boxes/b1/perf${q}` }, 'perf');
  }
  await send({ path: '/boxes/b2/perf' }, 'perf, quiet box');
  await send({ path: '/boxes/nope/perf' }, 'perf, unknown box');
  globalThis.__AGENTBOX_HUB_PERF_TURNS = {
    boxThroughput: (id: string, _f: number, _u: number, min: number) => ({
      throughput: { min },
      turns: id === 'b1' ? [{ at: 1, tokens: 300 }] : [],
    }),
    withShares: (_id: string, b: unknown[]) =>
      b.map((x) => ({ ...(x as object), agentShare: null })),
  } as unknown as typeof globalThis.__AGENTBOX_HUB_PERF_TURNS;
  await send({ path: '/boxes/b1/perf?minTokens=10' }, 'perf with turns');
  await send({ path: '/boxes/nope/perf' }, 'perf with turns, unknown box');
  globalThis.__AGENTBOX_HUB_PERF = {
    retentionDays: 14,
    read: () => {
      throw new Error('database is locked');
    },
  } as unknown as typeof globalThis.__AGENTBOX_HUB_PERF;
  await send({ path: '/boxes/b1/perf' }, 'perf store fails');

  // The registry's agents decide the accept-list of a create.
  globalThis.__AGENTBOX_HUB_SYSTEM = {
    agents: () => [{ id: 'claude' }, { id: 'openclaw' }],
  } as unknown as typeof globalThis.__AGENTBOX_HUB_SYSTEM;
  for (const agent of ['openclaw', 'codex', 'none']) {
    await send({ method: 'POST', path: '/boxes', body: { projectId: 'p1', agent } }, 'registry');
  }
  return out;
}

describe('/api/v1 boxes and jobs golden responses', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'boxes-golden-'));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-02T00:00:00Z') });
  });
  afterAll(() => {
    vi.useRealTimers();
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_SYSTEM = undefined;
    globalThis.__AGENTBOX_HUB_CUSTODY = undefined;
    globalThis.__AGENTBOX_HUB_PERF = undefined;
    globalThis.__AGENTBOX_HUB_PERF_TURNS = undefined;
    rmSync(home, { recursive: true, force: true });
  });

  it('answer exactly what the recorded fixture says', async () => {
    const got = JSON.parse(
      JSON.stringify(await scenario(home)).replaceAll(home, '/HOME'),
    ) as Recorded[];
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 1) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got.map((r) => r.call)).toEqual(want.map((r) => r.call));
    for (const [i, r] of got.entries()) expect(r, r.call).toEqual(want[i]);
  }, 60_000);
});
