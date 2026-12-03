// The person on a session and a memory version: the box's owner (never a frame
// field), the device's owner for a host session, the first owner as fallback,
// and nobody on a hub without users.
import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ALL_ORGANIZATIONS,
  registerAgentHistoryModule,
  type AgentHistoryModule,
  type HistoryFrame,
} from '@agentbox/core';
import { createHistoryService, type HistoryArchive } from '../app/(history)/lib/history';
import { historyBoxes } from '../app/(history)/lib/history-boxes';
import { createMemoryService } from '../app/(history)/lib/history-memory';
import { openSqliteHistoryRepo, openSqliteMemoryRepo } from '../lib/history-sqlite';

const mod: AgentHistoryModule = {
  id: 'claude',
  parserVersion: 1,
  identify: (_head, path) => ({
    sessionId: path.slice(path.lastIndexOf('/') + 1).replace(/\.jsonl$/, ''),
  }),
  parse: () => ({ records: [], state: {} }),
};
beforeAll(() => registerAgentHistoryModule(mod));

function memArchive(): HistoryArchive {
  const m = new Map<string, Buffer>();
  return {
    put: async (k, b) => void m.set(k, Buffer.from(b)),
    get: async (k) => m.get(k) ?? Buffer.alloc(0),
    delete: async (k) => void m.delete(k),
  };
}

function frame(origin: HistoryFrame['origin'], session: string): HistoryFrame {
  const data = Buffer.from('{"type":"user"}\n');
  return {
    origin,
    agent: 'claude',
    path: `projects/-workspace/${session}.jsonl`,
    offset: 0,
    sha256Prefix: '',
    sha256: createHash('sha256').update(data).digest('hex'),
    data: data.toString('base64'),
  } as HistoryFrame;
}

async function service(owners: Record<string, string>, first: string | null) {
  const repo = await openSqliteHistoryRepo(':memory:');
  const svc = createHistoryService({
    repo,
    archive: memArchive(),
    retentionDays: 90,
    ownerOf: async (boxId) => owners[boxId] ?? null,
    defaultUser: async () => first,
  });
  return { svc, repo };
}

describe('session person', () => {
  it("stamps a box session with the box's owner, whatever the frame says", async () => {
    const { svc, repo } = await service({ 'box-a': 'user-a', 'box-b': 'user-b' }, 'user-first');
    const forged = {
      ...frame({ boxId: 'box-a', boxName: 'a' }, 'aaaa1111-0000-0000-0000-000000000001'),
      userId: 'user-b',
    } as HistoryFrame;
    expect(await svc.ingest(forged)).toMatchObject({ ok: true });
    await svc.ingest(
      frame({ boxId: 'box-b', boxName: 'b' }, 'bbbb1111-0000-0000-0000-000000000002'),
    );
    const rows = await repo.listSessions(ALL_ORGANIZATIONS);
    expect(Object.fromEntries(rows.map((r) => [r.boxId, r.userId]))).toEqual({
      'box-a': 'user-a',
      'box-b': 'user-b',
    });
  });

  it("a host session takes the device's owner, else the first owner", async () => {
    const { svc, repo } = await service({}, 'user-first');
    await svc.ingest(
      frame(
        { kind: 'host', hostId: 'dev-1' } as HistoryFrame['origin'],
        'cccc1111-0000-0000-0000-000000000003',
      ),
      undefined,
      { hostUserId: 'user-b' },
    );
    await svc.ingest(
      frame(
        { kind: 'host', hostId: 'pc-hub' } as HistoryFrame['origin'],
        'dddd1111-0000-0000-0000-000000000004',
      ),
    );
    const rows = await repo.listSessions(ALL_ORGANIZATIONS);
    expect(Object.fromEntries(rows.map((r) => [r.hostId, r.userId]))).toEqual({
      'dev-1': 'user-b',
      'pc-hub': 'user-first',
    });
  });

  it('names nobody on a hub without users', async () => {
    const { svc, repo } = await service({}, null);
    await svc.ingest(
      frame({ boxId: 'box-a', boxName: 'a' }, 'eeee1111-0000-0000-0000-000000000005'),
    );
    expect((await repo.listSessions(ALL_ORGANIZATIONS))[0]?.userId).toBeNull();
    expect(await svc.backfillUsers()).toBe(0);
  });

  it("backfills a session stored without a person from its box's owner, then the first owner", async () => {
    const owners: Record<string, string> = {};
    const first = { id: null as string | null };
    const repo = await openSqliteHistoryRepo(':memory:');
    const svc = createHistoryService({
      repo,
      archive: memArchive(),
      retentionDays: 90,
      ownerOf: async (boxId) => owners[boxId] ?? null,
      defaultUser: async () => first.id,
    });
    // Ingested before the hub had users: nobody.
    await svc.ingest(
      frame({ boxId: 'box-a', boxName: 'a' }, 'ffff1111-0000-0000-0000-000000000006'),
    );
    await svc.ingest(
      frame({ boxId: 'gone', boxName: 'g' }, 'ffff1111-0000-0000-0000-000000000007'),
    );
    owners['box-a'] = 'user-a';
    first.id = 'user-first';
    expect(await svc.backfillUsers()).toBe(2);
    const rows = await repo.listSessions(ALL_ORGANIZATIONS);
    expect(Object.fromEntries(rows.map((r) => [r.boxId, r.userId]))).toEqual({
      'box-a': 'user-a',
      gone: 'user-first',
    });
    // A stamped session is never rewritten.
    owners.gone = 'user-b';
    expect(await svc.backfillUsers()).toBe(0);
  });
});

