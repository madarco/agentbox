// Golden responses of the approvals and activity routes (GET /approvals,
// POST /approvals/{id}/answer, GET /activity): status, body and error envelope
// for every success and error path, recorded from the hand-written routes
// before they moved onto the oRPC contract. The fixture is the proof the move
// changed nothing on the wire; regenerate it only on a deliberate change
// (`UPDATE_GOLDEN=1 pnpm vitest run test/approvals-routes-golden.test.ts`).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PendingPrompts,
  SqliteActivityStore,
  type ActivityEvent,
  type ActivityStore,
  type PendingApproval,
  type PromptAskEvent,
  type PromptResolution,
} from '@agentbox/relay';
import type { HubBackend } from '../lib/boxes/backend-types';
import type { Approval } from '../lib/boxes/types';
import { dispatchApprovals } from './_approvals-dispatch';

// The list reads through lib/boxes/source.ts, a server-only module Next provides.
vi.mock('server-only', () => ({}));

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'approvals-routes.golden.json',
);
const NOW = Date.parse('2026-11-30T12:00:00.000Z');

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

function mapApproval(p: PendingApproval): Approval {
  return {
    id: p.id,
    boxId: p.boxId,
    kind: p.ev.kind,
    message: p.ev.message,
    detail: p.ev.detail,
    command: p.ev.context?.command,
    cwd: p.ev.context?.cwd,
    argv: p.ev.context?.argv,
    defaultAnswer: p.ev.defaultAnswer ?? 'n',
    createdAt: Date.parse(p.createdAt) || Date.now(),
    ...(p.ev.url !== undefined ? { url: p.ev.url } : {}),
    ...(p.ev.autoOpen === true ? { autoOpen: true } : {}),
  };
}

/** The approvals slice of the in-process backend, over a real prompt mailbox. */
function approvalsBackend(prompts: PendingPrompts): HubBackend {
  const backend: Partial<HubBackend> = {
    getData: () =>
      Promise.resolve({
        user: { login: 'u', name: 'u' },
        projects: [],
        workspaces: [],
        boxes: [],
        approvals: prompts.all().map(mapApproval),
        providers: [],
        controlPlane: null,
      }),
    answerApproval(id, answer, cancelled, openedByClient) {
      if (!prompts.boxFor(id)) return Promise.resolve({ ok: false, error: 'no pending approval' });
      if (!prompts.resolve(id, answer, cancelled, openedByClient)) {
        return Promise.resolve({ ok: false, error: 'no pending approval' });
      }
      return Promise.resolve({ ok: true });
    },
  };
  return backend as HubBackend;
}

function ev(id: string, over: Partial<PromptAskEvent> = {}): PromptAskEvent {
  return { id, kind: 'confirm', message: `approve ${id}?`, ...over };
}

function activityEvent(id: string, at: string, over: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id, type: 'box.paused', at, source: 'live', boxId: 'box1', ...over };
}

