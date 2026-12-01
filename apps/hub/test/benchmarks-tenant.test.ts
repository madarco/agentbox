// The benchmark tables are per organization: a second organization's rows are
// invisible to the default one's reads and untouched by its writes, while the
// hub's own machinery (retention, the lab's measurements) spans both.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ALL_ORGANIZATIONS,
  DEFAULT_TENANT_SCOPE,
  type BoxResources,
  type TenantScope,
} from '@agentbox/core';
import { createPerfService, foldSample, minuteOf } from '../app/(benchmarks)/lib/perf';
import { createPerfTurnsService } from '../app/(benchmarks)/lib/perf-turns';
import type { LabCellRow, LabRunRow } from '../app/(benchmarks)/lib/bench-lab';
import { openSqlitePerfRepo } from '../lib/perf-sqlite';
import { openSqlitePerfTurnsRepo } from '../lib/perf-turns-sqlite';
import { openSqliteLabRepo } from '../lib/bench-lab-sqlite';

const OTHER: TenantScope = { organizationId: 'org_other', teamId: 'team_other' };
const T = Date.parse('2026-11-28T12:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'bench-tenant-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sample = (t: number): BoxResources =>
  ({
    v: 1,
    t,
    dt: 15_000,
    cpus: 2,
    cpuSrc: 'nproc',
    busy: 10,
    steal: 0,
    iow: 0,
    cpuMs: 10,
    load: [0, 0, 0],
    st: { tasks: 'idle', agent: 'none' },
    costUs: 1,
    work: { at: t, s: 1000, ms: 256 },
    io: { at: t, w: 300, r: 500 },
  }) as BoxResources;

function tenantOf(db: DatabaseSync, table: string, where: string): unknown[] {
  return db.prepare(`SELECT organization_id, team_id FROM ${table} WHERE ${where}`).all();
}

describe('perf buckets, scores and disk probes', () => {
  it('stamps the writer, reads one organization, and leaves the other alone', async () => {
    const path = join(dir, 'perf.db');
    const repo = await openSqlitePerfRepo(path);
    const perf = createPerfService({ repo, retentionDays: 7, now: () => T + 60_000 });
    perf.ingest('box-a', { resources: sample(T) });
    perf.ingest('box-b', { resources: sample(T) }, OTHER);

    expect(perf.boxSummaries(T - 3_600_000, T + 60_000).map((r) => r.boxId)).toEqual(['box-a']);
    expect(perf.boxSummaries(T - 3_600_000, T + 60_000, OTHER).map((r) => r.boxId)).toEqual([
      'box-b',
    ]);
    expect(
      perf
        .boxSummaries(T - 3_600_000, T + 60_000, ALL_ORGANIZATIONS)
        .map((r) => r.boxId)
        .sort(),
    ).toEqual(['box-a', 'box-b']);
    const b = perf.read('box-b', T - 3_600_000, T + 60_000);
    expect([b.buckets, b.scores, b.io]).toEqual([[], [], []]);
    expect(perf.read('box-b', T - 3_600_000, T + 60_000, OTHER).scores).toHaveLength(1);
    expect((await perf.machines(T - 3_600_000, T + 60_000)).map((m) => m.boxId)).toEqual(['box-a']);

    // Another organization's write on the same key changes nothing.
    const before = repo.getBucket('box-b', minuteOf(T), OTHER);
    repo.putBucket({ boxId: 'box-b', minute: minuteOf(T), data: foldSample(null, sample(T + 1)) });
    expect(repo.getBucket('box-b', minuteOf(T), OTHER)).toEqual(before);
    expect(repo.getBucket('box-b', minuteOf(T))).toBeNull();

    const db = new DatabaseSync(path);
    expect(tenantOf(db, 'perf_buckets', "box_id = 'box-b'")).toEqual([
      { organization_id: 'org_other', team_id: 'team_other' },
    ]);
    expect(tenantOf(db, 'perf_scores', "box_id = 'box-a'")).toEqual([
      { organization_id: 'org_default', team_id: 'team_default' },
    ]);
    expect(tenantOf(db, 'perf_io', "box_id = 'box-b'")).toEqual([
      { organization_id: 'org_other', team_id: 'team_other' },
    ]);
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT box_id FROM perf_buckets
         WHERE minute >= 0 AND minute < 1 AND organization_id = 'x'`,
      )
      .all() as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toContain('perf_buckets_org_minute');
    db.close();

    // Retention is the hub's: both organizations' old rows go.
    const later = createPerfService({ repo, retentionDays: 7, now: () => T + 30 * 86_400_000 });
    expect(later.sweep()).toBe(2);
  });
});

describe('perf turns and API errors', () => {
  it("reads only the organization's rows", async () => {
    const path = join(dir, 'history.db');
    const repo = await openSqlitePerfTurnsRepo(path);
    const db = new DatabaseSync(path);
    const turn = db.prepare(
      `INSERT INTO perf_turns (session_key, turn_id, file_id, box_id, agent, model, provider,
         output_tokens, start_ms, end_ms, minute, organization_id, team_id)
       VALUES (?, 't1', 1, ?, 'claude', ?, 'docker', 900, ?, ?, ?, ?, ?)`,
    );
    const err = db.prepare(
      `INSERT INTO perf_api_errors (file_id, at, session_key, box_id, agent, model, provider,
         category, fatal, ts_ms, minute, organization_id, team_id)
       VALUES (?, 1, ?, ?, 'claude', ?, 'docker', 'rate-limit', 0, ?, ?, ?, ?)`,
    );
    for (const [i, scope, model] of [
      [1, DEFAULT_TENANT_SCOPE, 'mine'],
      [2, OTHER, 'theirs'],
    ] as const) {
      turn.run(
        `s${String(i)}`,
        `box-${String(i)}`,
        model,
        T,
        T + 10_000,
        minuteOf(T),
        scope.organizationId,
        scope.teamId,
      );
      err.run(
        i,
        `s${String(i)}`,
        `box-${String(i)}`,
        model,
        T,
        minuteOf(T),
        scope.organizationId,
        scope.teamId,
      );
    }
    db.close();
    const svc = createPerfTurnsService({ repo, retentionDays: 7 });
    const f = { sinceMs: T - 60_000, untilMs: T + 60_000 };
    expect(svc.models(f)).toEqual([{ model: 'mine', turns: 1 }]);
    expect(svc.report(f, 0).groups.map((g) => g.model)).toEqual(['mine']);
    const rows = svc.rows({ ...f, tenant: OTHER });
    expect([rows.turns.map((t) => t.model), rows.errors.map((e) => e.model)]).toEqual([
      ['theirs'],
      ['theirs'],
    ]);
    expect(svc.boxThroughput('box-2', f.sinceMs, f.untilMs, 0).turns).toEqual([]);
    expect(svc.boxThroughput('box-2', f.sinceMs, f.untilMs, 0, OTHER).turns).toHaveLength(1);
    expect(
      svc
        .models({ ...f, tenant: ALL_ORGANIZATIONS })
        .map((m) => m.model)
        .sort(),
    ).toEqual(['mine', 'theirs']);
  });
});

describe('lab runs', () => {
  const run = (id: string, createdAt: number): LabRunRow => ({
    id,
    trigger: 'manual',
    matrix: 'quick',
    skipped: [],
    state: 'running',
    createdAt,
  });
  const cell = (runId: string): LabCellRow => ({
    runId,
    n: 1,
    provider: 'docker',
    boxName: `bench-lab-${runId}-1`,
    state: 'measuring',
    boxId: `box-${runId}`,
    startedAt: T,
  });

  it('keeps a run, its cells and its send in the organization that started it', async () => {
    const path = join(dir, 'lab.db');
    const repo = await openSqliteLabRepo(path);
    repo.putRun(run('mine', T));
    repo.putRun(run('theirs', T + 1), OTHER);
    repo.putCell(cell('mine'));
    repo.putCell(cell('theirs'));
    repo.putSend({ runId: 'theirs', day: '2026-11-28', state: 'pending', attempts: 0 });
    // The runner's update of the other organization's run keeps its tenant.
    repo.putRun({ ...run('theirs', T + 1), state: 'done' });

    expect(repo.listRuns(10).map((r) => r.id)).toEqual(['mine']);
    expect(repo.listRuns(10, OTHER).map((r) => [r.id, r.state])).toEqual([['theirs', 'done']]);
    expect(repo.listRuns(10, ALL_ORGANIZATIONS)).toHaveLength(2);
    expect(repo.getRun('theirs')).toBeNull();
    expect(repo.getRun('theirs', OTHER)?.id).toBe('theirs');
    expect([...repo.labRefs().boxIds]).toEqual(['box-mine']);
    expect([...repo.labRefs(ALL_ORGANIZATIONS).boxIds].sort()).toEqual(['box-mine', 'box-theirs']);
    expect(repo.boxesBetween(T - 1, T + 1)).toEqual(['box-mine']);
    expect(repo.boxesBetween(T - 1, T + 1, OTHER)).toEqual(['box-theirs']);

    const db = new DatabaseSync(path);
    const other = { organization_id: 'org_other', team_id: 'team_other' };
    expect(tenantOf(db, 'bench_lab_runs', "id = 'theirs'")).toEqual([other]);
    expect(tenantOf(db, 'bench_lab_cells', "run_id = 'theirs'")).toEqual([other]);
    expect(tenantOf(db, 'bench_lab_sends', "run_id = 'theirs'")).toEqual([other]);
    expect(tenantOf(db, 'bench_lab_cells', "run_id = 'mine'")).toEqual([
      { organization_id: 'org_default', team_id: 'team_default' },
    ]);
    db.close();
  });
});
