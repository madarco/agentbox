// Golden responses of the /api/v1/history and /api/v1/usage routes: status,
// body and error envelope for every success and error path, recorded from the
// hand-written routes before they moved onto the oRPC contract. The fixture is
// the proof the move changed nothing on the wire; regenerate it only on a
// deliberate change (`UPDATE_GOLDEN=1 pnpm vitest run test/history-routes-golden.test.ts`).
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { HubBackend } from '../lib/boxes/backend-types';
import { createMemoryService } from '../app/(history)/lib/history-memory';
import { ContributionStore } from '../app/(usage)/lib/usage-contrib';
import { clearUsageStatsCache } from '../app/(usage)/lib/usage-stats';
import { openSqliteMemoryRepo } from '../lib/history-sqlite';
import { dispatchHistory } from './_history-dispatch';

// The host route reaches the backend accessor, which a Next build keeps server-side.
vi.mock('server-only', () => ({}));
import { historyService, registerTestClaude, transcriptFrames } from './_history-fixture';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'history-routes.golden.json',
);
const NOW = Date.UTC(2026, 10, 22, 12);
const SESSION_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const SESSION_B = 'aaaaaaaa-9999-2222-3333-444444444444';
const SESSION_C = 'cccccccc-1111-2222-3333-444444444444';
const DEVICE = '0123456789abcdef0123456789abcdef';

