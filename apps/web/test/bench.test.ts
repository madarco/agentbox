import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyHist, histAdd, type BenchDay } from '@agentbox/usage-view';
import { acceptableDay, handleBenchDelete, handleBenchPost } from '@/lib/bench/post';
import { BENCH_RATE, loadRollup, newBenchSecret } from '@/lib/bench/store';
import type { RollupRow } from '@/lib/bench/store';
import { benchView } from '@/lib/bench/view';
import type { Sql } from '@/lib/share/store';

// Runs against a throwaway schema of SHARE_TEST_DATABASE_URL, as the share tests do.
const URL_ = process.env.SHARE_TEST_DATABASE_URL;
const SALT = 'test-salt';
const NOW = Date.parse('2026-11-29T12:00:00Z');

const hist = (kind: 'ms' | 'tps' | 'pct', ...v: number[]) =>
  v.reduce((h, x) => histAdd(h, kind, x), emptyHist(kind));

const day = (d: string, ok = 1): BenchDay => ({
  day: d,
  boot: [
    {
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      agent: 'claude',
      work: '200-399',
      ok,
      failed: 1,
      failedBy: { capacity: 1 },
      failedAt: { provision: 1 },
      total: hist('ms', ...Array<number>(ok).fill(60_000)),
      steps: { provision: hist('ms', ...Array<number>(ok).fill(30_000)) },
    },
  ],
  turns: [],
  resources: [],
});

const subId = (): string => randomBytes(16).toString('base64url');

describe('acceptableDay', () => {
  it('takes complete days up to 35 days back', () => {
    expect(acceptableDay('2026-11-28', NOW)).toBe(true);
    expect(acceptableDay('2026-11-29', NOW)).toBe(false);
    expect(acceptableDay('2026-10-20', NOW)).toBe(false);
  });
});

describe('benchView', () => {
  const row = (d: string, submitters: string[]): RollupRow => ({
    day: d,
    section: 'boot',
    submitters,
    data: day(d).boot[0],
  });

  it('hides a cell with fewer than 3 distinct submitters', () => {
    const v = benchView(
      [row('2026-11-27', ['a', 'b']), row('2026-11-28', ['a', 'b'])],
      '2026-10-30',
    );
    expect(v.boot).toEqual([]);
    expect(v.hidden).toBe(1);
  });

  it('shows it at 3, merged across days', () => {
    const v = benchView([row('2026-11-27', ['a', 'b']), row('2026-11-28', ['c'])], '2026-10-30');
    expect(v.boot).toHaveLength(1);
    expect(v.boot[0]).toMatchObject({ submitters: 3, creates: 4, failures: 2, failureRate: 0.5 });
    expect(v.boot[0]!.boot!.p50).toBeGreaterThan(45_000);
  });

  it('counts submitters per calendar month: rotated ids are not new hubs', () => {
    // One hub sends as `a` in October and `a2` in November; another as `b`: two hubs.
    const v = benchView(
      [row('2026-10-31', ['a', 'b']), row('2026-11-01', ['a2', 'b2'])],
      '2026-10-01',
    );
    expect(v.boot).toEqual([]);
  });

  it('leaves config failures out of the rate', () => {
    const r = row('2026-11-27', ['a', 'b', 'c']);
    (r.data as BenchDay['boot'][number]).failedBy = { config: 1 };
    const v = benchView([r], '2026-10-30');
    expect(v.boot[0]).toMatchObject({ failures: 0, failureRate: 0, failedBy: [] });
  });
});

describe('POST /api/bench without a database', () => {
  it('answers 503', async () => {
    const req = new Request('https://x/api/bench', { method: 'POST', body: '{}' });
    expect((await handleBenchPost(req, { sql: null, ipSalt: SALT })).status).toBe(503);
  });
});

