import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BENCH_MAX_BYTES, emptyHist, histAdd, type BenchLabDay } from '@agentbox/usage-view';
import { BENCH_MIGRATION } from '@/db/schema.mjs';
import {
  BENCH_LAB_RATE,
  acceptableLabDay,
  handleLabDelete,
  handleLabPost,
  matchLabToken,
  type BenchLabDeps,
} from '@/lib/bench/lab';
import { loadRollup } from '@/lib/bench/store';
import type { Sql } from '@/lib/share/store';

const URL_ = process.env.SHARE_TEST_DATABASE_URL;
const NOW = Date.parse('2026-11-29T12:00:00Z');
const TOKEN = randomBytes(32).toString('base64');
const NEXT = randomBytes(32).toString('base64');

const hist = (kind: 'ms' | 'score' | 'mbps', ...v: number[]) =>
  v.reduce((h, x) => histAdd(h, kind, x), emptyHist(kind));

const labDay = (ok = 1): BenchLabDay => ({
  boot: [
    {
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      agent: 'claude',
      work: '200-399',
      ok,
      failed: 0,
      failedBy: {},
      failedAt: {},
      total: hist('ms', ...Array<number>(ok).fill(60_000)),
      steps: {},
    },
  ],
  turns: [],
  resources: [],
  machines: [
    { provider: 'hetzner', size: 'cx23', location: 'nbg1', boxes: 1, score: hist('score', 300) },
  ],
});
const body = (id: string, day = '2026-11-28', ok = 1) =>
  JSON.stringify({ v: 1, run: { id, day }, day: labDay(ok) });
const runId = (): string => `run_${randomBytes(6).toString('hex')}`;

describe('matchLabToken', () => {
  it('matches the current or the next token, nothing else', () => {
    expect(matchLabToken(TOKEN, TOKEN, undefined)).toBe('current');
    expect(matchLabToken(NEXT, TOKEN, NEXT)).toBe('next');
    expect(matchLabToken(NEXT, TOKEN, undefined)).toBeNull();
    expect(matchLabToken('x', TOKEN, NEXT)).toBeNull();
    expect(matchLabToken(null, TOKEN, NEXT)).toBeNull();
    expect(matchLabToken(TOKEN, undefined, undefined)).toBeNull();
  });
});

describe('acceptableLabDay', () => {
  it('takes today back to 35 days, never the future', () => {
    expect(acceptableLabDay('2026-11-29', NOW)).toBe(true);
    expect(acceptableLabDay('2026-10-25', NOW)).toBe(true);
    expect(acceptableLabDay('2026-10-24', NOW)).toBe(false);
    expect(acceptableLabDay('2026-11-30', NOW)).toBe(false);
  });
});

describe('POST /api/bench/lab without configuration', () => {
  const req = (auth?: string) =>
    new Request('https://agent-box.sh/api/bench/lab', {
      method: 'POST',
      headers: auth ? { authorization: auth } : {},
      body: body(runId()),
    });
  const fakeSql = {} as Sql;

  it('answers 503 without BENCH_LAB_TOKEN or a database', async () => {
    expect(
      (await handleLabPost(req(`Bearer ${TOKEN}`), { sql: fakeSql, token: undefined })).status,
    ).toBe(503);
    expect((await handleLabPost(req(`Bearer ${TOKEN}`), { sql: null, token: TOKEN })).status).toBe(
      503,
    );
  });

  it('answers 401 before reading the body', async () => {
    let read = false;
    const touch = (): never => {
      read = true;
      throw new Error('the body must not be read');
    };
    const r = {
      headers: new Headers({ authorization: 'Bearer wrong' }),
      get body() {
        return touch();
      },
      text: touch,
      json: touch,
      arrayBuffer: touch,
    } as unknown as Request;
    expect((await handleLabPost(r, { sql: fakeSql, token: TOKEN })).status).toBe(401);
    expect((await handleLabPost(req(), { sql: fakeSql, token: TOKEN })).status).toBe(401);
    expect(read).toBe(false);
  });
});

