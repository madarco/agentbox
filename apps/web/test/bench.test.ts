import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyHist, histAdd, type BenchDay } from '@agentbox/usage-view';
import { BENCH_DDL, BENCH_MIGRATION } from '@/db/schema.mjs';
import { displayLocation, displayModel, displaySize } from '@/lib/bench/catalog';
import { acceptableDay, benchIpBucket, handleBenchDelete, handleBenchPost } from '@/lib/bench/post';
import { listPrice } from '@/lib/bench/prices';
import { BENCH_CELLS_PER_IP_DAY, BENCH_RATE, loadRollup, scopedIpHash } from '@/lib/bench/store';
import { BENCH_WEIGHT, histQuantile } from '@agentbox/usage-view';
import type { RollupRow } from '@/lib/bench/store';
import { benchView, benchWindow } from '@/lib/bench/view';
import type { Sql } from '@/lib/share/store';

// Runs against a throwaway schema of SHARE_TEST_DATABASE_URL, as the share tests do.
const URL_ = process.env.SHARE_TEST_DATABASE_URL;
const SALT = 'bench-test-salt';
const NOW = Date.parse('2026-11-29T12:00:00Z');
const DAY = '2026-11-27';

const hist = (kind: 'ms' | 'tps' | 'pct' | 'score' | 'mbps', ...v: number[]) =>
  v.reduce((h, x) => histAdd(h, kind, x), emptyHist(kind));

const bootRow = (over: Partial<BenchDay['boot'][number]> = {}): BenchDay['boot'][number] => ({
  provider: 'hetzner',
  size: 'cx23',
  location: 'nbg1',
  agent: 'claude',
  work: '200-399',
  ok: 1,
  failed: 1,
  failedBy: { capacity: 1 },
  failedAt: { provision: 1 },
  total: hist('ms', 60_000),
  steps: { provision: hist('ms', 30_000) },
  ...over,
});

const day = (d: string, over: Partial<BenchDay> = {}): BenchDay => ({
  day: d,
  boot: [bootRow()],
  turns: [],
  resources: [],
  machines: [
    {
      provider: 'hetzner',
      size: 'cx23',
      location: 'nbg1',
      boxes: 1,
      score: hist('score', 260),
      ioW: hist('mbps', 420),
    },
  ],
  ...over,
});

const subId = (): string => randomBytes(16).toString('base64url');
const secret = (): string => randomBytes(32).toString('base64url');
const WIN = { sinceDay: '2026-10-01', untilDay: '2026-11-30' };

describe('acceptableDay', () => {
  it('takes complete days up to 8 days back: older days are closed', () => {
    expect(acceptableDay('2026-11-28', NOW)).toBe(true);
    expect(acceptableDay('2026-11-21', NOW)).toBe(true);
    expect(acceptableDay('2026-11-20', NOW)).toBe(false);
    expect(acceptableDay('2026-11-29', NOW)).toBe(false);
  });

  it('the page reads only closed days', () => {
    const w = benchWindow(NOW);
    expect(acceptableDay(w.untilDay, NOW)).toBe(false);
    expect(w.untilDay).toBe('2026-11-20');
  });
});