interface Call {
  method: string;
  path: string;
  actor?: string;
  device?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  call: string;
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

/** The headers a test can tell apart (the rest are the runtime's). */
const KEPT_HEADERS = ['content-type', 'retry-after', 'x-agentbox-history-path', 'content-length'];

async function scenario(tmp: string): Promise<Recorded[]> {
  const out: Recorded[] = [];
  const send = async (label: string, c: Call): Promise<unknown> => {
    const headers = new Headers(c.headers);
    if (c.actor) headers.set('x-agentbox-actor', c.actor);
    if (c.device) {
      headers.set('x-agentbox-actor', `device:${c.device}`);
      headers.set('x-agentbox-device-id', c.device);
    }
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
    const res = await dispatchHistory(req);
    const text = await res.text();
    const json = res.headers.get('content-type')?.includes('application/json');
    const parsed: unknown = text === '' ? null : json ? JSON.parse(text) : text;
    const kept: Record<string, string> = {};
    for (const h of KEPT_HEADERS) {
      const v = res.headers.get(h);
      // A JSON body's length follows from the body itself.
      if (v !== null && !(h === 'content-length' && json)) kept[h] = v;
    }
    out.push({
      call: `${label}: ${c.method} ${c.path}`,
      status: res.status,
      ...(Object.keys(kept).length ? { headers: kept } : {}),
      body: parsed,
    });
    return parsed;
  };

  // Nothing enabled (a hub without history, memory, a backend, contributions or a pusher).
  globalThis.__AGENTBOX_HUB_HISTORY = undefined;
  globalThis.__AGENTBOX_HUB_MEMORY = undefined;
  globalThis.__AGENTBOX_HUB_BACKEND = undefined;
  globalThis.__AGENTBOX_HUB_ACTIVITY = undefined;
  globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS = undefined;
  globalThis.__AGENTBOX_HUB_USAGE_PUSHER = undefined;
  for (const path of [
    '/history/sessions',
    '/history/sessions/x',
    '/history/sessions/x/turns',
    '/history/sessions/x/raw',
    '/history/search?q=hi',
    '/history/memory?repo=github.com/o/r',
    '/history/memory/file?repo=github.com/o/r&path=a.md',
    '/history/memory/versions?repo=github.com/o/r&path=a.md',
    '/history/memory/repos',
    '/history/host',
    '/usage',
    '/usage/stats',
    '/usage/contributions',
  ]) {
    await send('unavailable', { method: 'GET', path, actor: 'session' });
  }
  await send('unavailable', { method: 'POST', path: '/history/chunks', rawBody: 'nope' });
  await send('unavailable', {
    method: 'PUT',
    path: '/history/host',
    actor: 'session',
    body: { enabled: true },
  });
  await send('unavailable as device', {
    method: 'PUT',
    path: '/history/host',
    device: DEVICE,
    body: { enabled: true },
  });
  await send('unavailable', { method: 'POST', path: '/usage/contributions', body: {} });
  await send('unavailable', { method: 'POST', path: '/usage/contributions/sync' });
  await send('unavailable', { method: 'POST', path: '/usage/share', body: { preview: true } });

  // History on.
  const { svc } = await historyService(() => Date.now());
  globalThis.__AGENTBOX_HUB_HISTORY = svc;

  // POST /history/chunks
  await send('chunks bad json', { method: 'POST', path: '/history/chunks', rawBody: '{nope' });
  await send('chunks empty', { method: 'POST', path: '/history/chunks', rawBody: '' });
  await send('chunks null', { method: 'POST', path: '/history/chunks', body: null });
  await send('chunks array', { method: 'POST', path: '/history/chunks', body: [1] });
  await send('chunks no origin', {
    method: 'POST',
    path: '/history/chunks',
    body: { agent: 'claude', path: 'a.jsonl', offset: 0, sha256Prefix: '', sha256: 'x', data: '' },
  });
  await send('chunks too large', {
    method: 'POST',
    path: '/history/chunks',
    rawBody: `"${'x'.repeat(12 * 1024 * 1024 + 1)}"`,
  });
  const boxOrigin = {
    boxId: 'box-1',
    boxName: 'smoke',
    provider: 'docker',
    projectRepoUrl: 'git@github.com:o/r.git',
  };
  for (const [i, f] of transcriptFrames(boxOrigin, SESSION_A, '2026-11-21').entries()) {
    await send(`chunks box frame ${String(i)}`, {
      method: 'POST',
      path: '/history/chunks',
      body: f,
    });
  }
  const [first] = transcriptFrames(boxOrigin, SESSION_A, '2026-11-21');
  await send('chunks offset mismatch', { method: 'POST', path: '/history/chunks', body: first });
  for (const f of transcriptFrames(
    { boxId: 'box-2', boxName: 'other', provider: 'hetzner' },
    SESSION_B,
    '2026-11-20',
  )) {
    await send('chunks box-2', { method: 'POST', path: '/history/chunks', body: f });
  }
  await send('chunks host without host id', {
    method: 'POST',
    path: '/history/chunks',
    body: { ...transcriptFrames({ kind: 'host' } as never, SESSION_C, '2026-11-22')[0] },
  });
  for (const f of transcriptFrames(
    { kind: 'host', hostId: 'claimed-by-frame' } as never,
    SESSION_C,
    '2026-11-22',
  )) {
    await send('chunks host as device', {
      method: 'POST',
      path: '/history/chunks',
      device: DEVICE,
      body: f,
    });
  }

  // GET /history/sessions
  await send('sessions', { method: 'GET', path: '/history/sessions' });
  await send('sessions bad limit', { method: 'GET', path: '/history/sessions?limit=0' });
  await send('sessions limit word', { method: 'GET', path: '/history/sessions?limit=abc' });
  await send('sessions bad since', { method: 'GET', path: '/history/sessions?since=yesterday' });
  await send('sessions filtered', {
    method: 'GET',
    path: '/history/sessions?agent=claude&box=smoke&project=o/r&since=2026-11-01T00:00:00Z&limit=5',
  });
  await send('sessions by host', { method: 'GET', path: `/history/sessions?host=${DEVICE}` });
  await send('sessions q', { method: 'GET', path: '/history/sessions?q=please' });
  await send('sessions empty params', {
    method: 'GET',
    path: '/history/sessions?agent=&box=%20&limit=',
  });

  // GET /history/sessions/{ref}
  await send('session by id', { method: 'GET', path: `/history/sessions/${SESSION_A}` });
  await send('session by key', { method: 'GET', path: `/history/sessions/claude:${SESSION_A}` });
  await send('session by prefix', { method: 'GET', path: '/history/sessions/cccccccc' });
  await send('session ambiguous', { method: 'GET', path: '/history/sessions/aaaaaaaa' });
  await send('session short', { method: 'GET', path: '/history/sessions/aaaa' });
  await send('session unknown', { method: 'GET', path: '/history/sessions/nope-nope-nope' });
  await send('session encoded', { method: 'GET', path: '/history/sessions/a%2541b' });

  // GET /history/sessions/{ref}/turns
  await send('turns', { method: 'GET', path: `/history/sessions/${SESSION_A}/turns` });
  await send('turns window', {
    method: 'GET',
    path: `/history/sessions/${SESSION_A}/turns?from=1&to=1`,
  });
  await send('turns bad window', {
    method: 'GET',
    path: `/history/sessions/${SESSION_A}/turns?from=3&to=1`,
  });
  await send('turns bad from', {
    method: 'GET',
    path: `/history/sessions/${SESSION_A}/turns?from=-1`,
  });
  await send('turns unknown', { method: 'GET', path: '/history/sessions/nope-nope-nope/turns' });
  await send('turns ambiguous', { method: 'GET', path: '/history/sessions/aaaaaaaa/turns' });

  // GET /history/sessions/{ref}/raw
  await send('raw', { method: 'GET', path: `/history/sessions/${SESSION_A}/raw` });
  await send('raw no such path', {
    method: 'GET',
    path: `/history/sessions/${SESSION_A}/raw?path=nope.jsonl`,
  });
  await send('raw unknown', { method: 'GET', path: '/history/sessions/nope-nope-nope/raw' });

  // GET /history/search
  await send('search', { method: 'GET', path: '/history/search?q=please' });
  await send('search no q', { method: 'GET', path: '/history/search' });
  await send('search blank q', { method: 'GET', path: '/history/search?q=%20' });
  await send('search bad limit', { method: 'GET', path: '/history/search?q=hi&limit=x' });
  await send('search limit', { method: 'GET', path: '/history/search?q=reply&limit=1' });
  await send('search nothing', { method: 'GET', path: '/history/search?q=zzzzzz' });

  // GET /usage
  await send('usage totals', { method: 'GET', path: '/usage' });
  await send('usage by day,agent', {
    method: 'GET',
    path: '/usage?by=day,agent&since=7d&tzOffset=60',
  });
  await send('usage by model', { method: 'GET', path: '/usage?by=model&box=smoke' });
  await send('usage by project', { method: 'GET', path: '/usage?by=project,session&limit=1' });
  await send('usage project key', {
    method: 'GET',
    path: '/usage?by=box&project=github.com/o/r',
  });
  await send('usage window', {
    method: 'GET',
    path: '/usage?by=host&since=2026-11-21T00:00:00Z&until=2026-11-22T00:00:00Z',
  });
  await send('usage bad dim', { method: 'GET', path: '/usage?by=planet' });
  await send('usage three dims', { method: 'GET', path: '/usage?by=day,agent,box' });
  await send('usage repeated dim', { method: 'GET', path: '/usage?by=agent,agent' });
  await send('usage bad since', { method: 'GET', path: '/usage?since=never' });
  await send('usage bad until', { method: 'GET', path: '/usage?until=5y' });
  await send('usage bad tz', { method: 'GET', path: '/usage?tzOffset=900' });
  await send('usage fractional tz', { method: 'GET', path: '/usage?tzOffset=1.5' });
  await send('usage bad limit', { method: 'GET', path: '/usage?limit=0' });
  await send('usage account', { method: 'GET', path: '/usage?account=personal&agent=claude' });

  // GET /usage/stats
  await send('stats', { method: 'GET', path: '/usage/stats?since=2026-11-16&tz=UTC' });
  clearUsageStatsCache();
  await send('stats 7d', { method: 'GET', path: '/usage/stats?since=7d&range=7d' });
  await send('stats bad since', { method: 'GET', path: '/usage/stats?since=nope' });
  await send('stats bad tz', { method: 'GET', path: '/usage/stats?tz=Mars/Base' });
  await send('stats bad range', { method: 'GET', path: '/usage/stats?range=decade' });

  // Memory.
  const memory = createMemoryService({
    repo: await openSqliteMemoryRepo(':memory:'),
    now: () => Date.now(),
  });
  globalThis.__AGENTBOX_HUB_MEMORY = memory;
  const origin = { boxId: 'box-1', boxName: 'smoke', provider: 'docker' };
  await memory.memoryPut({
    repoKey: 'github.com/o/r',
    agent: 'claude',
    scope: 'project',
    path: 'MEMORY.md',
    bytes: Buffer.from('# first\n'),
    origin,
  });
  await memory.memoryPut({
    repoKey: 'github.com/o/r',
    agent: 'claude',
    scope: 'project',
    path: 'MEMORY.md',
    bytes: Buffer.from('# second\n'),
    origin,
  });
  await memory.memoryPut({
    repoKey: 'github.com/o/r',
    agent: 'claude',
    scope: 'project',
    path: 'notes/gone.md',
    bytes: Buffer.from('bye'),
    origin,
  });
  await memory.memoryPut({
    repoKey: 'github.com/o/r',
    agent: 'claude',
    scope: 'project',
    path: 'notes/gone.md',
    bytes: null,
    origin,
  });
  await memory.memoryPut({
    repoKey: 'github.com/o/r',
    agent: 'claude',
    scope: 'global',
    path: 'CLAUDE.md',
    bytes: Buffer.from('global'),
    origin: { boxId: null, provider: 'host', hostId: 'pc-1' },
  });
  await send('memory repos', { method: 'GET', path: '/history/memory/repos' });
  await send('memory list', { method: 'GET', path: '/history/memory?repo=git@github.com:o/r.git' });
  await send('memory list deleted', {
    method: 'GET',
    path: '/history/memory?repo=https://github.com/o/r&deleted=1',
  });
  await send('memory list global', {
    method: 'GET',
    path: '/history/memory?repo=github.com/o/r&scope=global&agent=claude',
  });
  await send('memory list other agent', {
    method: 'GET',
    path: '/history/memory?repo=github.com/o/r&agent=codex&deleted=true',
  });
  await send('memory list local key', {
    method: 'GET',
    path: '/history/memory?repo=local:pc-1:/w/r',
  });
  await send('memory no repo', { method: 'GET', path: '/history/memory' });
  await send('memory bad repo', { method: 'GET', path: '/history/memory?repo=%20' });
  await send('memory bad scope', {
    method: 'GET',
    path: '/history/memory?repo=github.com/o/r&scope=team',
  });
  await send('memory file', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=MEMORY.md',
  });
  await send('memory file version', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=MEMORY.md&version=1',
  });
  await send('memory file missing version', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=MEMORY.md&version=9',
  });
  await send('memory file bad version', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=MEMORY.md&version=0',
  });
  await send('memory file tombstone', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=notes/gone.md',
  });
  await send('memory file no path', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r',
  });
  await send('memory file unsafe path', {
    method: 'GET',
    path: '/history/memory/file?repo=github.com/o/r&path=../x.md',
  });
  await send('memory file no repo', { method: 'GET', path: '/history/memory/file?path=a.md' });
  await send('memory versions', {
    method: 'GET',
    path: '/history/memory/versions?repo=github.com/o/r&path=notes/gone.md',
  });
  await send('memory versions unknown', {
    method: 'GET',
    path: '/history/memory/versions?repo=github.com/o/r&path=nope.md',
  });
  await send('memory versions no path', {
    method: 'GET',
    path: '/history/memory/versions?repo=github.com/o/r',
  });
  await send('memory versions bad scope', {
    method: 'GET',
    path: '/history/memory/versions?repo=github.com/o/r&scope=x&path=a.md',
  });

  // /history/host
  const view = (enabled: boolean) => ({
    enabled,
    projects: [{ folder: '/w/r', setting: 'inherit', decision: enabled ? 'allow' : 'deny' }],
    status: null,
  });
  let hostEnabled = false;
  globalThis.__AGENTBOX_HUB_BACKEND = {
    hostSessionsView: async () => view(hostEnabled),
    updateHostSessions: async (p: { enabled?: boolean; project?: { folder: string } }) => {
      if (p.project?.folder === '/boom') throw new Error('cannot write /boom');
      if (p.enabled !== undefined) hostEnabled = p.enabled;
      return view(hostEnabled);
    },
  } as unknown as HubBackend;
  await send('host view', { method: 'GET', path: '/history/host' });
  await send('host as device', {
    method: 'PUT',
    path: '/history/host',
    device: DEVICE,
    body: { enabled: true },
  });
  await send('host bad json', { method: 'PUT', path: '/history/host', rawBody: '{x' });
  await send('host empty body', { method: 'PUT', path: '/history/host', rawBody: '' });
  await send('host null body', { method: 'PUT', path: '/history/host', body: null });
  await send('host string body', { method: 'PUT', path: '/history/host', body: 'yes' });
  await send('host bad enabled', { method: 'PUT', path: '/history/host', body: { enabled: 1 } });
  await send('host bad project', {
    method: 'PUT',
    path: '/history/host',
    body: { project: { folder: 'rel', mode: 'allow' } },
  });
  await send('host bad mode', {
    method: 'PUT',
    path: '/history/host',
    body: { project: { folder: '/w/r', mode: 'maybe' } },
  });
  await send('host null project', {
    method: 'PUT',
    path: '/history/host',
    body: { project: null },
  });
  await send('host backend throws', {
    method: 'PUT',
    path: '/history/host',
    body: { project: { folder: '/boom', mode: 'deny' } },
  });
  await send('host enable', {
    method: 'PUT',
    path: '/history/host',
    body: { enabled: true, extra: 1 },
  });
  await send('host project', {
    method: 'PUT',
    path: '/history/host',
    body: { project: { folder: '/w/r', mode: 'inherit' } },
  });

  // /usage/contributions
  globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS = new ContributionStore(
    join(tmp, 'usage-contributions'),
    () => Date.now(),
  );
  const contribution = {
    v: 1,
    machineId: DEVICE,
    window: { since: '2026-11-20', until: '2026-11-22' },
    tz: 'UTC',
    intervals: [
      {
        boxId: 'pcbox',
        agent: 'claude',
        provider: 'docker',
        start: Date.UTC(2026, 10, 21, 9),
        end: Date.UTC(2026, 10, 21, 10),
      },
    ],
    tokens: [{ day: '2026-11-21', agent: 'claude', provider: 'docker', boxId: 'pcbox', tokens: 9 }],
    shipped: [],
    boxes: [{ boxId: 'pcbox', agent: 'claude', provider: 'docker' }],
    boxRuns: [],
  };
  await send('contrib list empty', { method: 'GET', path: '/usage/contributions' });
  await send('contrib bad json', { method: 'POST', path: '/usage/contributions', rawBody: '{x' });
  await send('contrib empty', { method: 'POST', path: '/usage/contributions', rawBody: '' });
  await send('contrib bad shape', {
    method: 'POST',
    path: '/usage/contributions',
    body: { ...contribution, v: 2 },
  });
  await send('contrib forbidden key', {
    method: 'POST',
    path: '/usage/contributions',
    rawBody: JSON.stringify(contribution).replace('"tz"', '"text":"x","tz"'),
  });
  await send('contrib declared too large', {
    method: 'POST',
    path: '/usage/contributions',
    rawBody: '{}',
    headers: { 'content-length': String(9 * 1024 * 1024) },
  });
  await send('contrib other device', {
    method: 'POST',
    path: '/usage/contributions',
    device: 'fedcba9876543210fedcba9876543210',
    body: contribution,
  });
  await send('contrib ok', {
    method: 'POST',
    path: '/usage/contributions',
    device: DEVICE,
    body: contribution,
  });
  await send('contrib list', { method: 'GET', path: '/usage/contributions' });
  clearUsageStatsCache();
  await send('stats with contribution', {
    method: 'GET',
    path: '/usage/stats?since=2026-11-16&until=2026-11-22&tz=UTC',
  });

  // /usage/contributions/sync
  const results = [
    { status: 'pushed', days: 14 },
    { status: 'failed', error: 'remote said no' },
  ];
  globalThis.__AGENTBOX_HUB_USAGE_PUSHER = {
    syncNow: async (o: { full: boolean }) => ({ ...results.shift(), full: o.full }),
  } as never;
  await send('sync', { method: 'POST', path: '/usage/contributions/sync?full=1' });
  await send('sync failed', { method: 'POST', path: '/usage/contributions/sync' });

  // /usage/share
  const posted: string[] = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    posted.push(`${init?.method ?? 'GET'} ${u}`);
    if (u.endsWith('/api/share') && init?.method === 'POST') {
      if (posted.length > 1) {
        return Response.json(
          { error: 'slow down' },
          { status: 429, headers: { 'retry-after': '30' } },
        );
      }
      return Response.json(
        {
          url: 'https://agent-box.sh/s/a1b2c3d4e5f6g7h8i9j0k1l2',
          id: 'a1b2c3d4e5f6g7h8i9j0k1l2',
          deleteSecret: 'secret-1',
        },
        { status: 201 },
      );
    }
    if (u.includes('/api/share/') && init?.method === 'DELETE') {
      return new Response(null, { status: u.endsWith('/a1b2c3d4e5f6g7h8i9j0k1l2') ? 204 : 404 });
    }
    return new Response('unexpected', { status: 500 });
  });
  await send('share list empty', { method: 'GET', path: '/usage/share' });
  await send('share bad json', { method: 'POST', path: '/usage/share', rawBody: '{x' });
  await send('share array', { method: 'POST', path: '/usage/share', body: [] });
  await send('share null', { method: 'POST', path: '/usage/share', body: null });
  await send('share bad preview', { method: 'POST', path: '/usage/share', body: { preview: 1 } });
  await send('share bad window', { method: 'POST', path: '/usage/share', body: { since: 'x' } });
  await send('share preview', {
    method: 'POST',
    path: '/usage/share',
    body: { preview: true, name: 'marco', since: '2026-11-16', until: '2026-11-22', tz: 'UTC' },
  });
  await send('share bad name', {
    method: 'POST',
    path: '/usage/share',
    body: { name: 'x'.repeat(200), since: '2026-11-16', tz: 'UTC' },
  });
  await send('share bad share', {
    method: 'POST',
    path: '/usage/share',
    body: { share: { nope: true } },
  });
  await send('share post', {
    method: 'POST',
    path: '/usage/share',
    body: { name: 'marco', since: '2026-11-16', until: '2026-11-22', tz: 'UTC' },
  });
  await send('share rate limited', {
    method: 'POST',
    path: '/usage/share',
    body: { name: 'marco', since: '2026-11-16', until: '2026-11-22', tz: 'UTC' },
  });
  await send('share list', { method: 'GET', path: '/usage/share' });
  await send('share delete unknown', { method: 'DELETE', path: '/usage/share/nope' });
  await send('share delete', { method: 'DELETE', path: '/usage/share/a1b2c3d4e5f6g7h8i9j0k1l2' });
  await send('share list after delete', { method: 'GET', path: '/usage/share' });
  out.push({ call: 'share site calls', status: 0, body: posted });
  return out;
}