describe.skipIf(!URL_)('the bench lab API', () => {
  const schema = `bench_lab_test_${randomBytes(4).toString('hex')}`;
  let admin: Sql;
  let sql: Sql;
  let changed = 0;
  const deps = (): BenchLabDeps => ({
    sql,
    token: TOKEN,
    tokenNext: NEXT,
    now: () => NOW,
    onChanged: () => changed++,
  });
  const post = (b: string, tok = TOKEN) =>
    handleLabPost(
      new Request('https://agent-box.sh/api/bench/lab', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` },
        body: b,
      }),
      deps(),
    );
  const del = (id: string, tok = TOKEN) =>
    handleLabDelete(
      new Request(`https://agent-box.sh/api/bench/lab/${id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${tok}` },
      }),
      id,
      deps(),
    );
  const stored = async (id: string) =>
    sql<{ day: string; data: BenchLabDay }[]>`
      SELECT day::text AS day, data FROM bench_lab_runs WHERE run_id = ${id}`;

  beforeAll(async () => {
    admin = postgres(URL_!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    sql = postgres(URL_!, {
      prepare: false,
      max: 4,
      onnotice: () => {},
      connection: { search_path: schema },
    });
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await admin?.end();
  });

  it('db:migrate creates the lab tables', async () => {
    await sql.unsafe(BENCH_MIGRATION);
    await sql.unsafe(BENCH_MIGRATION);
    const t = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${schema} AND table_name LIKE 'bench_lab_%' ORDER BY 1`;
    expect(t.map((r) => r.table_name)).toEqual(['bench_lab_posts', 'bench_lab_runs']);
  });

  it('stores a run, replaces it on a re-post, and keeps it out of the rollup', async () => {
    const id = runId();
    const before = changed;
    const r1 = await post(body(id, '2026-11-28', 1));
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ stored: id, replaced: false });
    const r2 = await post(body(id, '2026-11-27', 3), NEXT);
    expect(await r2.json()).toEqual({ stored: id, replaced: true });
    const rows = await stored(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.day).toBe('2026-11-27');
    expect(rows[0]!.data.boot[0]!.ok).toBe(3);
    expect(changed).toBe(before + 2);
    expect(await loadRollup(sql, '2026-01-01', '2026-12-31')).toEqual([]);
    const cols = await sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name = 'bench_lab_runs' ORDER BY 1`;
    expect(cols.map((c) => c.column_name)).toEqual(['data', 'day', 'received_on', 'run_id']);
  });

  it('refuses a wrong token, an oversize or invalid body and an old or future day', async () => {
    expect((await post(body(runId()), 'wrong')).status).toBe(401);
    expect((await post(' '.repeat(BENCH_MAX_BYTES + 1))).status).toBe(413);
    expect((await post('{"v":1}')).status).toBe(400);
    expect((await post(body(runId(), '2026-10-01'))).status).toBe(400);
    expect((await post(body(runId(), '2026-11-30'))).status).toBe(400);
  });

  it('drops runs older than the accepted window on the next post', async () => {
    const old = runId();
    await sql`INSERT INTO bench_lab_runs (run_id, day, data)
              VALUES (${old}, current_date - 36, '{}'::jsonb)`;
    expect((await post(body(runId()))).status).toBe(200);
    expect(await stored(old)).toEqual([]);
  });

  it('deletes a run with the bearer; 404 for an unknown run, 400 for a bad id', async () => {
    const id = runId();
    await post(body(id));
    expect((await del(id, 'wrong')).status).toBe(401);
    expect((await stored(id)).length).toBe(1);
    const r = await del(id);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ deleted: id });
    expect(await stored(id)).toEqual([]);
    expect((await del(id)).status).toBe(404);
    expect((await del('bad id!')).status).toBe(400);
  });

  it('rate limits each token slot per hour, deletes included', async () => {
    await sql`DELETE FROM bench_lab_posts`;
    for (let i = 0; i < BENCH_LAB_RATE.postsPerHour; i++) {
      await sql`INSERT INTO bench_lab_posts (token) VALUES ('current')`;
    }
    const r = await post(body(runId()));
    expect(r.status).toBe(429);
    expect(Number(r.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await del(runId())).status).toBe(429);
    // The other slot has its own budget.
    expect((await post(body(runId()), NEXT)).status).toBe(200);
    // A refused body counts too: a sender stuck on a 400 still reaches 429.
    expect((await post('{}', NEXT)).status).toBe(400);
    await sql`UPDATE bench_lab_posts SET at = now() - interval '2 hours'`;
    expect((await post(body(runId()))).status).toBe(200);
    const [n] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM bench_lab_posts WHERE token = 'current'`;
    expect(n!.n).toBe(1);
  });
});