describe('history boxes', () => {
  const boxes = historyBoxes({
    records: async () => [
      { id: 'rec-a', ownerUserId: 'user-a' },
      { id: 'rec-other', tenant: { organizationId: 'org-2', teamId: null } },
    ],
    registration: async (boxId, org) =>
      boxId === 'reg-b' && (org === null || org === 'org_default')
        ? { ownerUserId: 'user-b' }
        : undefined,
    inLedger: async (boxId, org) => boxId === 'destroyed' && org === 'org_default',
  });

  it('finds the owner from the record, then the registration', async () => {
    expect(await boxes.ownerOf('rec-a')).toBe('user-a');
    expect(await boxes.ownerOf('reg-b')).toBe('user-b');
    expect(await boxes.ownerOf('nope')).toBeNull();
  });

  it('refuses a box another organization holds, or one this hub never knew', async () => {
    expect(await boxes.inOrganization('rec-a', 'org_default')).toBe(true);
    expect(await boxes.inOrganization('rec-other', 'org_default')).toBe(false);
    expect(await boxes.inOrganization('reg-b', 'org_default')).toBe(true);
    expect(await boxes.inOrganization('reg-b', 'org-2')).toBe(false);
    expect(await boxes.inOrganization('destroyed', 'org_default')).toBe(true);
    expect(await boxes.inOrganization('forged', 'org_default')).toBe(false);
  });
});

describe('memory writer', () => {
  it("records the writing box's owner, and the first owner for a host copy", async () => {
    const memory = createMemoryService({
      repo: await openSqliteMemoryRepo(':memory:'),
      ownerOf: async (boxId) => (boxId === 'box-a' ? 'user-a' : null),
      defaultUser: async () => 'user-first',
    });
    const key = { repoKey: 'github.com/o/r', agent: 'claude', scope: 'project' as const };
    await memory.memoryPut({
      ...key,
      path: 'MEMORY.md',
      bytes: Buffer.from('one'),
      origin: { boxId: 'box-a', boxName: 'a', provider: 'docker' },
    });
    await memory.memorySeed({
      ...key,
      hostFiles: [{ path: 'notes.md', bytes: Buffer.from('two') }],
      origin: { boxId: null, provider: 'host', hostId: 'pc' },
    });
    const files = await memory.list(key, ALL_ORGANIZATIONS);
    expect(Object.fromEntries(files.map((f) => [f.path, f.origin.user?.id]))).toEqual({
      'MEMORY.md': 'user-a',
      'notes.md': 'user-first',
    });
  });
});

describe('POST /history/chunks', () => {
  it("refuses a frame naming a box outside the caller's organization", async () => {
    const { dispatchHistory } = await import('./_history-dispatch');
    const { svc, repo } = await service({ 'box-a': 'user-a' }, 'user-first');
    globalThis.__AGENTBOX_HUB_HISTORY = svc;
    globalThis.__AGENTBOX_HUB_BOX_OWNERS = historyBoxes({
      records: async () => [{ id: 'box-a', ownerUserId: 'user-a' }],
      registration: async () => undefined,
    });
    try {
      const post = (f: HistoryFrame) =>
        dispatchHistory(
          new Request('http://hub/api/v1/history/chunks', {
            method: 'POST',
            body: JSON.stringify(f),
          }),
        );
      const forged = await post(
        frame({ boxId: 'someone-elses', boxName: 'x' }, '99991111-0000-0000-0000-000000000008'),
      );
      expect(forged.status).toBe(404);
      expect(await repo.listSessions(ALL_ORGANIZATIONS)).toHaveLength(0);
      const real = await post(
        frame({ boxId: 'box-a', boxName: 'a' }, '99991111-0000-0000-0000-000000000009'),
      );
      expect(real.status).toBe(200);
      expect((await repo.listSessions(ALL_ORGANIZATIONS))[0]?.userId).toBe('user-a');
    } finally {
      globalThis.__AGENTBOX_HUB_HISTORY = undefined;
      globalThis.__AGENTBOX_HUB_BOX_OWNERS = undefined;
    }
  });
});
