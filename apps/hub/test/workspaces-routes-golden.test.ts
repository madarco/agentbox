// Golden responses of the /api/v1/workspaces, /managers and /tasks routes:
// status, body and error envelope for every success and error path, recorded
// from the hand-written routes before they moved onto the oRPC contract. The
// backend is the real composition of the domain slices (workspaces, managers,
// timeline) with every process seam faked, so the recorded key order is the
// backend's own. Regenerate only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/workspaces-routes-golden.test.ts`).
import { getMachineId } from '@agentbox/config';
import { configureTimelineSink, type QueueJob } from '@agentbox/relay';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertTempHome } from '../../../scripts/test-home.js';
import type { BackendDeps } from '../lib/backend-deps';
import type { GithubPrSync } from '../app/(workspaces)/lib/github-prs';
import { createManagerBackend } from '../app/(workspaces)/lib/managers';
import { createTimelineBackend } from '../app/(workspaces)/lib/timeline';
import { createWorkspaceConfigBackend } from '../app/(workspaces)/lib/workspace-config';
import { createWorkspaceBackend } from '../app/(workspaces)/lib/workspaces';
import type { HubBackend } from '../lib/boxes/backend-types';
import { dispatchWorkspaces } from './_workspaces-dispatch';

// The routes reach the backend through globalThis; the dashboard read path
// (server-only) is never called here and cannot load outside Next.
vi.mock('../lib/boxes/source', () => ({ getDashboardData: async () => ({}) }));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'workspaces-routes.golden.json',
);

const S1 = '5edc0ee0-ce9a-4e30-962d-bc630388d8bc';
const S2 = '01a09ad5-8f51-7ec0-b8f4-2daa8be67500';
const S3 = '7f1e2d3c-4b5a-4968-8776-655443322110';
const OTHER_MACHINE = '11111111-2222-4333-8444-555555555555';
const UNKNOWN_WS = 'ffffffffffffffff';
const UNKNOWN_MGR = 'eeeeeeeeeeeeeeee';
const RUN_ID = '0123456789abcdef0123456789abcdef';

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
  body: unknown;
}

const FIXED_UUIDS: Record<string, string> = {
  [S1]: '<S1>',
  [S2]: '<S2>',
  [S3]: '<S3>',
  [OTHER_MACHINE]: '<otherMachine>',
};

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const HEX_RE = /\b[0-9a-f]{12,64}\b/g;
/** `newTimelineEventId`: base-36 time, then a sequence. */
const EVENT_ID_RE = /^[0-9a-z]{6,12}-[0-9a-f]{6}$/;

// Random values become stable placeholders, numbered in order of appearance so
// the fixture still shows which response handed out which id.
function normalizer(fixed: { roots: string[]; machineId: string; host: string }) {
  const seen = new Map<string, string>();
  const name = (kind: string, v: string): string => {
    let n = seen.get(v);
    if (!n) {
      const count = [...seen.values()].filter((x) => x.startsWith(`<${kind}#`)).length;
      n = `<${kind}#${String(count + 1)}>`;
      seen.set(v, n);
    }
    return n;
  };
  const str = (v: string): string => {
    if (ISO_RE.test(v)) return '<iso>';
    if (EVENT_ID_RE.test(v)) return name('eventId', v);
    let s = v;
    for (const r of fixed.roots) s = s.split(r).join('<root>');
    s = s.split(fixed.machineId).join('<machineId>');
    // UUIDs first, so the hex pass below never sees one of their segments.
    s = s.replace(UUID_RE, (u) => FIXED_UUIDS[u] ?? name('uuid', u));
    s = s.replace(HEX_RE, (h) => {
      if (h === UNKNOWN_WS || h === UNKNOWN_MGR || h === RUN_ID) return h;
      return name(`hex${String(h.length)}`, h);
    });
    if (fixed.host && fixed.host !== 'laptop') s = s.split(fixed.host).join('<hostname>');
    return s;
  };
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [str(k), walk(x)]));
    }
    return typeof v === 'string' ? str(v) : v;
  };
  return walk;
}

function stubSync(): GithubPrSync {
  return {
    kick: () => 'unavailable',
    status: () => 'unavailable',
    syncNow: async () => 'unavailable',
    prState: () => undefined,
    statesVersion: () => 0,
    synced: () => false,
    webUrlForRepoUrl: () => undefined,
    webUrlForProject: () => undefined,
    webUrlForRepo: () => undefined,
  };
}

// Every process seam is faked, as in backend-managers.test.ts: a route must
// never start a real agent, tmux or gh on the machine running the suite.
function makeBackend(machineId: string): HubBackend {
  const alive = new Set<number>([4242]);
  const tmux = new Set<string>();
  const jobs: Partial<QueueJob>[] = [{ id: 'job-1', status: 'running' }];
  const deps: BackendDeps = {
    notify: () => {},
    liveBoxIds: async () => new Set(['box-1', 'box-2']),
    jobs: async () => jobs as QueueJob[],
    hostname: () => 'laptop',
    machineId: () => machineId,
    isPidAlive: (pid: number) => alive.has(pid),
    processStartTime: async () => undefined,
    managerCarrier: 'tmux',
    spawnPtyHost: async () => {
      throw new Error('no pty host in tests');
    },
    ghExec: async () => ({ exitCode: 1, stdout: '', stderr: 'no gh in tests' }),
    managerExec: async (file: string, args: string[]) => {
      if (file !== 'tmux' || args[0] === 'list-sessions') return { exitCode: 0 };
      if (args[0] === 'new-session') tmux.add(args[3]!);
      if (args[0] === 'kill-session') tmux.delete(args[2]!.slice(1));
      if (args[0] === 'has-session' && !tmux.has(args[2]!.slice(1))) throw new Error('no session');
      return { exitCode: 0 };
    },
  };
  const workspaces = createWorkspaceBackend(deps);
  const timeline = createTimelineBackend(deps, { sync: stubSync() });
  const managers = createManagerBackend(deps, {
    workspaceView: (id) => workspaces.getWorkspace(id),
  });
  return {
    ...workspaces,
    ...createWorkspaceConfigBackend(deps),
    ...managers,
    ...timeline,
  } as unknown as HubBackend;
}

