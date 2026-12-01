// Read-only SQL for the benchmark submission (docs/sandbox-benchmark-plan.md,
// Phase 5): the Phase 2 and 3 perf tables of the hub's history database, read
// across every box for one day. Its own connection; writes nothing. A table
// that does not exist yet (the history store never opened) reads as empty.
import type { PerfBucketData } from '../app/(benchmarks)/lib/perf';
import type {
  BenchSource,
  BenchTurnInput,
  BenchErrorInput,
} from '../app/(benchmarks)/lib/bench-share';

interface Db {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: unknown[]): unknown[] };
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export async function openSqliteBenchSource(path: string): Promise<BenchSource> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path) as unknown as Db;
  db.exec('PRAGMA busy_timeout = 2000');
  const all = (sql: string, ...p: unknown[]): Row[] => {
    try {
      return db.prepare(sql).all(...p) as Row[];
    } catch (e) {
      if (e instanceof Error && /no such table/.test(e.message)) return [];
      throw e;
    }
  };
  return {
    turns(sinceMs, untilMs): BenchTurnInput[] {
      return all(
        `SELECT box_id, agent, model, provider, size, location, output_tokens, start_ms, end_ms, ttft_ms
         FROM perf_turns WHERE start_ms >= ? AND start_ms < ?`,
        sinceMs,
        untilMs,
      ).map((r) => ({
        boxId: str(r.box_id),
        agent: String(r.agent),
        model: str(r.model),
        provider: str(r.provider),
        size: str(r.size),
        location: str(r.location),
        outputTokens: Number(r.output_tokens),
        startMs: Number(r.start_ms),
        endMs: Number(r.end_ms),
        ttftMs: num(r.ttft_ms),
      }));
    },
    errors(sinceMs, untilMs): BenchErrorInput[] {
      return all(
        `SELECT box_id, agent, model, provider, size, location, category, fatal, count(*) AS n
         FROM perf_api_errors WHERE ts_ms >= ? AND ts_ms < ?
         GROUP BY box_id, agent, model, provider, size, location, category, fatal`,
        sinceMs,
        untilMs,
      ).map((r) => ({
        boxId: str(r.box_id),
        agent: String(r.agent),
        model: str(r.model),
        provider: str(r.provider),
        size: str(r.size),
        location: str(r.location),
        category: String(r.category),
        fatal: Number(r.fatal) === 1,
        count: Number(r.n),
      }));
    },
    buckets(sinceMs, untilMs) {
      return all(
        'SELECT box_id, minute, data FROM perf_buckets WHERE minute >= ? AND minute < ?',
        sinceMs,
        untilMs,
      ).flatMap((r) => {
        try {
          return [
            {
              boxId: String(r.box_id),
              minute: Number(r.minute),
              data: JSON.parse(String(r.data)) as PerfBucketData,
            },
          ];
        } catch {
          return [];
        }
      });
    },
    scores() {
      const out = new Map<string, number[]>();
      for (const r of all('SELECT box_id, score FROM perf_scores ORDER BY box_id, at')) {
        const id = String(r.box_id);
        const list = out.get(id) ?? [];
        list.push(Number(r.score));
        out.set(id, list);
      }
      return out;
    },
    io() {
      const out = new Map<string, Array<{ at: number; w: number; r?: number }>>();
      for (const r of all('SELECT box_id, at, w, r FROM perf_io ORDER BY box_id, at')) {
        const id = String(r.box_id);
        const list = out.get(id) ?? [];
        list.push({
          at: Number(r.at),
          w: Number(r.w),
          ...(r.r === null ? {} : { r: Number(r.r) }),
        });
        out.set(id, list);
      }
      return out;
    },
  };
}