describe.skipIf(!URL_)('the bench API', () => {
  const schema = `bench_test_${randomBytes(4).toString('hex')}`;
  let admin: Sql;
  let sql: Sql;
  let ipSeq = 0;
  const freshIp = (): string => `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

  const post = (body: unknown, secret: string, ip = freshIp()) =>
    handleBenchPost(
      new Request('https://agent-box.sh/api/bench', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-real-ip': ip,
          authorization: `Bearer ${secret}`,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      { sql, ipSalt: SALT, now: () => NOW },
    );
  const del = (id: string, secret: string) =>
    handleBenchDelete(
      new Request(`https://agent-box.sh/api/bench/${id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${secret}` },
      }),
      id,
      { sql },
    );

  beforeAll(async () => {
    admin = postgres(URL_!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    sql = postgres(URL_!, {
      prepare: false,
      max: 10,
      onnotice: () => {},
      connection: { search_path: schema },
    });
  });
  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await admin?.end();
  });

  it('reads no rollup before the tables exist', async () => {
    expect(await loadRollup(sql, '2026-01-01')).toEqual([]);
  });

  it('stores a submission, de-duplicates a retry and replaces a changed day', async () => {
    const id = subId();
    const secret = newBenchSecret();
    const body = { v: 1, submitter: id, days: [day('2026-11-27'), day('2026-11-28')] };
    const r1 = await post(body, secret);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ stored: ['2026-11-27', '2026-11-28'], unchanged: [] });
    const r2 = await post(body, secret);
    expect(await r2.json()).toEqual({ stored: [], unchanged: ['2026-11-27', '2026-11-28'] });
    const r3 = await post({ ...body, days: [day('2026-11-28', 3)] }, secret);
    expect(await r3.json()).toEqual({ stored: ['2026-11-28'], unchanged: [] });
    const [n] = await sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM bench_submissions WHERE submitter = ${id}`;
    expect(n!.n).toBe(2);
    const roll = await loadRollup(sql, '2026-11-28');
    const mine = roll.filter((r) => r.submitters.includes(id));
    expect(mine).toHaveLength(1);
    expect((mine[0]!.data as { ok: number }).ok).toBe(3);
  });

  it('merges submitters into one rollup row, and a delete takes one out', async () => {
    const a = { id: subId(), s: newBenchSecret() };
    const b = { id: subId(), s: newBenchSecret() };
    await post({ v: 1, submitter: a.id, days: [day('2026-11-20', 2)] }, a.s);
    await post({ v: 1, submitter: b.id, days: [day('2026-11-20', 5)] }, b.s);
    let [row] = await loadRollup(sql, '2026-11-20').then((r) =>
      r.filter((x) => x.day === '2026-11-20'),
    );
    expect(row!.submitters.sort()).toEqual([a.id, b.id].sort());
    expect((row!.data as { ok: number }).ok).toBe(7);

    expect((await del(a.id, 'wrong-secret-wrong-secret-wrong-secret')).status).toBe(403);
    const d = await del(a.id, a.s);
    expect(d.status).toBe(200);
    expect(await d.json()).toEqual({ deleted: ['2026-11-20'] });
    [row] = await loadRollup(sql, '2026-11-20').then((r) =>
      r.filter((x) => x.day === '2026-11-20'),
    );
    expect(row!.submitters).toEqual([b.id]);
    expect((row!.data as { ok: number }).ok).toBe(5);
    // The id is a tombstone now.
    expect((await post({ v: 1, submitter: a.id, days: [day('2026-11-20')] }, a.s)).status).toBe(
      410,
    );
    expect((await del(a.id, a.s)).status).toBe(404);
  });

  it('refuses a wrong secret, a bad body, an old day and a missing bearer', async () => {
    const id = subId();
    const s = newBenchSecret();
    await post({ v: 1, submitter: id, days: [day('2026-11-27')] }, s);
    expect(
      (await post({ v: 1, submitter: id, days: [day('2026-11-27')] }, newBenchSecret())).status,
    ).toBe(403);
    expect(
      (await post({ v: 1, submitter: id, days: [{ ...day('2026-11-27'), boxName: 'x' }] }, s))
        .status,
    ).toBe(400);
    expect((await post({ v: 1, submitter: id, days: [day('2026-09-01')] }, s)).status).toBe(400);
    expect((await post({ v: 1, submitter: id, days: [day('2026-11-29')] }, s)).status).toBe(400);
    const noAuth = new Request('https://agent-box.sh/api/bench', { method: 'POST', body: '{}' });
    expect((await handleBenchPost(noAuth, { sql, ipSalt: SALT })).status).toBe(401);
  });

  it('rate limits one address', async () => {
    const ip = '203.0.113.7';
    let last: Response | null = null;
    for (let i = 0; i <= BENCH_RATE.postsPerHour; i++) {
      last = await post(
        { v: 1, submitter: subId(), days: [day('2026-11-27')] },
        newBenchSecret(),
        ip,
      );
    }
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