async function scenario(): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const send = async (label: string, c: Call): Promise<void> => {
    const headers = new Headers(c.headers);
    headers.set('x-agentbox-actor', 'session');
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
    const res = await dispatchApprovals(req);
    const text = await res.text();
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      body: text === '' ? null : (JSON.parse(text) as unknown),
    });
  };
  const answer = (label: string, id: string, c: Omit<Call, 'method' | 'path'>) =>
    send(label, { method: 'POST', path: `/approvals/${id}/answer`, ...c });

  // ── approvals ──
  // No in-process backend and no Postgres source: the list is empty, the answer 503s
  // before it looks at the body.
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  await send('no backend', { method: 'GET', path: '/approvals' });
  await answer('no backend', 'p1', { rawBody: 'nope' });
  await answer('no backend', 'p1', { body: { answer: 'y' } });

  const prompts = new PendingPrompts();
  const settled: Record<string, PromptResolution> = {};
  const ask = (boxId: string, e: PromptAskEvent): void => {
    void prompts.add(boxId, e).then((r) => {
      settled[e.id] = r;
    });
  };
  ask('box1', ev('p1', { detail: 'git push origin main', defaultAnswer: 'y' }));
  ask(
    'box1',
    ev('p2', {
      context: { command: 'git push', cwd: '/workspace', argv: ['git', 'push'] },
    }),
  );
  ask(
    'box2',
    ev('p3', { kind: 'open-link', message: 'open a link', url: 'https://example.com/pr/1' }),
  );
  ask(
    'box2',
    ev('p4', {
      kind: 'open-link',
      message: 'open a link',
      url: 'https://example.com/pr/2',
      autoOpen: true,
    }),
  );
  ask('box3', ev('p5', { kind: 'select', message: 'pick one' }));
  globalThis.__AGENTBOX_HUB_BACKEND = approvalsBackend(prompts);

  await send('list', { method: 'GET', path: '/approvals' });
  await send('list ignores a query', { method: 'GET', path: '/approvals?box=box1' });

  await answer('unparseable body', 'p1', { rawBody: 'nope' });
  await answer('empty body', 'p1', { rawBody: '' });
  await answer('array body', 'p1', { body: [] });
  await answer('null body', 'p1', { rawBody: 'null' });
  await answer('string body', 'p1', { body: 'y' });
  await answer('number body', 'p1', { body: 5 });
  await answer('missing answer', 'p1', { body: {} });
  await answer('wrong answer', 'p1', { body: { answer: 'yes' } });
  await answer('answer not a string', 'p1', { body: { answer: 1 } });
  await answer('openedByClient not a boolean', 'p1', {
    body: { answer: 'y', openedByClient: 'yes' },
  });
  await answer('cancelled not a boolean', 'p1', { body: { answer: 'y', cancelled: 1 } });
  await answer('both flags wrong', 'p1', {
    body: { answer: 'y', cancelled: 1, openedByClient: 1 },
  });
  await answer('answer wrong and a flag wrong', 'p1', {
    body: { answer: 'maybe', cancelled: 'no' },
  });
  await answer('unknown id', 'nope', { body: { answer: 'y' } });
  await answer('encoded id', 'a%20b', { body: { answer: 'y' } });
  await answer('approve', 'p1', { body: { answer: 'y', extra: 1 } });
  await answer('approve again', 'p1', { body: { answer: 'y' } });
  await answer('deny with cancelled false', 'p2', {
    body: { answer: 'n', cancelled: false, openedByClient: false },
  });
  await answer('claim a link, text/plain', 'p3', {
    rawBody: JSON.stringify({ answer: 'y', openedByClient: true }),
    headers: { 'content-type': 'text/plain' },
  });
  await answer('dismiss', 'p4', { body: { answer: 'n', cancelled: true } });
  await send('list after answers', { method: 'GET', path: '/approvals' });
  await new Promise((r) => setTimeout(r, 0));
  out.push({ call: 'resolutions', status: 0, body: settled });

  // ── activity ──
  globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
  await send('no ledger', { method: 'GET', path: '/activity' });
  await send('no ledger, bad query', { method: 'GET', path: '/activity?limit=0' });

  const store = new SqliteActivityStore(':memory:');
  await store.migrate();
  await store.append([
    activityEvent('a1', '2026-11-20T10:00:00.000Z', {
      type: 'box.created',
      boxName: 'smoke',
      provider: 'docker',
      agent: 'claude',
      account: 'claude/work',
      repoUrl: 'git@github.com:acme/storefront.git',
      projectKey: 'github.com/acme/storefront',
      workspaceId: 'w1',
      managerId: 'm1',
      jobId: 'j1',
      actor: 'human',
      size: 'cx23',
      location: 'nbg1',
      landedLocation: 'nbg1',
    }),
    activityEvent('a2', '2026-11-20T10:05:00.000Z', {
      type: 'box.ready',
      durationMs: 1234,
      steps: [
        { step: 'provision', ms: 1000, ok: true },
        { step: 'register', ms: 234, ok: true },
      ],
    }),
    activityEvent('a3', '2026-11-25T09:00:00.000Z', {
      type: 'git.push',
      branch: 'agentbox/smoke',
      commits: 3,
      filesChanged: 4,
      additions: 50,
      deletions: 2,
      hostOnly: false,
    }),
    activityEvent('a4', '2026-11-26T09:00:00.000Z', {
      type: 'pr.opened',
      pr: { repo: 'acme/storefront', number: 7, url: 'https://github.com/acme/storefront/pull/7' },
      actor: 'github',
    }),
    activityEvent('a5', '2026-11-27T09:00:00.000Z', {
      type: 'pr.merged',
      pr: { repo: 'acme/storefront', number: 7 },
      source: 'backfill',
    }),
    activityEvent('a6', '2026-11-28T09:00:00.000Z', {
      type: 'box.op-failed',
      op: 'pause',
      errorCategory: 'network',
      boxId: 'box2',
    }),
    activityEvent('a7', '2026-11-29T09:00:00.000Z', { type: 'box.resumed', boxId: 'box2' }),
    activityEvent('a8', '2026-11-30T11:00:00.000Z', { hostOnly: true, type: 'git.push' }),
  ]);
  globalThis.__AGENTBOX_HUB_ACTIVITY = store;

  await send('all', { method: 'GET', path: '/activity' });
  await send('since iso', { method: 'GET', path: '/activity?since=2026-11-26' });
  await send('since and until', {
    method: 'GET',
    path: '/activity?since=2026-11-25T00:00:00Z&until=2026-11-28T09:00:00.000Z',
  });
  await send('since duration', { method: 'GET', path: '/activity?since=3d' });
  await send('until duration', { method: 'GET', path: '/activity?until=2d' });
  await send('blank since', { method: 'GET', path: '/activity?since=%20&until=' });
  await send('bad since', { method: 'GET', path: '/activity?since=7' });
  await send('bad until', { method: 'GET', path: '/activity?until=yesterday' });
  await send('types', { method: 'GET', path: '/activity?type=box.created,%20git.push,,' });
  await send('unknown type', { method: 'GET', path: '/activity?type=box.paused,box.exploded' });
  await send('repeated type', { method: 'GET', path: '/activity?type=git.push&type=pr.opened' });
  await send('box', { method: 'GET', path: '/activity?box=box2' });
  await send('blank box', { method: 'GET', path: '/activity?box=%20' });
  await send('order desc, limit 2', { method: 'GET', path: '/activity?order=desc&limit=2' });
  await send('order asc, limit 2', { method: 'GET', path: '/activity?order=asc&limit=2' });
  await send('order padded', { method: 'GET', path: '/activity?order=%20desc%20&limit=1' });
  await send('bad order', { method: 'GET', path: '/activity?order=up' });
  await send('limit 0', { method: 'GET', path: '/activity?limit=0' });
  await send('limit too big', { method: 'GET', path: '/activity?limit=50001' });
  await send('limit max', { method: 'GET', path: '/activity?limit=50000' });
  await send('limit not a number', { method: 'GET', path: '/activity?limit=ten' });
  await send('limit fractional', { method: 'GET', path: '/activity?limit=1.5' });
  await send('limit blank', { method: 'GET', path: '/activity?limit=' });
  await send('limit negative', { method: 'GET', path: '/activity?limit=-1' });
  await send('two errors: since first', { method: 'GET', path: '/activity?since=x&order=up' });
  await send('two errors: type before order', {
    method: 'GET',
    path: '/activity?order=up&type=nope',
  });
  await send('two errors: order before limit', {
    method: 'GET',
    path: '/activity?limit=0&order=up',
  });
  await send('unknown param', { method: 'GET', path: '/activity?foo=bar&limit=1' });

  globalThis.__AGENTBOX_HUB_ACTIVITY = {
    ...store,
    list: () => Promise.reject(new Error('pg down')),
  } as ActivityStore;
  await send('failing ledger', { method: 'GET', path: '/activity' });
  return out;
}

describe('/api/v1/approvals and /api/v1/activity golden responses', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    delete process.env.POSTGRES_URL;
    delete process.env.RELAY_STORE_URL;
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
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
  });
});