describe('/api/v1/history and /api/v1/usage golden responses', () => {
  let tmp = '';
  beforeAll(async () => {
    registerTestClaude();
    tmp = await mkdtemp(join(tmpdir(), 'history-golden-'));
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    clearUsageStatsCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  afterAll(async () => {
    vi.useRealTimers();
    globalThis.__AGENTBOX_HUB_HISTORY = undefined;
    globalThis.__AGENTBOX_HUB_MEMORY = undefined;
    globalThis.__AGENTBOX_HUB_BACKEND = undefined;
    globalThis.__AGENTBOX_HUB_USAGE_CONTRIBUTIONS = undefined;
    globalThis.__AGENTBOX_HUB_USAGE_PUSHER = undefined;
    clearUsageStatsCache();
    await rm(tmp, { recursive: true, force: true });
  });

  it('answer exactly what the recorded fixture says', async () => {
    const got = await scenario(tmp);
    if (process.env.UPDATE_GOLDEN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(got, null, 2) + '\n');
    }
    const want = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[];
    expect(got.map((r) => r.call)).toEqual(want.map((r) => r.call));
    for (let i = 0; i < want.length; i++) {
      expect(got[i]).toEqual(want[i]);
      // Key order too: the wire is the serialized body, not the value.
      expect(JSON.stringify(got[i])).toBe(JSON.stringify(want[i]));
    }
  });
});