describe('benchIpBucket', () => {
  it('counts IPv6 per /48 (one tunnel subscription), IPv4 per address', () => {
    expect(benchIpBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1::/48');
    expect(benchIpBucket('2001:db8:1:ffff::1')).toBe('2001:db8:1::/48');
    expect(benchIpBucket('203.0.113.7')).toBe('203.0.113.7');
  });
});

describe('scopedIpHash', () => {
  it('gives one address unrelated hashes on different days', () => {
    const a = scopedIpHash(SALT, 'day:2026-11-27', '203.0.113.7');
    expect(scopedIpHash(SALT, 'day:2026-11-27', '203.0.113.7')).toBe(a);
    expect(scopedIpHash(SALT, 'day:2026-11-28', '203.0.113.7')).not.toBe(a);
  });
});

describe('display allowlist', () => {
  it('shows public catalog ids and models, anything else as other', () => {
    expect(displaySize('hetzner', 'cx23')).toBe('cx23');
    expect(displayLocation('hetzner', 'visit-scam.example')).toBe('other');
    expect(displaySize('daytona', '2-4-8')).toBe('2-4-8');
    expect(displaySize('daytona', 'acme')).toBe('other');
    expect(displayLocation('docker', 'local')).toBe('local');
    expect(displaySize('hetzner', null)).toBeNull();
    expect(displayModel('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(displayModel('gpt-4o-acme-prod')).toBe('other');
  });

  it('prices the sizes it knows, and none for your own machine', () => {
    expect(listPrice('hetzner', 'cx23')!.usdPerHour).toBeCloseTo(0.0114, 4);
    expect(listPrice('daytona', null)!.size).toBe('2-4-8');
    expect(listPrice('e2b', '2-4')!.usdPerHour).toBeCloseTo(0.1656, 4);
    expect(listPrice('vercel', '2')).toMatchObject({ idleUsdPerHour: expect.any(Number) });
    expect(listPrice('docker', null)).toBeNull();
    // Only allowlisted sizes, and per-location prices only where they exist.
    expect(listPrice('daytona', '99-999-9999')).toBeNull();
    expect(displaySize('daytona', '99-999-9999')).toBe('other');
    expect(listPrice('hetzner', 'cpx22', 'ash')).toBeNull();
    expect(listPrice('hetzner', 'cpx22', 'other')).toBeNull();
    expect(listPrice('hetzner', 'cpx22', 'hel1')!.usdPerHour).toBeCloseTo(0.0312 * 1.0957, 4);
    expect(displaySize('e2b', '2-0.5')).toBe('2-0.5');
    // One size, one spelling: leading zeros are not a public size.
    expect(displaySize('daytona', '02-4-8')).toBe('other');
    expect(displaySize('e2b', '2-04')).toBe('other');
    // No location recorded is AgentBox's default location (nbg1).
    expect(listPrice('hetzner', 'cpx22', null)!.usdPerHour).toBeCloseTo(0.0368 * 1.0957, 4);
    expect(listPrice('e2b', '2-0.5')!.usdPerHour).toBeCloseTo(2 * 0.0504 + 0.5 * 0.0162, 4);
  });
});

describe('benchView', () => {
  const row = (
    d: string,
    contributors: Record<string, string>,
    data: unknown = bootRow(),
  ): RollupRow => ({
    day: d,
    section: 'boot',
    contributors,
    data,
  });

  it('hides a cell with fewer than 3 hubs on every day', () => {
    const v = benchView([row(DAY, { a: '1', b: '2' }), row('2026-11-28', { a: '1', b: '2' })], WIN);
    expect(v.boot).toEqual([]);
    expect(v.hidden).toBe(1);
  });

  it('three ids from one address do not unlock a cell (sybil)', () => {
    const v = benchView([row(DAY, { a: 'same', b: 'same', c: 'same' })], WIN);
    expect(v.boot).toEqual([]);
  });

  it('applies the threshold per day, not to the merged window (n-1 across days)', () => {
    // Two hubs on one day and one other hub on another: no day has three.
    const v = benchView([row(DAY, { a: '1', b: '2' }), row('2026-11-28', { c: '3' })], WIN);
    expect(v.boot).toEqual([]);
    // A day that passes is shown, and a failing day does not mix into it.
    const ok = benchView(
      [
        row(DAY, { a: '1', b: '2', c: '3' }),
        row(
          '2026-11-28',
          { d: '4' },
          bootRow({
            ok: 5,
            failed: 0,
            failedBy: {},
            failedAt: {},
            total: hist('ms', 1, 1, 1, 1, 1),
          }),
        ),
      ],
      WIN,
    );
    expect(ok.boot).toHaveLength(1);
    expect(ok.boot[0]).toMatchObject({ submitters: 3, creates: 2 });
  });

  it('shows foreign sizes and locations as other', () => {
    const v = benchView(
      [row(DAY, { a: '1', b: '2', c: '3' }, bootRow({ location: 'visit-scam.example' }))],
      WIN,
    );
    expect(v.boot[0]!.location).toBe('other');
  });

  it('ranks providers best first per metric', () => {
    const c = { a: '1', b: '2', c: '3' };
    const slow = bootRow({
      provider: 'hetzner',
      ok: 2,
      failed: 0,
      failedBy: {},
      failedAt: {},
      total: hist('ms', 200_000, 210_000),
    });
    const fast = bootRow({
      provider: 'daytona',
      size: null,
      location: 'us',
      ok: 2,
      failed: 0,
      failedBy: {},
      failedAt: {},
      total: hist('ms', 50_000, 55_000),
    });
    const m = (provider: 'hetzner' | 'daytona', score: number, w: number) => ({
      day: DAY,
      section: 'machines' as const,
      contributors: c,
      data: {
        provider,
        size: provider === 'hetzner' ? 'cx23' : null,
        location: provider === 'hetzner' ? 'nbg1' : 'us',
        boxes: 1,
        score: hist('score', score),
        ioW: hist('mbps', w),
      },
    });
    const v = benchView(
      [row(DAY, c, slow), row(DAY, c, fast), m('hetzner', 900, 300), m('daytona', 250, 900)],
      WIN,
    );
    expect(v.rankings.boot.bars.map((b) => b.provider)).toEqual(['daytona', 'hetzner']);
    expect(v.rankings.cpu.bars.map((b) => b.provider)).toEqual(['hetzner', 'daytona']);
    expect(v.rankings.io.bars.map((b) => b.provider)).toEqual(['daytona', 'hetzner']);
    expect(v.rankings.cost.bars.map((b) => b.provider)).toEqual(['hetzner', 'daytona']);
    expect(v.rankings.boot.bars[1]).toMatchObject({ size: 'cx23', location: 'nbg1' });
  });
});

describe('POST /api/bench without a database', () => {
  it('answers 503 without a database or BENCH_IP_SALT', async () => {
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

  const post = (body: unknown, sec: string, ip = freshIp()) =>
    handleBenchPost(
      new Request('https://agent-box.sh/api/bench', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-real-ip': ip,
          authorization: `Bearer ${sec}`,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      { sql, ipSalt: SALT, now: () => NOW },
    );
  const del = (id: string, sec: string, ip = freshIp()) =>
    handleBenchDelete(
      new Request(`https://agent-box.sh/api/bench/${id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${sec}`, 'x-real-ip': ip },
      }),
      id,
      { sql, ipSalt: SALT },
    );
  const cell = async (d: string, section = 'boot') =>
    (await loadRollup(sql, d, d)).filter((r) => r.section === section);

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
    expect(await loadRollup(sql, '2026-01-01', '2026-12-31')).toEqual([]);
  });

  it('stores a submission, de-duplicates a retry and moves the rollup by the change', async () => {
    const id = subId();
    const s = secret();
    const body = { v: 1, submitter: id, days: [day('2026-11-26'), day('2026-11-28')] };
    expect(await (await post(body, s)).json()).toEqual({
      stored: ['2026-11-26', '2026-11-28'],
      unchanged: [],
    });
    expect(await (await post(body, s)).json()).toEqual({
      stored: [],
      unchanged: ['2026-11-26', '2026-11-28'],
    });
    const changed = day('2026-11-28', { boot: [bootRow({ ok: 3, total: hist('ms', 1, 2, 3) })] });
    expect(await (await post({ ...body, days: [changed] }, s)).json()).toEqual({
      stored: ['2026-11-28'],
      unchanged: [],
    });
    const [c] = await cell('2026-11-28');
    expect((c!.data as { ok: number }).ok).toBe(3);
    expect(Object.keys(c!.contributors)).toEqual([id]);
    // Dates only: nothing finer than the day is stored about the post.
    const [r] = await sql<
      { received_on: string }[]
    >`SELECT received_on::text FROM bench_submissions WHERE submitter = ${id} LIMIT 1`;
    expect(r!.received_on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const cols = await sql<{ data_type: string }[]>`
      SELECT data_type FROM information_schema.columns
      WHERE table_schema = ${schema} AND table_name IN ('bench_submitters', 'bench_submissions')
        AND column_name IN ('created_on', 'received_on', 'deleted_on')`;
    expect(new Set(cols.map((x) => x.data_type))).toEqual(new Set(['date']));
  });

  it('caps one hub per cell and day: a flood of failures cannot take a provider to 100%', async () => {
    const real = { id: subId(), s: secret() };
    await post(
      {
        v: 1,
        submitter: real.id,
        days: [
          day('2026-11-25', {
            boot: [
              bootRow({
                ok: 40,
                failed: 0,
                failedBy: {},
                failedAt: {},
                total: hist('ms', ...Array<number>(40).fill(60_000)),
                steps: {},
              }),
            ],
          }),
        ],
      },
      real.s,
    );
    const flood = { id: subId(), s: secret() };
    await post(
      {
        v: 1,
        submitter: flood.id,
        days: [
          day('2026-11-25', {
            boot: [
              bootRow({
                ok: 0,
                failed: 2000,
                failedBy: { capacity: 2000 },
                failedAt: { provision: 2000 },
                total: undefined,
                steps: {},
              }),
            ],
          }),
        ],
      },
      flood.s,
    );
    const [c] = await cell('2026-11-25');
    const d = c!.data as { ok: number; failed: number };
    expect(d.failed).toBe(BENCH_WEIGHT.boot.cap); // the flood weighs one capped hub at most
    expect(d.ok).toBe(40);
    // Taking it back out restores the cell exactly.
    await del(flood.id, flood.s);
    const [after] = await cell('2026-11-25');
    expect(after!.data).toMatchObject({ ok: 40, failed: 0 });
  });

  it('takes a hub out by exactly what it added, even a capped one', async () => {
    const a = { id: subId(), s: secret() };
    const b = { id: subId(), s: secret() };
    const odd = bootRow({
      ok: 3,
      failed: 97,
      failedBy: { capacity: 97 },
      failedAt: { provision: 97 },
      total: hist('ms', 1, 300, 6000),
      steps: { provision: hist('ms', 1, 300, 6000) },
    });
    await post({ v: 1, submitter: a.id, days: [day('2026-11-22')] }, a.s);
    const [before] = await cell('2026-11-22');
    await post({ v: 1, submitter: b.id, days: [day('2026-11-22', { boot: [odd] })] }, b.s);
    // The rollup cell parses as a rollup row (sums over hubs, after capping).
    const [mid] = await cell('2026-11-22');
    expect(
      benchView([{ ...mid!, contributors: { x: '1', y: '2', z: '3' } }], WIN).boot,
    ).toHaveLength(1);
    await del(b.id, b.s);
    const [after] = await cell('2026-11-22');
    expect(after!.data).toEqual(before!.data);
  });

  it('db:migrate replaces the empty first bench tables, and refuses non-empty ones', async () => {
    const s2 = `bench_old_${randomBytes(4).toString('hex')}`;
    const old = postgres(URL_!, { max: 1, onnotice: () => {}, connection: { search_path: s2 } });
    try {
      await admin.unsafe(`CREATE SCHEMA ${s2}`);
      await old.unsafe(`
        CREATE TABLE bench_submitters (id text PRIMARY KEY, secret_hash text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz);
        CREATE TABLE bench_submissions (submitter text NOT NULL REFERENCES bench_submitters (id),
          day date NOT NULL, data jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (submitter, day));
        CREATE TABLE bench_posts (ip_hash text NOT NULL, at timestamptz NOT NULL DEFAULT now());
        CREATE TABLE bench_rollup (day date NOT NULL, section text NOT NULL, key text NOT NULL,
          submitters text[] NOT NULL, data jsonb NOT NULL, PRIMARY KEY (day, section, key));`);
      // Before the migration the page reads an older shape as empty, not a 500.
      expect(await loadRollup(old, '2026-01-01', '2026-12-31')).toEqual([]);
      await old.unsafe(BENCH_MIGRATION);
      await old.unsafe(BENCH_MIGRATION);
      const cols = await old<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = ${s2} AND table_name = 'bench_rollup' ORDER BY column_name`;
      expect(cols.map((c) => c.column_name)).toContain('contributors');
      await old.unsafe(BENCH_DDL);
    } finally {
      await old.end();
      await admin.unsafe(`DROP SCHEMA ${s2} CASCADE`);
    }
  });

  it('one address with many ids and many rows weighs at most one capped hub in a cell', async () => {
    const d = '2026-11-21';
    const real = () =>
      bootRow({
        provider: 'vercel',
        size: '2',
        location: 'iad1',
        ok: 10,
        failed: 0,
        failedBy: {},
        failedAt: {},
        total: hist('ms', ...Array<number>(10).fill(60_000)),
        steps: {},
      });
    // Three real hubs, three addresses: 30 creates at 60 s.
    for (let i = 0; i < 3; i++)
      await post(
        { v: 1, submitter: subId(), days: [day(d, { boot: [real()], machines: [] })] },
        secret(),
        `192.0.2.${String(10 + i)}`,
      );
    // One address, five ids, each 100 rows of made-up sizes, every create 10 min.
    const flood = Array.from({ length: 100 }, (_, i) =>
      bootRow({
        provider: 'vercel',
        size: `x${String(i)}`,
        location: 'iad1',
        ok: 100,
        failed: 0,
        failedBy: {},
        failedAt: {},
        total: hist('ms', ...Array<number>(100).fill(600_000)),
        steps: {},
      }),
    );
    for (let i = 0; i < 5; i++) {
      const r = await post(
        { v: 1, submitter: subId(), days: [day(d, { boot: flood, machines: [] })] },
        secret(),
        '198.51.100.200',
      );
      expect(r.status).toBe(200);
    }
    const cells = await cell(d);
    // The made-up sizes fold into one `other` cell, not 100 rows each.
    const other = cells.filter((c) => (c.data as { size: string | null }).size === 'other');
    expect(other).toHaveLength(1);
    const o = other[0]!.data as { ok: number };
    expect(o.ok).toBe(BENCH_WEIGHT.boot.cap); // 5 ids x 10000 creates count as one hub's 100
    // The real hubs' cell is untouched, and its median stays 60 s.
    const realCell = cells.find((c) => (c.data as { size: string | null }).size === '2')!;
    const rc = realCell.data as { ok: number; total: number[] };
    expect(rc.ok).toBe(30);
    expect(histQuantile(rc.total, 'ms', 0.5)).toBeLessThan(90_000);
    expect(new Set(Object.values(other[0]!.contributors)).size).toBe(1);
  });

  it('caps the distinct cells one address feeds per day', async () => {
    const d = '2026-11-22';
    const ip = '198.51.100.201';
    const turns = (from: number) =>
      Array.from({ length: 100 }, (_, i) => ({
        provider: 'docker' as const,
        size: null,
        location: 'local',
        agent: 'claude' as const,
        work: 'unknown' as const,
        model: `claude-opus-1-${String(from + i)}`,
        turns: 1,
        measured: 0,
        errors: {},
        fatal: 0,
      }));
    const at = (from: number, id = subId(), s2 = secret()) =>
      post(
        { v: 1, submitter: id, days: [day(d, { boot: [], machines: [], turns: turns(from) })] },
        s2,
        ip,
      );
    const a = { id: subId(), s: secret() };
    expect((await at(0, a.id, a.s)).status).toBe(200);
    expect((await at(100)).status).toBe(200);
    expect(BENCH_CELLS_PER_IP_DAY).toBe(200);
    // A third id from the address: that day is left out, the post still answers.
    const r = await at(200);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ stored: [], refused: [d] });
    const count = async () =>
      (
        await sql<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM bench_rollup WHERE day = ${d} AND section = 'turns'`
      )[0]!.n;
    expect(await count()).toBe(200);
    // A re-post that feeds other cells releases the ones it no longer feeds.
    expect(await (await at(300, a.id, a.s)).json()).toMatchObject({ stored: [d] });
    expect(await count()).toBe(200);
    // Deleting the submitter frees its cells for the address.
    await del(a.id, a.s);
    expect(await (await at(400)).json()).toMatchObject({ stored: [d] });
  });

  it('reads the newest days first', async () => {
    const all = await loadRollup(sql, '2026-01-01', '2026-12-31');
    const days = all.map((r) => r.day);
    expect(days).toEqual([...days].sort().reverse());
  });

  it('records each contributor with its IP hash for that day', async () => {
    const ip = '198.51.100.9';
    const ids = [subId(), subId(), subId()];
    for (const id of ids)
      await post({ v: 1, submitter: id, days: [day('2026-11-24')] }, secret(), ip);
    const [c] = await cell('2026-11-24');
    expect(new Set(Object.values(c!.contributors)).size).toBe(1);
    // ...which the page counts as one hub (sybil).
    expect(benchView(await loadRollup(sql, '2026-11-24', '2026-11-24'), WIN).boot).toEqual([]);
  });

  it('deletes with the secret, answers one 403 for unknown and wrong, tombstones the id', async () => {
    const a = { id: subId(), s: secret() };
    await post({ v: 1, submitter: a.id, days: [day('2026-11-23')] }, a.s);
    expect((await del(a.id, secret())).status).toBe(403);
    expect((await del(subId(), secret())).status).toBe(403);
    const d = await del(a.id, a.s);
    expect(await d.json()).toEqual({ deleted: ['2026-11-23'] });
    expect(await cell('2026-11-23')).toEqual([]);
    expect((await post({ v: 1, submitter: a.id, days: [day('2026-11-23')] }, a.s)).status).toBe(
      410,
    );
  });

  it('refuses a wrong secret, a bad body, a closed day and a missing bearer', async () => {
    const id = subId();
    const s = secret();
    await post({ v: 1, submitter: id, days: [day(DAY)] }, s);
    expect((await post({ v: 1, submitter: id, days: [day(DAY)] }, secret())).status).toBe(403);
    expect(
      (await post({ v: 1, submitter: id, days: [{ ...day(DAY), boxName: 'x' }] }, s)).status,
    ).toBe(400);
    expect((await post({ v: 1, submitter: id, days: [day('2026-11-15')] }, s)).status).toBe(400);
    expect((await post({ v: 1, submitter: id, days: [day('2026-11-29')] }, s)).status).toBe(400);
    const noAuth = new Request('https://agent-box.sh/api/bench', { method: 'POST', body: '{}' });
    expect((await handleBenchPost(noAuth, { sql, ipSalt: SALT })).status).toBe(401);
  });

  it('rate limits one address, deletes included, and keeps no post older than the window', async () => {
    const ip = '203.0.113.7';
    let last: Response | null = null;
    for (let i = 0; i < BENCH_RATE.postsPerHour; i++) {
      last = await post({ v: 1, submitter: subId(), days: [day(DAY)] }, secret(), ip);
    }
    expect(last!.status).toBe(200);
    expect((await post({ v: 1, submitter: subId(), days: [day(DAY)] }, secret(), ip)).status).toBe(
      429,
    );
    // Deletes have their own budget: an opt-out never waits on the day's posts...
    expect((await del(subId(), secret(), ip)).status).toBe(403);
    // ...but are limited too.
    for (let i = 1; i < BENCH_RATE.postsPerHour; i++) await del(subId(), secret(), ip);
    const refused = await del(subId(), secret(), ip);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    await sql`UPDATE bench_posts SET at = now() - interval '2 hours'`;
    await post({ v: 1, submitter: subId(), days: [day(DAY)] }, secret(), freshIp());
    const [n] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM bench_posts`;
    expect(n!.n).toBe(1);
  });
});