async function makeFolder(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agentbox-hubgold-')));
  await mkdir(join(root, 'app', '.git'), { recursive: true });
  return root;
}

/** Bodies every body-taking route is sent, before its own messages. */
const BAD_BODIES: [string, Omit<Call, 'method' | 'path'>][] = [
  ['no body', {}],
  ['empty body', { rawBody: '' }],
  ['bad json', { rawBody: '{not json' }],
  ['array body', { body: [1] }],
  ['number body', { body: 5 }],
];

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const machineId = getMachineId();
  const root = await makeFolder();
  const root2 = await makeFolder();
  const walk = normalizer({ roots: [root, root2], machineId, host: hostname() });
  const send = async (label: string, c: Call): Promise<Record<string, unknown>> => {
    const headers = new Headers(c.headers);
    let body: string | undefined;
    if (c.rawBody !== undefined) body = c.rawBody;
    else if (c.body !== undefined) body = JSON.stringify(c.body);
    if (body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    const req = new Request(`http://hub.test/api/v1${c.path}`, {
      method: c.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    const res = await dispatchWorkspaces(req);
    const text = await res.text();
    const parsed: unknown = text === '' ? null : JSON.parse(text);
    out.push({
      call: `${label}: ${c.method} ${walk(c.path) as string}`,
      status: res.status,
      body: walk(parsed),
    });
    return (parsed ?? {}) as Record<string, unknown>;
  };
  const badBodies = async (label: string, method: string, path: string) => {
    for (const [what, b] of BAD_BODIES) await send(`${label} ${what}`, { method, path, ...b });
  };

  // ── no backend: writes answer 503, reads 404 or an empty list ──
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  const W = UNKNOWN_WS;
  const M = UNKNOWN_MGR;
  const none: [string, string][] = [
    ['GET', '/workspaces'],
    ['POST', '/workspaces'],
    ['GET', `/workspaces/${W}`],
    ['DELETE', `/workspaces/${W}`],
    ['POST', `/workspaces/${W}/rename`],
    ['GET', `/workspaces/${W}/config`],
    ['PUT', `/workspaces/${W}/config`],
    ['GET', `/workspaces/${W}/managers`],
    ['POST', `/workspaces/${W}/managers/register`],
    ['POST', `/workspaces/${W}/managers/start`],
    ['GET', `/workspaces/${W}/managers/sessions`],
    ['GET', `/workspaces/${W}/timeline`],
    ['POST', `/workspaces/${W}/timeline/events`],
    ['GET', `/workspaces/${W}/tasks`],
    ['POST', `/workspaces/${W}/tasks`],
    ['POST', `/workspaces/${W}/tasks/assign`],
    ['POST', `/workspaces/${W}/tasks/reorder`],
    ['GET', `/workspaces/${W}/tasks/T-1`],
    ['POST', `/workspaces/${W}/tasks/T-1`],
    ['DELETE', `/workspaces/${W}/tasks/T-1`],
    ['POST', `/workspaces/${W}/tasks/T-1/assign`],
    ['POST', `/workspaces/${W}/tasks/T-1/done`],
    ['POST', `/workspaces/${W}/tasks/T-1/unassign`],
    ['GET', '/managers'],
    ['POST', '/managers/detect'],
    ['GET', `/managers/${M}`],
    ['DELETE', `/managers/${M}`],
    ['POST', `/managers/${M}/attach`],
    ['POST', `/managers/${M}/attach-box`],
    ['POST', `/managers/${M}/heartbeat`],
    ['POST', `/managers/${M}/message`],
    ['POST', `/managers/${M}/notes`],
    ['POST', `/managers/${M}/pin`],
    ['POST', `/managers/${M}/resume`],
    ['POST', `/managers/${M}/stop`],
    ['GET', '/tasks'],
  ];
  for (const [method, path] of none) {
    // A garbage body too: the 503 answers before the body is read.
    await send('unavailable', {
      method,
      path,
      ...(method === 'POST' ? { rawBody: 'garbage' } : {}),
    });
  }

  globalThis.__AGENTBOX_HUB_BACKEND = makeBackend(machineId);

  // ── method not exported ──
  await send('no PUT', { method: 'PUT', path: '/workspaces' });
  await send('no PATCH', { method: 'PATCH', path: `/managers/${M}` });

  // ── POST /workspaces ──
  await badBodies('ws add', 'POST', '/workspaces');
  const wsAdd = (over: Record<string, unknown>) => ({
    host: 'laptop',
    machineId,
    root,
    projects: [{ path: join(root, 'app'), name: 'app', repoUrl: 'git@github.com:acme/app.git' }],
    ...over,
  });
  const wsMessages: [string, Record<string, unknown>][] = [
    ['host missing', { host: undefined }],
    ['host blank', { host: '  ' }],
    ['host long', { host: 'h'.repeat(256) }],
    ['machineId bad', { machineId: 'nope' }],
    ['root missing', { root: undefined }],
    ['root relative', { root: 'relative' }],
    ['name number', { name: 5 }],
    ['name blank', { name: '  ' }],
    ['name long', { name: 'n'.repeat(61) }],
    ['projects not array', { projects: {} }],
    ['projects too many', { projects: Array.from({ length: 201 }, () => ({ path: '/x' })) }],
    ['project not object', { projects: [1] }],
    ['project relative', { projects: [{ path: 'rel' }] }],
    ['project name number', { projects: [{ path: '/x', name: 1 }] }],
    ['project repoUrl number', { projects: [{ path: '/x', repoUrl: 1 }] }],
    ['project repoUrl long', { projects: [{ path: '/x', repoUrl: 'r'.repeat(1025) }] }],
    ['id number', { id: 5 }],
    ['id bad', { id: 'xyz' }],
  ];
  for (const [what, over] of wsMessages) {
    await send(`ws add ${what}`, { method: 'POST', path: '/workspaces', body: wsAdd(over) });
  }
  await send('ws add text/plain', {
    method: 'POST',
    path: '/workspaces',
    rawBody: JSON.stringify(wsAdd({ name: 'shop' })),
    headers: { 'content-type': 'text/plain' },
  });
  const ws = await send('ws add again', {
    method: 'POST',
    path: '/workspaces',
    body: wsAdd({ name: 'shop' }),
  });
  const wsId = String(ws.id);
  await send('ws add second', {
    method: 'POST',
    path: '/workspaces',
    body: {
      host: 'other-pc',
      machineId: OTHER_MACHINE,
      root: '/home/dev/other',
      projects: [{ path: '/home/dev/other/api' }],
    },
  });
  await send('ws add unknown id', {
    method: 'POST',
    path: '/workspaces',
    body: wsAdd({ id: UNKNOWN_WS, root: root2 }),
  });
  await send('ws list', { method: 'GET', path: '/workspaces' });
  await send('ws get', { method: 'GET', path: `/workspaces/${wsId}` });
  await send('ws get unknown', { method: 'GET', path: `/workspaces/${W}` });

  // ── rename ──
  await badBodies('ws rename', 'POST', `/workspaces/${wsId}/rename`);
  await send('ws rename missing', { method: 'POST', path: `/workspaces/${wsId}/rename`, body: {} });
  await send('ws rename blank', {
    method: 'POST',
    path: `/workspaces/${wsId}/rename`,
    body: { name: ' ' },
  });
  await send('ws rename long', {
    method: 'POST',
    path: `/workspaces/${wsId}/rename`,
    body: { name: 'n'.repeat(61) },
  });
  await send('ws rename unknown', {
    method: 'POST',
    path: `/workspaces/${W}/rename`,
    body: { name: 'x' },
  });
  // ── config (the workspace's agentbox.yaml) ──
  const cfg = `/workspaces/${wsId}/config`;
  await send('ws config get empty', { method: 'GET', path: cfg });
  await send('ws config get unknown', { method: 'GET', path: `/workspaces/${W}/config` });
  await badBodies('ws config put', 'PUT', cfg);
  await send('ws config put missing', { method: 'PUT', path: cfg, body: {} });
  await send('ws config put not a string', { method: 'PUT', path: cfg, body: { config: 5 } });
  await send('ws config put bad yaml', {
    method: 'PUT',
    path: cfg,
    body: { config: 'services: [\n' },
  });
  await send('ws config put not a mapping', {
    method: 'PUT',
    path: cfg,
    body: { config: '- a\n- b\n' },
  });
  await send('ws config put too big', {
    method: 'PUT',
    path: cfg,
    body: { config: `# ${'x'.repeat(64 * 1024)}\n` },
  });
  await send('ws config put unknown', {
    method: 'PUT',
    path: `/workspaces/${W}/config`,
    body: { config: 'services: {}\n' },
  });
  await send('ws config put ok', {
    method: 'PUT',
    path: cfg,
    body: { config: 'services:\n  web:\n    command: pnpm dev\nrepos: []\nservice: {}\n' },
  });
  await send('ws config get stored', { method: 'GET', path: cfg });
  await send('ws config put clear', { method: 'PUT', path: cfg, body: { config: '' } });
  await send('ws config get cleared', { method: 'GET', path: cfg });

  await send('ws rename ok', {
    method: 'POST',
    path: `/workspaces/${wsId}/rename`,
    body: { name: 'storefront' },
  });

  // ── managers: detect ──
  await badBodies('detect', 'POST', '/managers/detect');
  const det = (over: Record<string, unknown>) => ({
    agent: 'claude',
    sessionId: S1,
    cwd: root,
    pid: 4242,
    host: 'laptop',
    machineId,
    ...over,
  });
  const detMessages: [string, Record<string, unknown>][] = [
    ['runId bad', { runId: 'x' }],
    ['tmuxPane bad', { tmuxPane: 'x' }],
    ['tmuxSession bad', { tmuxSession: 'x' }],
    ['agent unknown', { agent: 'nope' }],
    ['sessionId bad', { sessionId: '--flag' }],
    ['cwd relative', { cwd: 'rel' }],
    ['pid bad', { pid: -1 }],
    ['host number', { host: 5 }],
    ['host long', { host: 'h'.repeat(256) }],
    ['machineId bad', { machineId: 'x' }],
    ['machineId without host', { host: undefined }],
    ['managerId bad', { managerId: 'x' }],
    ['projects bad', { projects: 'x' }],
    ['home number', { home: 5 }],
    ['home relative', { home: 'rel' }],
    ['boxId number', { boxId: 5 }],
    ['boxJobId number', { boxJobId: 5 }],
    ['box and job', { boxId: 'box-1', boxJobId: 'job-1' }],
  ];
  for (const [what, over] of detMessages) {
    await send(`detect ${what}`, { method: 'POST', path: '/managers/detect', body: det(over) });
  }
  await send('detect home folder', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ cwd: '/', sessionId: S3 }),
  });
  const detected = await send('detect created', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ tmuxPane: '%3' }),
  });
  await send('detect again', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ tmuxPane: '%3', boxId: 'box-1' }),
  });
  const mgrId = String((detected.manager as Record<string, unknown>).id);
  const SESSION = { 'x-agentbox-session': `claude:${S1}`, 'x-agentbox-session-turn': '3;fix%20it' };

  // ── tasks ──
  const T = `/workspaces/${wsId}/tasks`;
  await badBodies('task add', 'POST', T);
  const taskMessages: [string, Record<string, unknown>][] = [
    ['managerId bad', { managerId: 'x' }],
    ['note number', { note: 5 }],
    ['note long', { note: 'n'.repeat(2001) }],
    ['title missing', { title: undefined }],
    ['title long', { title: 't'.repeat(301) }],
    ['description number', { description: 5 }],
    ['projectId number', { projectId: 5 }],
    ['externalRef not object', { externalRef: 'x' }],
    ['externalRef no kind', { externalRef: { id: 'A-1' } }],
    ['externalRef no id', { externalRef: { kind: 'linear' } }],
    ['externalRef url number', { externalRef: { kind: 'linear', id: 'A-1', url: 5 } }],
    ['boxId number', { boxId: 5 }],
    ['boxJobId number', { boxJobId: 5 }],
    ['box and job', { boxId: 'box-1', boxJobId: 'job-1' }],
    ['createdBy bad', { createdBy: 'robot' }],
    ['dependsOn empty', { dependsOn: [] }],
    ['dependsOn bad', { dependsOn: ['x'] }],
    ['dependsOn unknown', { dependsOn: ['T-99'] }],
    ['unknown box', { boxId: 'box-nope' }],
  ];
  for (const [what, over] of taskMessages) {
    await send(`task add ${what}`, { method: 'POST', path: T, body: { title: 'Do it', ...over } });
  }
  await send('task add unknown ws', {
    method: 'POST',
    path: `/workspaces/${W}/tasks`,
    body: { title: 'x' },
  });
  await send('task add 1', {
    method: 'POST',
    path: T,
    body: {
      title: '  Checkout copy  ',
      description: 'the copy',
      note: 'first',
      createdBy: 'human',
    },
    headers: SESSION,
  });
  await send('task add 2', {
    method: 'POST',
    path: T,
    body: {
      title: 'Payment page',
      dependsOn: ['T-1'],
      externalRef: { kind: 'linear', id: 'ENG-1', url: 'https://linear.app/x/ENG-1' },
      projectId: 'proj-1',
      managerId: mgrId,
    },
  });
  await send('task add 3', {
    method: 'POST',
    path: T,
    body: { title: 'Third', boxJobId: 'job-1' },
  });
  await send('task list', { method: 'GET', path: T });
  await send('task list status', { method: 'GET', path: `${T}?status=todo` });
  await send('task list bad status', { method: 'GET', path: `${T}?status=nope` });
  await send('task list empty status', { method: 'GET', path: `${T}?status=` });
  await send('task list filters', {
    method: 'GET',
    path: `${T}?projectId=proj-1&managerId=${mgrId}&boxId=box-9`,
  });
  await send('task list unknown ws', { method: 'GET', path: `/workspaces/${W}/tasks` });
  await send('task get', { method: 'GET', path: `${T}/T-1` });
  await send('task get unknown', { method: 'GET', path: `${T}/T-99` });

  // update
  await badBodies('task update', 'POST', `${T}/T-1`);
  const updMessages: [string, Record<string, unknown>][] = [
    ['title blank', { title: ' ' }],
    ['title long', { title: 't'.repeat(301) }],
    ['description number', { description: 5 }],
    ['status bad', { status: 'nope' }],
    ['projectId number', { projectId: 5 }],
    ['dependsOn bad', { dependsOn: 'x' }],
    ['externalRef bad', { externalRef: 5 }],
    ['managerId bad', { managerId: 'x' }],
    ['nothing', {}],
    ['nothing but note', { note: 'why' }],
    ['note number', { title: 'x', note: 5 }],
    ['self dependency', { dependsOn: ['T-1'] }],
  ];
  for (const [what, over] of updMessages) {
    await send(`task update ${what}`, { method: 'POST', path: `${T}/T-1`, body: over });
  }
  await send('task update unknown', { method: 'POST', path: `${T}/T-99`, body: { title: 'x' } });
  await send('task update ok', {
    method: 'POST',
    path: `${T}/T-1`,
    body: { title: 'Checkout copy v2', status: 'blocked', projectId: null, note: 'blocked on api' },
    headers: SESSION,
  });
  await send('task update clear', {
    method: 'POST',
    path: `${T}/T-2`,
    body: { dependsOn: [], managerId: null },
  });

  // reorder
  await badBodies('task reorder', 'POST', `${T}/reorder`);
  await send('task reorder ids missing', { method: 'POST', path: `${T}/reorder`, body: {} });
  await send('task reorder ids bad', { method: 'POST', path: `${T}/reorder`, body: { ids: [1] } });
  await send('task reorder note bad', {
    method: 'POST',
    path: `${T}/reorder`,
    body: { ids: ['T-1'], note: 5 },
  });
  await send('task reorder partial', {
    method: 'POST',
    path: `${T}/reorder`,
    body: { ids: ['T-1'] },
  });
  await send('task reorder unknown ws', {
    method: 'POST',
    path: `/workspaces/${W}/tasks/reorder`,
    body: { ids: ['T-1'] },
  });
  await send('task reorder ok', {
    method: 'POST',
    path: `${T}/reorder`,
    body: { ids: ['T-3', 'T-1', 'T-2'], note: 'priorities' },
  });

  // bulk assign
  await badBodies('task assign', 'POST', `${T}/assign`);
  const assignMessages: [string, Record<string, unknown>][] = [
    ['ids missing', { boxId: 'box-1' }],
    ['ids bad', { ids: ['x'], boxId: 'box-1' }],
    ['boxId number', { ids: ['T-1'], boxId: 5 }],
    ['boxJobId number', { ids: ['T-1'], boxJobId: 5 }],
    ['no target', { ids: ['T-1'] }],
    ['both targets', { ids: ['T-1'], boxId: 'box-1', boxJobId: 'job-1' }],
    ['note bad', { ids: ['T-1'], boxId: 'box-1', note: 5 }],
    ['unknown task', { ids: ['T-99'], boxId: 'box-1' }],
    ['unknown box', { ids: ['T-1'], boxId: 'box-nope' }],
  ];
  for (const [what, b] of assignMessages) {
    await send(`task assign ${what}`, { method: 'POST', path: `${T}/assign`, body: b });
  }
  await send('task assign ok', {
    method: 'POST',
    path: `${T}/assign`,
    body: { ids: ['T-1', 'T-2'], boxId: 'box-1', note: 'one box' },
    headers: SESSION,
  });

  // single assign
  await badBodies('task assign one', 'POST', `${T}/T-3/assign`);
  await send('task assign one no target', { method: 'POST', path: `${T}/T-3/assign`, body: {} });
  await send('task assign one ids bad', {
    method: 'POST',
    path: `${T}/T-3/assign`,
    body: { ids: 'x', boxId: 'box-2' },
  });
  await send('task assign one unknown', {
    method: 'POST',
    path: `${T}/T-99/assign`,
    body: { boxId: 'box-2' },
  });
  await send('task assign one job', {
    method: 'POST',
    path: `${T}/T-3/assign`,
    body: { boxJobId: 'job-1' },
  });
  await send('task assign one box', {
    method: 'POST',
    path: `${T}/T-3/assign`,
    body: { boxId: 'box-2' },
  });

  // unassign, done
  await send('task unassign', { method: 'POST', path: `${T}/T-2/unassign` });
  await send('task unassign unknown', { method: 'POST', path: `${T}/T-99/unassign` });
  await send('task done', { method: 'POST', path: `${T}/T-1/done`, headers: SESSION });
  await send('task done unknown', { method: 'POST', path: `${T}/T-99/done` });
  await send('task done unknown ws', { method: 'POST', path: `/workspaces/${W}/tasks/T-1/done` });

  // ── GET /tasks ──
  await send('all tasks', { method: 'GET', path: '/tasks' });
  await send('all tasks bad status', { method: 'GET', path: '/tasks?status=nope' });
  await send('all tasks filters', {
    method: 'GET',
    path: `/tasks?workspaceId=${wsId}&status=in_progress&boxId=box-2`,
  });
  await send('all tasks project', { method: 'GET', path: '/tasks?projectId=proj-1' });
  await send('all tasks manager', { method: 'GET', path: `/tasks?managerId=${mgrId}` });
  await send('all tasks unknown ws', { method: 'GET', path: `/tasks?workspaceId=${W}` });

  // ── manager register ──
  const R = `/workspaces/${wsId}/managers/register`;
  await badBodies('register', 'POST', R);
  const reg = (over: Record<string, unknown>) => ({
    agent: 'codex',
    kind: 'tmux',
    host: 'other-pc',
    machineId: OTHER_MACHINE,
    cwd: '/home/dev/other',
    tmuxSession: 'agentbox-manager-0123456789abcdef',
    sessionId: S2,
    argv: ['codex'],
    ...over,
  });
  const regMessages: [string, Record<string, unknown>][] = [
    ['id bad', { id: 'x' }],
    ['agent unknown', { agent: 'nope' }],
    ['kind bad', { kind: 'screen' }],
    ['host missing', { host: '' }],
    ['host long', { host: 'h'.repeat(256) }],
    ['machineId bad', { machineId: 'x' }],
    ['cwd relative', { cwd: 'rel' }],
    ['tmuxSession bad', { tmuxSession: 'x' }],
    ['pty not object', { kind: 'pty', pty: 5 }],
    ['pty pid bad', { kind: 'pty', pty: { pid: 0 } }],
    ['pty socket bad', { kind: 'pty', pty: { pid: 1, socket: 'rel' } }],
    ['pty runId bad', { kind: 'pty', pty: { pid: 1, socket: '/s', runId: 'x' } }],
    [
      'pty pidStartedAt number',
      { kind: 'pty', pty: { pid: 1, socket: '/s', runId: RUN_ID, pidStartedAt: 5 } },
    ],
    ['pty missing', { kind: 'pty' }],
    ['sessionId number', { sessionId: 5 }],
    ['sessionId bad', { sessionId: '--x' }],
    ['argv bad', { argv: [1] }],
    ['argv too many', { argv: Array.from({ length: 33 }, () => 'a') }],
    ['argv too long', { argv: ['a'.repeat(513)] }],
  ];
  for (const [what, over] of regMessages) {
    await send(`register ${what}`, { method: 'POST', path: R, body: reg(over) });
  }
  await send('register unknown ws', {
    method: 'POST',
    path: `/workspaces/${W}/managers/register`,
    body: reg({}),
  });
  const remote = await send('register tmux', { method: 'POST', path: R, body: reg({}) });
  const remoteId = String(remote.id);
  await send('register pty', {
    method: 'POST',
    path: R,
    body: reg({
      kind: 'pty',
      tmuxSession: undefined,
      sessionId: S3,
      agent: 'claude',
      pty: { pid: 77, socket: '/tmp/agentbox-pty.sock', runId: RUN_ID, pidStartedAt: 'Mon Jan  1' },
    }),
  });

  // ── manager start ──
  const ST = `/workspaces/${wsId}/managers/start`;
  await badBodies('start', 'POST', ST);
  await send('start agent unknown', { method: 'POST', path: ST, body: { agent: 'nope' } });
  await send('start sessionId number', {
    method: 'POST',
    path: ST,
    body: { agent: 'claude', sessionId: 5 },
  });
  await send('start sessionId flag', {
    method: 'POST',
    path: ST,
    body: { agent: 'claude', sessionId: '--dangerously-skip-permissions' },
  });
  await send('start restart bad', {
    method: 'POST',
    path: ST,
    body: { agent: 'claude', restart: 'yes' },
  });
  await send('start unknown ws', {
    method: 'POST',
    path: `/workspaces/${W}/managers/start`,
    body: { agent: 'claude' },
  });
  await send('start held session elsewhere', {
    method: 'POST',
    path: ST,
    body: { agent: 'codex', sessionId: S2 },
  });
  await send('start running session', {
    method: 'POST',
    path: ST,
    body: { agent: 'claude', sessionId: S1 },
  });
  const started = await send('start ok', { method: 'POST', path: ST, body: { agent: 'opencode' } });
  const startedId = String(started.id);

  // ── manager reads ──
  await send('ws managers', { method: 'GET', path: `/workspaces/${wsId}/managers` });
  await send('ws managers unknown', { method: 'GET', path: `/workspaces/${W}/managers` });
  await send('managers list', { method: 'GET', path: '/managers' });
  await send('managers running', { method: 'GET', path: '/managers?status=running' });
  await send('managers stopped', {
    method: 'GET',
    path: `/managers?status=stopped&workspaceId=${wsId}`,
  });
  await send('managers bad status', { method: 'GET', path: '/managers?status=nope' });
  await send('managers unknown ws', { method: 'GET', path: `/managers?workspaceId=${W}` });
  await send('manager get', { method: 'GET', path: `/managers/${mgrId}` });
  await send('manager get unknown', { method: 'GET', path: `/managers/${M}` });

  // ── sessions ──
  await send('sessions', { method: 'GET', path: `/workspaces/${wsId}/managers/sessions` });
  await send('sessions codex', {
    method: 'GET',
    path: `/workspaces/${wsId}/managers/sessions?agent=codex`,
  });
  await send('sessions unsupported', {
    method: 'GET',
    path: `/workspaces/${wsId}/managers/sessions?agent=opencode`,
  });
  await send('sessions unknown ws', { method: 'GET', path: `/workspaces/${W}/managers/sessions` });

  // ── heartbeat ──
  const HB = `/managers/${remoteId}/heartbeat`;
  await badBodies('heartbeat', 'POST', HB);
  const hbMessages: [string, Record<string, unknown>][] = [
    ['status bad', { status: 'x' }],
    ['sessionId number', { sessionId: 5 }],
    ['sessionId bad', { sessionId: '--x' }],
    ['title number', { title: 5 }],
    ['title long', { title: 't'.repeat(201) }],
    ['turn string', { turn: 'x' }],
    ['turn zero', { turn: 0 }],
    ['prompt number', { prompt: 5 }],
    ['prompt long', { prompt: 'p'.repeat(501) }],
    ['ptyAttach not object', { ptyAttach: 5 }],
    ['ptyAttach command bad', { ptyAttach: { command: [1] } }],
    ['ptyAttach command empty', { ptyAttach: { command: [] } }],
    ['ptyAttach command long', { ptyAttach: { command: ['a'.repeat(513)] } }],
    ['ptyAttach socket bad', { ptyAttach: { command: ['a'], socket: 'rel' } }],
    ['ptyAttach protocol bad', { ptyAttach: { command: ['a'], socket: '/s', protocol: 0 } }],
    ['lastExit string', { lastExit: 'x' }],
    ['lastExit range', { lastExit: 300 }],
    ['background bad', { background: { id: '--' } }],
    ['background field bad', { background: { id: 'bg1', status: 5 } }],
    ['terminalSession bad', { terminalSession: 'x' }],
    ['tmuxSession bad', { tmuxSession: 'x' }],
  ];
  for (const [what, over] of hbMessages) {
    await send(`heartbeat ${what}`, {
      method: 'POST',
      path: HB,
      body: { status: 'running', ...over },
    });
  }
  await send('heartbeat unknown', {
    method: 'POST',
    path: `/managers/${M}/heartbeat`,
    body: { status: 'running' },
  });
  await send('heartbeat own host', {
    method: 'POST',
    path: `/managers/${mgrId}/heartbeat`,
    body: { status: 'running' },
  });
  await send('heartbeat ok', {
    method: 'POST',
    path: HB,
    body: {
      status: 'running',
      sessionId: S2,
      title: 'Plan the checkout',
      turn: 4,
      prompt: 'go on',
      lastExit: 0,
      background: { id: 'bg1', status: 'idle', state: 'working', name: 'mgr' },
      terminalSession: 'agentbox-manager-0123456789abcdef',
      ptyAttach: { command: ['/usr/bin/agentbox', 'manager', 'attach'], socket: '/s', protocol: 1 },
    },
  });

  // ── pin ──
  await badBodies('pin', 'POST', `/managers/${mgrId}/pin`);
  await send('pin not boolean', {
    method: 'POST',
    path: `/managers/${mgrId}/pin`,
    body: { pinned: 1 },
  });
  await send('pin unknown', { method: 'POST', path: `/managers/${M}/pin`, body: { pinned: true } });
  await send('pin wrong host', {
    method: 'POST',
    path: `/managers/${remoteId}/pin`,
    body: { pinned: true },
  });
  await send('pin ok', {
    method: 'POST',
    path: `/managers/${startedId}/pin`,
    body: { pinned: true },
  });

  // ── notes ──
  const NO = `/managers/${mgrId}/notes`;
  await badBodies('notes', 'POST', NO);
  await send('notes text missing', { method: 'POST', path: NO, body: {} });
  await send('notes text number', { method: 'POST', path: NO, body: { text: 5 } });
  await send('notes text long', { method: 'POST', path: NO, body: { text: 't'.repeat(2001) } });
  await send('notes text blank', { method: 'POST', path: NO, body: { text: '   ' } });
  await send('notes kind bad', { method: 'POST', path: NO, body: { text: 'x', kind: 'rant' } });
  await send('notes unknown', {
    method: 'POST',
    path: `/managers/${M}/notes`,
    body: { text: 'x' },
  });
  await send('notes ok', {
    method: 'POST',
    path: NO,
    body: { text: 'Split the checkout', kind: 'replan' },
    headers: SESSION,
  });

  // ── attach-box ──
  const AB = `/managers/${mgrId}/attach-box`;
  await badBodies('attach-box', 'POST', AB);
  await send('attach-box boxId number', { method: 'POST', path: AB, body: { boxId: 5 } });
  await send('attach-box boxJobId number', { method: 'POST', path: AB, body: { boxJobId: 5 } });
  await send('attach-box none', { method: 'POST', path: AB, body: {} });
  await send('attach-box both', { method: 'POST', path: AB, body: { boxId: 'a', boxJobId: 'b' } });
  await send('attach-box unknown', {
    method: 'POST',
    path: `/managers/${M}/attach-box`,
    body: { boxId: 'box-2' },
  });
  await send('attach-box ok', { method: 'POST', path: AB, body: { boxId: 'box-2' } });
  await send('attach-box job', { method: 'POST', path: AB, body: { boxJobId: 'job-1' } });

  // ── message ──
  const MS = `/managers/${mgrId}/message`;
  await badBodies('message', 'POST', MS);
  const msgMessages: [string, Record<string, unknown>][] = [
    ['text missing', {}],
    ['text long', { text: 't'.repeat(2001) }],
    ['prNumber bad', { text: 'x', prNumber: 0 }],
    ['repo bad', { text: 'x', prNumber: 1, repo: 'nope' }],
    ['repo without pr', { text: 'x', repo: 'acme/app' }],
  ];
  for (const [what, b] of msgMessages) {
    await send(`message ${what}`, { method: 'POST', path: MS, body: b });
  }
  await send('message unknown', {
    method: 'POST',
    path: `/managers/${M}/message`,
    body: { text: 'x' },
  });
  await send('message wrong host', {
    method: 'POST',
    path: `/managers/${remoteId}/message`,
    body: { text: 'Approve' },
  });
  await send('message pane', {
    method: 'POST',
    path: MS,
    body: { text: 'Approve it', prNumber: 12, repo: 'acme/app' },
  });
  await send('message session', {
    method: 'POST',
    path: `/managers/${startedId}/message`,
    body: { text: 'hello' },
  });

  // ── process ops ──
  for (const op of ['resume', 'stop', 'attach'] as const) {
    await send(`${op} unknown`, { method: 'POST', path: `/managers/${M}/${op}` });
    await send(`${op} wrong host`, { method: 'POST', path: `/managers/${remoteId}/${op}` });
    await send(`${op} detected`, { method: 'POST', path: `/managers/${mgrId}/${op}` });
  }
  await send('stop started', { method: 'POST', path: `/managers/${startedId}/stop` });
  await send('stop started again', { method: 'POST', path: `/managers/${startedId}/stop` });
  await send('resume started', { method: 'POST', path: `/managers/${startedId}/resume` });

  // ── timeline ──
  const TL = `/workspaces/${wsId}/timeline`;
  await send('timeline', { method: 'GET', path: `${TL}?sync=0` });
  await send('timeline synced', { method: 'GET', path: TL });
  await send('timeline limit', { method: 'GET', path: `${TL}?sync=0&limit=2` });
  await send('timeline limit 0', { method: 'GET', path: `${TL}?limit=0` });
  await send('timeline limit 501', { method: 'GET', path: `${TL}?limit=501` });
  await send('timeline limit abc', { method: 'GET', path: `${TL}?limit=abc` });
  await send('timeline before bad', { method: 'GET', path: `${TL}?before=yesterday` });
  await send('timeline since bad', { method: 'GET', path: `${TL}?since=nope` });
  await send('timeline since', { method: 'GET', path: `${TL}?sync=0&since=2000-01-01T00:00:00Z` });
  await send('timeline before', {
    method: 'GET',
    path: `${TL}?sync=0&before=2000-01-01T00:00:00Z`,
  });
  await send('timeline manager', { method: 'GET', path: `${TL}?sync=0&managerId=${mgrId}` });
  await send('timeline unknown', { method: 'GET', path: `/workspaces/${W}/timeline` });

  const EV = `${TL}/events`;
  await badBodies('event', 'POST', EV);
  const evMessages: [string, Record<string, unknown>][] = [
    ['type bad', { type: 'nope' }],
    ['actor bad', { actor: 'github' }],
    ['managerId number', { managerId: 5 }],
    ['text number', { text: 5 }],
    ['turn string', { turn: 'x' }],
    ['at bad', { at: 'nope' }],
    ['at number', { at: 5 }],
    ['noteKind number', { noteKind: 5 }],
    ['noteKind bad', { noteKind: 'rant' }],
    ['boxRunning bad', { boxRunning: 'yes' }],
    ['taskIds bad', { taskIds: [1] }],
    ['pr not object', { pr: 5 }],
    ['pr no number', { pr: { repo: 'acme/app' } }],
    ['pr title number', { pr: { repo: 'acme/app', number: 1, title: 5 } }],
    ['pr additions string', { pr: { repo: 'acme/app', number: 1, additions: 'x' } }],
    ['pr checks number', { pr: { repo: 'acme/app', number: 1, checks: 5 } }],
    ['pr autoMerge string', { pr: { repo: 'acme/app', number: 1, autoMerge: 'x' } }],
    ['task not object', { task: 5 }],
    ['task id bad', { task: { id: 'x' } }],
    ['task title missing', { task: { id: 'T-1' } }],
    ['task from bad', { task: { id: 'T-1', title: 't', from: 'x' } }],
  ];
  for (const [what, over] of evMessages) {
    await send(`event ${what}`, {
      method: 'POST',
      path: EV,
      body: { type: 'box.ready', actor: 'hub', ...over },
    });
  }
  await send('event unknown ws', {
    method: 'POST',
    path: `/workspaces/${W}/timeline/events`,
    body: { type: 'box.ready', actor: 'hub' },
  });
  const event = {
    type: 'pr.opened',
    actor: 'hub',
    key: 'pr:acme/app#7',
    // A forward's own time is honoured (and normalized to UTC). Recent, so the
    // log's retention never compacts it away before the dedupe below.
    at: new Date(Date.now() - 60_000).toISOString().replace('Z', '+00:00'),
    boxId: 'box-1',
    boxName: 'smoke',
    branch: 'feat/x',
    text: 't'.repeat(2100),
    pr: {
      repo: 'acme/app',
      number: 7,
      title: 'Checkout',
      url: 'https://github.com/acme/app/pull/7',
      head: 'feat/x',
      additions: 3,
      deletions: 1,
      checks: 'pass',
      autoMerge: false,
    },
    task: { id: 'T-1', title: 'Checkout copy', from: 'todo', to: 'done' },
    taskIds: ['T-1'],
    boxRunning: true,
    ignored: 'dropped',
  };
  await send('event append', { method: 'POST', path: EV, body: event });
  await send('event deduped', { method: 'POST', path: EV, body: event });
  await send('timeline after events', { method: 'GET', path: `${TL}?sync=0` });

  // ── deletes ──
  await send('task delete unknown', { method: 'DELETE', path: `${T}/T-99` });
  await send('task delete', { method: 'DELETE', path: `${T}/T-2`, headers: SESSION });
  await send('task delete unknown ws', { method: 'DELETE', path: `/workspaces/${W}/tasks/T-1` });
  await send('manager delete running', { method: 'DELETE', path: `/managers/${mgrId}` });
  await send('manager delete force', { method: 'DELETE', path: `/managers/${mgrId}?force=1` });
  await send('manager delete unknown', { method: 'DELETE', path: `/managers/${M}?force=true` });
  await send('manager delete stopped', { method: 'DELETE', path: `/managers/${startedId}` });
  await send('ws delete running', { method: 'DELETE', path: `/workspaces/${wsId}` });
  await send('ws delete force', { method: 'DELETE', path: `/workspaces/${wsId}?force=1` });
  await send('ws delete unknown', { method: 'DELETE', path: `/workspaces/${W}` });
  await send('ws list after', { method: 'GET', path: '/workspaces' });

  // ── the live agent registry: plugin agents allowed, service agents refused ──
  globalThis.__AGENTBOX_HUB_SYSTEM = {
    agents: () => [
      { id: 'claude', label: 'Claude', installed: true, surface: 'tui' },
      { id: 'plug', label: 'Plug', installed: false, surface: 'tui' },
      { id: 'openclaw', label: 'OpenClaw', installed: true, surface: 'service' },
    ],
  } as unknown as typeof globalThis.__AGENTBOX_HUB_SYSTEM;
  const ws2 = await send('registry ws add', {
    method: 'POST',
    path: '/workspaces',
    body: wsAdd({ root: root2, projects: [], name: 'second' }),
  });
  const ws2Id = String(ws2.id);
  await send('registry detect service', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ agent: 'openclaw', cwd: root2, sessionId: S3 }),
  });
  await send('registry detect codex', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ agent: 'codex', cwd: root2, sessionId: S3 }),
  });
  await send('registry detect plugin', {
    method: 'POST',
    path: '/managers/detect',
    body: det({ agent: 'plug', cwd: root2, sessionId: S3, pid: undefined }),
  });
  await send('registry start service', {
    method: 'POST',
    path: `/workspaces/${ws2Id}/managers/start`,
    body: { agent: 'openclaw' },
  });
  await send('registry start not installed', {
    method: 'POST',
    path: `/workspaces/${ws2Id}/managers/start`,
    body: { agent: 'plug' },
  });
  await send('registry register service', {
    method: 'POST',
    path: `/workspaces/${ws2Id}/managers/register`,
    body: reg({ agent: 'openclaw' }),
  });
  await send('registry register plugin', {
    method: 'POST',
    path: `/workspaces/${ws2Id}/managers/register`,
    body: reg({ agent: 'plug', sessionId: undefined }),
  });
  return out;
}

describe('/api/v1 workspaces, managers and tasks golden responses', () => {
  beforeEach(async () => {
    await rm(join(assertTempHome(), '.agentbox'), { recursive: true, force: true });
    globalThis.__AGENTBOX_HUB_SYSTEM = undefined;
  });
  afterEach(() => {
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_SYSTEM = undefined;
    configureTimelineSink(null);
  });

  it('answer exactly what the recorded fixture says', async () => {
    const got = await scenario();
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 2) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got).toEqual(want);
    // Key order too: clients compare raw bodies, and zod emits keys in schema order.
    expect(JSON.stringify(got)).toBe(JSON.stringify(want));
  }, 60_000);
});
