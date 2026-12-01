import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Next's `server-only` marker is not installed outside the Next build.
vi.mock('server-only', () => ({}));

const { handleRest, handleRpc } = await import('../lib/orpc-handlers');
const { redactHubStateForRole } = await import('../lib/box-redaction');

// A repo URL can carry a token (`https://user:token@host/...`). Below admin it
// loses the userinfo at every exit, REST and RPC alike; an admin, a device, the
// API key and a local hub get today's bytes.

const SECRET = 'ghp_SECRET123';
const URL_WITH_TOKEN = `https://user:${SECRET}@github.com/o/r.git`;
const CLEAN = 'https://github.com/o/r.git';

const workspace = {
  id: 'ws1',
  name: 'ws',
  projects: [{ id: 'p1', name: 'r', repoUrl: URL_WITH_TOKEN }],
  hosts: {},
  projectIds: ['p1'],
  taskCounts: { open: 0, done: 0 },
  managers: { running: 0, total: 0 },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};
const project = { id: 'p1', name: 'r', originUrl: URL_WITH_TOKEN };

beforeEach(() => {
  globalThis.__AGENTBOX_HUB_BACKEND = {
    getData: async () => ({
      user: { login: 'u', name: 'u' },
      projects: [project],
      workspaces: [workspace],
      boxes: [],
      approvals: [],
      providers: [],
      controlPlane: null,
    }),
    listWorkspaces: async () => [workspace],
    getWorkspace: async () => workspace,
    hostSessionsView: async () => ({
      enabled: true,
      projects: [{ folder: '/w/r', repoUrl: URL_WITH_TOKEN, mode: 'allow', allowed: true }],
    }),
  } as unknown as typeof globalThis.__AGENTBOX_HUB_BACKEND;
  const session = {
    key: 'k',
    sessionId: 's',
    agent: 'claude',
    boxId: 'b',
    boxName: 'b',
    provider: 'docker',
    hostId: null,
    projectRepoUrl: URL_WITH_TOKEN,
    account: null,
    parentSessionId: null,
    title: null,
    firstTs: null,
    lastTs: null,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  globalThis.__AGENTBOX_HUB_HISTORY = {
    listSessions: async () => [session],
    resolveSession: async () => ({ ok: true, key: 'k' }),
    sessionDetail: async () => ({
      session,
      files: [],
      turns: 0,
      tools: [],
      firstPrompt: null,
      lastReply: null,
    }),
  } as unknown as typeof globalThis.__AGENTBOX_HUB_HISTORY;
  globalThis.__AGENTBOX_HUB_ACTIVITY = {
    list: async () => [
      {
        id: 'e1',
        type: 'box.created',
        at: '2026-12-01T00:00:00.000Z',
        source: 'live',
        repoUrl: URL_WITH_TOKEN,
      },
    ],
  } as unknown as typeof globalThis.__AGENTBOX_HUB_ACTIVITY;
});
afterEach(() => {
  delete globalThis.__AGENTBOX_HUB_BACKEND;
  delete globalThis.__AGENTBOX_HUB_ACTIVITY;
  delete globalThis.__AGENTBOX_HUB_HISTORY;
});

function headers(actor: string, role?: string): Record<string, string> {
  return {
    'x-agentbox-actor': actor,
    ...(role ? { 'x-agentbox-organization': 'org_default', 'x-agentbox-role': role } : {}),
  };
}

async function rest(path: string, actor: string, role?: string): Promise<string> {
  const res = await handleRest(
    new Request(`http://hub.test/api/v1${path}`, { headers: headers(actor, role) }),
  );
  expect(res.status, path).toBe(200);
  return res.text();
}

async function rpc(proc: string, actor: string, role?: string): Promise<string> {
  const res = await handleRpc(
    new Request(`http://hub.test/api/rpc/${proc}`, {
      method: 'POST',
      headers: { ...headers(actor, role), 'content-type': 'application/json' },
      body: JSON.stringify({
        json:
          proc === 'workspaces/get'
            ? { params: { id: 'ws1' } }
            : proc === 'history/session'
              ? { ref: 's' }
              : {},
      }),
    }),
  );
  expect(res.status, proc).toBe(200);
  return res.text();
}

const REST_PATHS = [
  '/projects',
  '/workspaces',
  '/workspaces/ws1',
  '/history/host',
  '/history/sessions',
  '/history/sessions/s',
  '/activity',
];
const RPC_PROCS = [
  'projects/list',
  'workspaces/list',
  'workspaces/get',
  'history/host',
  'history/sessions',
  'history/session',
  'activity/list',
];

describe('repo URLs below admin', () => {
  it('a member gets them without userinfo over REST', async () => {
    for (const path of REST_PATHS) {
      const body = await rest(path, 'session', 'member');
      expect(body, path).not.toContain(SECRET);
      expect(body, path).toContain('github.com/o/r.git');
    }
  });

  it('a member gets them without userinfo over RPC', async () => {
    for (const proc of RPC_PROCS) {
      const body = await rpc(proc, 'session', 'member');
      expect(body, proc).not.toContain(SECRET);
    }
  });

  it("an admin, a device, the API key and a local hub keep today's bytes", async () => {
    const callers: Array<[string, string?]> = [
      ['session', 'admin'],
      ['device:d1'],
      ['api-key'],
      ['hub-token'],
    ];
    for (const [actor, role] of callers) {
      for (const path of REST_PATHS) {
        expect(await rest(path, actor, role), `${actor} ${path}`).toContain(SECRET);
      }
    }
  });
});

describe('the dashboard page state', () => {
  const state = {
    boxes: [{ id: 'b1', originUrl: URL_WITH_TOKEN }],
    projects: [project],
    workspaces: [workspace],
  } as unknown as Parameters<typeof redactHubStateForRole>[0];

  it('strips boxes, projects and workspaces for a member', () => {
    const r = redactHubStateForRole(state, 'member');
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(r.projects[0]!.originUrl).toBe(CLEAN);
    expect(r.workspaces[0]!.projects[0]!.repoUrl).toBe(CLEAN);
    expect(r.boxes[0]!.originUrl).toBe(CLEAN);
  });

  it('leaves it untouched for an admin and an owner', () => {
    expect(redactHubStateForRole(state, 'admin')).toBe(state);
    expect(redactHubStateForRole(state, 'owner')).toBe(state);
  });
});
