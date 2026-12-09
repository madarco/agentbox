// Organization scoping of history.db: a second organization's rows are
// invisible to the first one's reads and untouched by its writes.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { createHistoryService } from '../app/(history)/lib/history';
import { historyMcpTools } from '../app/(history)/lib/mcp-history';
import { createMemoryService } from '../app/(history)/lib/history-memory';
import { stripUserinfo } from '../lib/box-redaction';
import { openSqliteHistoryRepo, openSqliteMemoryRepo } from '../lib/history-sqlite';
import { memArchive, registerTestClaude, transcriptFrames } from './_history-fixture';

const A = DEFAULT_TENANT_SCOPE;
const B: TenantScope = { organizationId: 'org_second', teamId: 'team_second' };
const SA = 'aaaaaaaa-1111-2222-3333-444444444444';
const SB = 'bbbbbbbb-1111-2222-3333-444444444444';
const TABLES = [
  'history_sessions',
  'history_files',
  'history_chunks',
  'history_turns',
  'history_usage',
  'history_spans',
  'history_live',
  'history_auth',
  'history_memory',
];

let dir = '';
beforeAll(() => {
  registerTestClaude();
  dir = mkdtempSync(join(tmpdir(), 'history-tenant-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Every row the second organization holds, as stored. */
function rowsOf(path: string, org: string): Record<string, unknown[]> {
  const db = new DatabaseSync(path);
  try {
    return Object.fromEntries(
      TABLES.map((t) => [
        t,
        db.prepare(`SELECT * FROM ${t} WHERE organization_id = ? ORDER BY rowid`).all(org),
      ]),
    );
  } finally {
    db.close();
  }
}

describe('history scoped by organization', () => {
  it('keeps each organization to its own rows', async () => {
    const path = join(dir, 'history.db');
    let t = Date.UTC(2026, 10, 22, 12);
    const now = () => t;
    const repo = await openSqliteHistoryRepo(path);
    const svc = createHistoryService({ repo, archive: memArchive(), retentionDays: 90, now });
    const memory = createMemoryService({ repo: await openSqliteMemoryRepo(path), now });
    const memRepo = await openSqliteMemoryRepo(path);

    // The second organization first: its box, its session, its memory, its auth evidence.
    for (const f of transcriptFrames({ boxId: 'box-b', boxName: 'b' }, SB, '2026-11-21')) {
      expect(await svc.ingest(f, B)).toMatchObject({ ok: true });
    }
    await memRepo.insert(
      {
        repoKey: 'github.com/o/r',
        agent: 'claude',
        scope: 'project',
        path: 'MEMORY.md',
        sha256: 'x',
        size: 1,
        deleted: false,
        boxId: 'box-b',
        boxName: 'b',
        provider: 'docker',
        hostId: null,
        userId: null,
        createdAt: t,
      },
      Buffer.from('b'),
      B,
    );
    await repo.recordAuth(
      { account: 'claude/default', box: 'b', kind: 'ok', ts: '2026-11-21T10:00:00Z' },
      B,
    );
    await svc.refreshUsageSpans();
    const before = rowsOf(path, B.organizationId);
    expect(before.history_sessions).toHaveLength(1);
    expect(before.history_turns.length).toBeGreaterThan(0);
    expect(before.history_spans.length).toBeGreaterThan(0);

    // The default organization writes: its own session, a frame naming the other
    // organization's session id from its own box, memory and auth evidence.
    t += 60_000;
    for (const f of transcriptFrames({ boxId: 'box-a', boxName: 'a' }, SA, '2026-11-22')) {
      expect(await svc.ingest(f)).toMatchObject({ ok: true });
    }
    const [collide] = transcriptFrames({ boxId: 'box-a2', boxName: 'a2' }, SB, '2026-11-22');
    expect(await svc.ingest(collide!, A)).toMatchObject({
      ok: false,
      code: 'invalid',
      message: `session claude:${SB} is held by another organization on this hub`,
    });
    const [sameFile] = transcriptFrames({ boxId: 'box-b', boxName: 'b' }, SB, '2026-11-22');
    expect(await svc.ingest(sameFile!, A)).toMatchObject({ ok: false, code: 'invalid' });
    await memory.memoryPut({
      repoKey: 'github.com/o/r',
      agent: 'claude',
      scope: 'project',
      path: 'MEMORY.md',
      bytes: Buffer.from('a'),
      origin: { boxId: 'box-a', boxName: 'a', provider: 'docker' },
    });
    await repo.recordAuth(
      {
        account: 'claude/default',
        box: 'b',
        kind: 'fail',
        ts: '2026-11-22T10:00:00Z',
        error: 'x',
      },
      A,
    );
    await svc.refreshUsageSpans();
    await svc.reparse();
    expect(rowsOf(path, B.organizationId)).toEqual(before);

    // Reads in the default organization see none of the second's rows.
    const sessions = await svc.listSessions({}, A);
    expect(sessions.map((s) => s.boxId)).toEqual(['box-a']);
    expect(await svc.resolveSession(SB, A)).toMatchObject({ ok: false, code: 'not_found' });
    expect(await svc.sessionDetail(`claude:${SB}`, A)).toBeNull();
    expect(await svc.search('please', 20, A)).toHaveLength(1);
    const usage = await svc.usage({ scope: A, by: [], tzOffsetMin: 0, limit: 10 });
    expect(usage.totals).toMatchObject({ messages: 2, totalTokens: 125 });
    const window = { sinceMs: 0, untilMs: Date.UTC(2030, 0, 1) };
    const spans = await repo.usageSpans({ ...window, scope: A, idleGapMs: 10 * 60_000 });
    expect(new Set(spans.map((s) => s.sessionKey))).toEqual(new Set([`claude:${SA}`]));
    const tokens = await repo.usageTokens({ ...window, scope: A, zone: [] });
    expect(tokens.reduce((n, r) => n + r.tokens, 0)).toBe(125);
    // Each row carries its model and the four kinds, which add up to its total.
    for (const r of tokens) {
      expect(r.input + r.output + r.cacheRead + r.cacheWrite).toBe(r.tokens);
      expect(r.promptTier).toBe(0);
    }
    expect(new Set(tokens.map((r) => r.model)).size).toBeGreaterThan(0);
    const memKey = { repoKey: 'github.com/o/r', agent: 'claude', scope: 'project' as const };
    expect((await memory.versions(memKey, 'MEMORY.md', A)).map((v) => v.origin.boxId)).toEqual([
      'box-a',
    ]);
    expect((await memory.sets(A))[0]).toMatchObject({ versions: 1 });

    // And the second organization reads its own.
    expect((await svc.listSessions({}, B)).map((s) => s.boxId)).toEqual(['box-b']);
    expect(await svc.resolveSession(SB, B)).toMatchObject({ ok: true });
    expect((await memory.versions(memKey, 'MEMORY.md', B)).map((v) => v.origin.boxId)).toEqual([
      'box-b',
    ]);
    expect((await repo.accountAuth('claude/default', B)).boxes[0]).toMatchObject({
      failedAt: null,
    });
  });

  it("stamps the perf rows an ingest writes with the session's organization", async () => {
    const path = join(dir, 'perf.db');
    const repo = await openSqliteHistoryRepo(path);
    const now = Date.now();
    const file = await repo.createFile(
      {
        originKey: 'box:box-b',
        agent: 'claude',
        path: `projects/-workspace/${SB}.jsonl`,
        sessionKey: `claude:${SB}`,
        generation: 0,
        offset: 0,
        sha256: '',
        parseState: null,
        child: false,
        updatedAt: now,
      },
      B,
    );
    await repo.upsertSession(
      {
        key: `claude:${SB}`,
        agent: 'claude',
        sessionId: SB,
        boxId: 'box-b',
        boxName: 'b',
        provider: 'docker',
        hostId: null,
        projectRepoUrl: null,
        account: null,
        userId: null,
        parentSessionId: null,
        firstTs: null,
        lastTs: null,
        title: null,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        parserVersion: 1,
        createdAt: now,
        updatedAt: now,
      },
      B,
    );
    await repo.insertRecords(
      `claude:${SB}`,
      file.id,
      [
        {
          kind: 'throughput',
          turnId: 't1',
          model: 'claude-opus-5-5',
          outputTokens: 50,
          startMs: now - 10_000,
          endMs: now - 5_000,
          at: 0,
        },
        {
          kind: 'api-error',
          category: 'overloaded',
          fatal: false,
          status: 529,
          ts: new Date(now - 8_000).toISOString(),
          at: 10,
        },
      ],
      B,
    );
    const db = new DatabaseSync(path);
    try {
      for (const t of ['perf_turns', 'perf_api_errors']) {
        expect(db.prepare(`SELECT organization_id, team_id FROM ${t}`).all()).toEqual([
          { organization_id: B.organizationId, team_id: B.teamId },
        ]);
      }
    } finally {
      db.close();
    }
  });
});

describe('what the relay hands over for a box of another organization', () => {
  it('is filed there: the session without the URL credential, the memory, and MCP reads it', async () => {
    const path = join(dir, 'box.db');
    const repo = await openSqliteHistoryRepo(path);
    const svc = createHistoryService({ repo, archive: memArchive(), retentionDays: 90 });
    const origin = {
      boxId: 'box-b',
      boxName: 'b',
      projectRepoUrl: 'https://user:ghp_SECRET@github.com/o/r.git',
    };
    for (const f of transcriptFrames(origin, SB, '2026-11-21')) await svc.ingest(f, B);
    expect(await svc.listSessions({ limit: 10 }, A)).toEqual([]);
    expect((await svc.listSessions({ limit: 10 }, B)).map((s) => s.projectRepoUrl)).toEqual([
      'https://github.com/o/r.git',
    ]);

    const memory = createMemoryService({ repo: await openSqliteMemoryRepo(path) });
    const key = { repoKey: 'github.com/o/r', agent: 'claude', scope: 'project' as const };
    await memory.memoryPut({
      ...key,
      path: 'MEMORY.md',
      bytes: Buffer.from('theirs'),
      origin: { boxId: 'box-b' },
      tenant: B,
    });
    expect(await memory.list(key, A)).toEqual([]);
    expect((await memory.list(key, B)).map((f) => f.path)).toEqual(['MEMORY.md']);
    const seed = (tenant?: TenantScope) =>
      memory.memorySeed({
        ...key,
        hostFiles: [],
        origin: { boxId: null },
        ...(tenant ? { tenant } : {}),
      });
    expect(await seed()).toEqual([]);
    expect((await seed(B)).map((f) => f.path)).toEqual(['MEMORY.md']);

    const list = historyMcpTools({ history: () => svc, memory: () => memory }).find(
      (t) => t.name === 'memory_list',
    );
    const box = {
      kind: 'box' as const,
      boxId: 'box-b',
      boxName: 'b',
      repoKey: key.repoKey,
      origin: { boxId: 'box-b' },
      approve: async () => false,
      redact: async (x: Uint8Array) => x,
    };
    const listed = async (tenant: TenantScope) =>
      JSON.stringify(await list!.run({}, { ...box, tenant }));
    expect(await listed(B)).toContain('MEMORY.md');
    expect(await listed(A)).not.toContain('MEMORY.md');
  });
});

describe('a repo URL stored with a credential before ingest stripped it', () => {
  it('leaves the hub without it: sessions, usage labels and keys, MCP', async () => {
    const path = join(dir, 'legacy.db');
    const repo = await openSqliteHistoryRepo(path);
    const svc = createHistoryService({ repo, archive: memArchive(), retentionDays: 90 });
    const origin = { boxId: 'b', boxName: 'b', projectRepoUrl: 'https://github.com/o/r.git' };
    for (const f of transcriptFrames(origin, SA, '2026-11-21')) await svc.ingest(f, A);
    const raw = new DatabaseSync(path);
    raw.exec(
      `UPDATE history_sessions SET project_repo_url = 'https://user:ghp_SECRET@github.com/o/r.git'`,
    );
    raw.close();

    const memory = createMemoryService({ repo: await openSqliteMemoryRepo(path) });
    const tool = historyMcpTools({ history: () => svc, memory: () => memory }).find(
      (t) => t.name === 'sessions_list',
    );
    const sessions = await svc.listSessions({ limit: 10 }, A);
    const out = {
      sessions,
      detail: await svc.sessionDetail(sessions[0]!.key, A),
      usage: await svc.usage({ by: ['project'], limit: 10, tzOffsetMin: 0, scope: A } as never),
      stats: await repo.usageSessions([sessions[0]!.key], A),
      mcp: await tool!.run({}, { kind: 'hub', tenant: A } as never),
    };
    for (const [name, v] of Object.entries(out)) {
      expect(JSON.stringify(v), name).not.toContain('ghp_SECRET');
      expect(JSON.stringify(v), name).toContain('github.com/o/r');
    }
    // The stored spelling still finds the repo's sessions.
    expect(await svc.projectUrlsFor('github.com/o/r', A)).toHaveLength(1);
    expect(
      await svc.listSessions(
        { limit: 10, projectUrls: await svc.projectUrlsFor('github.com/o/r', A) },
        A,
      ),
    ).toHaveLength(1);
  });

  it('keeps the login of an ssh URL, which is no secret', () => {
    expect(stripUserinfo('ssh://git@github.com/o/r.git')).toBe('ssh://git@github.com/o/r.git');
    expect(stripUserinfo('ssh://git:pw@host/o/r.git')).toBe('ssh://host/o/r.git');
    expect(stripUserinfo('https://tok@github.com/o/r')).toBe('https://github.com/o/r');
  });
});
