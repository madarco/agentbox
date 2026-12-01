import { ALL_ORGANIZATIONS } from '@agentbox/core';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  registerAgentHistoryModule,
  type AgentHistoryModule,
  type HistoryRecord,
} from '@agentbox/core';
import { createHistoryService, type HistoryArchive } from '../app/(history)/lib/history';
import { openSqliteHistoryRepo } from '../lib/history-sqlite';

// Its own agent id and file: it re-registers the agent's parser at newer versions.
const AGENT = 'reparse-recent-test';
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-29T12:00:00.000Z');

/** Each line is a record, passed through; v2 doubles every usage count (so a re-parse shows). */
function moduleAt(version: number, recentReparseFrom?: number): AgentHistoryModule {
  return {
    id: AGENT,
    parserVersion: version,
    ...(recentReparseFrom !== undefined ? { recentReparseFrom } : {}),
    identify: (_head, path) => ({ sessionId: path.replace(/^s\//, '').replace(/\.jsonl$/, '') }),
    parse(chunk, state) {
      const records: HistoryRecord[] = [];
      let at = chunk.offset;
      for (const raw of Buffer.from(chunk.bytes).toString('utf8').split('\n')) {
        if (raw) {
          const r = JSON.parse(raw) as HistoryRecord;
          if (r.kind === 'usage' && version >= 2) r.outputTokens *= 2;
          records.push({ ...r, at });
        }
        at += Buffer.byteLength(raw) + 1;
      }
      return { records, state };
    },
  };
}

function memArchive(): HistoryArchive {
  const m = new Map<string, Buffer>();
  return {
    put: async (k, b) => void m.set(k, Buffer.from(b)),
    get: async (k) => {
      const b = m.get(k);
      if (!b) throw new Error(`missing ${k}`);
      return b;
    },
    delete: async (k) => void m.delete(k),
  };
}

const usage = (id: string, out: number) => ({
  kind: 'usage',
  messageId: id,
  inputTokens: 1,
  outputTokens: out,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  ts: '2026-11-01T00:00:00.000Z',
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'reparse-recent-'));
  dirs.push(dir);
  const db = join(dir, 'history.db');
  const archive = memArchive();
  let t = NOW;
  const open = async () => {
    const repo = await openSqliteHistoryRepo(db);
    const svc = createHistoryService({
      repo,
      archive,
      retentionDays: 90,
      recentReparseDays: 7,
      now: () => t,
    });
    return { repo, svc };
  };
  const { repo, svc } = await open();
  const ship = async (sid: string, at: number, out: number): Promise<void> => {
    t = at;
    const body = `${JSON.stringify(usage(`m-${sid}`, out))}\n`;
    expect(
      await svc.ingest({
        origin: { boxId: 'b1' },
        agent: AGENT,
        path: `s/${sid}.jsonl`,
        offset: 0,
        sha256Prefix: '',
        sha256: createHash('sha256').update(body).digest('hex'),
        data: Buffer.from(body).toString('base64'),
      }),
    ).toMatchObject({ ok: true });
    t = NOW;
  };
  return { db, repo, svc, ship, open };
}

describe('re-parse scoped to the recent window', () => {
  it('re-parses recent sessions and stamps older ones without re-parsing them', async () => {
    registerAgentHistoryModule(moduleAt(1));
    const { repo, svc, ship } = await setup();
    await ship('recent', NOW - 2 * DAY, 10);
    await ship('old', NOW - 30 * DAY, 10);
    registerAgentHistoryModule(moduleAt(2, 1));
    expect(await svc.reparse()).toBe(1);
    expect(await repo.getSession(`${AGENT}:recent`, ALL_ORGANIZATIONS)).toMatchObject({
      parserVersion: 2,
      outputTokens: 20,
    });
    // Stamped current, its projection untouched.
    expect(await repo.getSession(`${AGENT}:old`, ALL_ORGANIZATIONS)).toMatchObject({
      parserVersion: 2,
      outputTokens: 10,
    });
    expect(await svc.reparse()).toBe(0);
  });

  it('still re-parses an old session projected before recentReparseFrom', async () => {
    registerAgentHistoryModule(moduleAt(1));
    const { repo, svc, ship } = await setup();
    await ship('old', NOW - 30 * DAY, 10);
    registerAgentHistoryModule(moduleAt(3, 2));
    expect(await svc.reparse()).toBe(1);
    expect(await repo.getSession(`${AGENT}:old`, ALL_ORGANIZATIONS)).toMatchObject({
      parserVersion: 3,
      outputTokens: 20,
    });
  });

  it('puts usage rows back from the on-disk backup after a crash mid re-parse', async () => {
    registerAgentHistoryModule(moduleAt(1));
    const { db, repo, ship, open } = await setup();
    await ship('s1', NOW - DAY, 10);
    const key = `${AGENT}:s1`;
    // A re-parse that died after clearing the rows.
    await repo.backupUsage(key);
    const raw = new DatabaseSync(db);
    raw.prepare('DELETE FROM history_usage WHERE session_key = ?').run(key);
    raw.close();
    const reopened = await open();
    const rows = await reopened.repo.usage({
      scope: ALL_ORGANIZATIONS,
      by: ['session'],
      tzOffsetMin: 0,
      limit: 10,
    });
    expect(rows.totals.outputTokens).toBe(10);
    // The backup is gone and the session stays stale for the next run.
    const check = new DatabaseSync(db);
    expect(check.prepare('SELECT COUNT(*) AS n FROM history_usage_backup').get()).toMatchObject({
      n: 0,
    });
    check.close();
  });

  it('marks a session unplaceable once the lookup comes back empty', async () => {
    registerAgentHistoryModule(moduleAt(1));
    const { repo, ship } = await setup();
    await ship('s1', NOW - DAY, 10);
    const svc = createHistoryService({
      repo,
      archive: memArchive(),
      retentionDays: 90,
      placementOf: async () => null,
    });
    expect(await svc.backfillPlacement()).toBe(0);
    expect(await repo.sessionsWithoutPlacement('', 10)).toEqual([]);
  });

  it('asks again later when the lookup fails, rather than marking the session', async () => {
    registerAgentHistoryModule(moduleAt(1));
    const { repo, ship } = await setup();
    await ship('s1', NOW - DAY, 10);
    const svc = createHistoryService({
      repo,
      archive: memArchive(),
      retentionDays: 90,
      placementOf: async () => {
        throw new Error('the activity ledger is not open');
      },
    });
    expect(await svc.backfillPlacement()).toBe(0);
    expect(await repo.sessionsWithoutPlacement('', 10)).toHaveLength(1);
  });
});
