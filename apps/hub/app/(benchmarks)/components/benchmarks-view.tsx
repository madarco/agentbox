'use client';

// /benchmarks (docs/sandbox-benchmark-plan.md, Phases 4 and 6b): the provider
// ranking from this hub's own boxes (the chart agent-box.sh/bench leads with),
// boot time and failure rates by placement, agent throughput and model API
// errors, and one box's resource timeline; the header holds the opt-in
// anonymous benchmark's switch. Calls the contract through the typed RPC
// client. `?box=<id>` picks the timeline's box, so a box page
// can link here.

import {
  benchProviderName,
  type ChartMetric,
  type RankMetric,
  type Rankings,
} from '@agentbox/usage-view';
import { BenchProviderLogo, BenchRanking } from '@agentbox/usage-view/react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ORPCError } from '@orpc/client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { hubRpc } from '@/lib/orpc-client';
import {
  bucketFlags,
  bucketState,
  PERF_FLAG_LABELS,
  PERF_STATE_LABELS,
  throttledShare,
  type FlaggableBucket,
  type PerfFlag,
  type PerfState,
} from '@/lib/perf-flags';
import { EmptyBox } from '@/components/empty-box';
import { SectionLabel } from '@/components/section-label';
import {
  fmtNum,
  Legend,
  RankedBars,
  StateBand,
  TableToggle,
  TimeChart,
  type Series,
  type Shade,
} from './perf-charts';
import { BenchShareDialog, type BenchPreview } from './bench-share-dialog';
import { LabSection } from './lab-section';

// ── wire types (the routes' payloads, as far as the page reads them) ──

interface Spread {
  n: number;
  p50: number | null;
  p90: number | null;
}
interface BootGroup {
  provider: string;
  size: string | null;
  location: string | null;
  ready: number;
  totalMs: Spread;
  steps: Array<Spread & { step: string }>;
}
interface FailureGroup {
  provider: string;
  ready: number;
  failed: number;
  configFailed: number;
  failureRate: number | null;
  errors: Record<string, number>;
  steps: Record<string, number>;
}
interface OpGroup {
  provider: string;
  op: string;
  ok: number;
  failed: number;
  errors: Record<string, number>;
  ms: Spread;
}
interface BootReport {
  minSamples: number;
  groups: BootGroup[];
  failures: FailureGroup[];
  ops: OpGroup[];
  truncated: boolean;
}
interface TurnGroup {
  agent: string;
  model: string | null;
  provider: string | null;
  location: string | null;
  turns: number;
  measured: number;
  tps: { p10: number; p50: number; p90: number } | null;
  ttftMs: { p50: number; n: number } | null;
  errors: Record<string, number>;
  fatalErrors: number;
}
interface ThroughputReport {
  model: string | null;
  models: Array<{ model: string; turns: number }>;
  minSamples: number;
  series: Array<{
    provider: string | null;
    location: string | null;
    turns: number;
    measured: number;
    tps: Spread;
    errors: number;
    points: Array<{
      t: string;
      turns: number;
      measured: number;
      tpsP50: number | null;
      errors: number;
      planLimit: number;
      errorRate: number | null;
    }>;
  }>;
}
interface BoxRow {
  id: string;
  name: string | null;
  provider: string | null;
  minute: string;
  cpus: number;
  use?: number;
  steal: number;
  throttled?: number;
  memUsed?: number;
  activity: PerfState;
  flags: PerfFlag[];
  minutes: number;
  flagged: Partial<Record<PerfFlag, number>>;
  score?: { score: number; at: string };
}
type MMA = { min: number; avg: number; max: number };
interface Bucket extends FlaggableBucket {
  minute: string;
  dtMs: number;
  cpus: number;
  busy: MMA;
  steal: MMA;
  iow: MMA;
  use?: MMA;
  disk?: { rB: number; wB: number; dev: string | null };
  memAvailMiB?: MMA;
  memTotalMiB?: number;
  psi?: Partial<Record<'cpu' | 'io' | 'mem', { some: MMA; full: MMA }>>;
  agentShare?: { working: number; model: number; tools: number; idle: number };
}
interface BoxPerf {
  buckets: Bucket[];
  scores: Array<{ at: string; score: number; ms: number }>;
}

/**
 * Load `key`'s data with `fetcher` now and every 30 s; refetch when the key
 * changes (null: nothing to load). `keep` holds the previous answer while a new
 * key loads (a dropdown fed by it does not empty); `fresh` says whether `data`
 * answers the current key.
 */
function usePoll<T>(
  path: string | null,
  fetcher: () => Promise<unknown>,
  opts: { keep?: boolean } = {},
): { data: T | null; error: string | null; fresh: boolean } {
  const [state, setState] = useState<{ path: string; data: T } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keep = opts.keep ?? false;
  // The latest closure, so a new render's fetcher does not restart the poll.
  const latest = useRef(fetcher);
  latest.current = fetcher;
  useEffect(() => {
    if (!keep) setState(null);
    setError(null);
    if (!path) return;
    // A response for a path the page has moved off is dropped, so a slow fetch
    // never overwrites the newer selection.
    let live = true;
    const load = async (): Promise<void> => {
      try {
        const body = (await latest.current()) as T;
        if (live) {
          setState({ path, data: body });
          setError(null);
        }
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [path, keep]);
  return { data: state?.data ?? null, error, fresh: state !== null && state.path === path };
}

const RANGES = [
  { id: '24h', label: '24 h' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
] as const;

const BOX_RANGES = [
  { id: '1h', label: '1 h' },
  { id: '6h', label: '6 h' },
  { id: '24h', label: '24 h' },
] as const;

// Fixed order, so a series keeps its colour whatever the filter shows.
const SERIES = Array.from({ length: 8 }, (_, i) => `var(--series-${String(i + 1)})`);

const STATE_COLORS: Record<PerfState, string> = {
  boot: 'var(--amber)',
  failed: 'var(--red)',
  agent: 'var(--series-1)',
  idle: 'var(--grid)',
};

const placement = (g: {
  provider: string | null;
  size?: string | null;
  location: string | null;
}): string =>
  [g.provider ?? 'unknown', g.size, g.location ?? 'unknown location'].filter(Boolean).join(' · ');

/** A provider's logo and name, with its size and location after it, muted. */
function Placement({
  g,
  logo = 18,
}: {
  /** Without `location` (a per-provider row) only the provider shows. */
  g: { provider: string | null; size?: string | null; location?: string | null };
  logo?: number;
}) {
  const where = g.location === undefined ? null : (g.location ?? 'unknown location');
  const rest = [g.size, where].filter(Boolean).join(' · ');
  if (!g.provider || g.provider === 'unknown')
    return <span>{[g.provider ?? 'unknown', rest].filter(Boolean).join(' · ')}</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <BenchProviderLogo id={g.provider} name={benchProviderName(g.provider)} size={logo} />
      <span className="truncate">
        <span className="font-medium">{benchProviderName(g.provider)}</span>
        {rest ? <span className="font-normal text-muted-foreground"> · {rest}</span> : null}
      </span>
    </span>
  );
}

function secs(ms: number | null): string {
  if (ms === null) return '-';
  return ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 1000).toFixed(1)} s`;
}

function topErrors(errors: Record<string, number>, n = 3): string {
  const e = Object.entries(errors).sort((a, b) => b[1] - a[1]);
  return e.length
    ? e
        .slice(0, n)
        .map(([k, v]) => `${k} ${String(v)}`)
        .join(', ')
    : '-';
}

export function BenchmarksView() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>('7d');
  const lab = useLabEnabled();
  const setBox = (id: string): void => {
    const q = new URLSearchParams(params.toString());
    if (id) q.set('box', id);
    else q.delete('box');
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  };
  return (
    <div className="mx-auto w-full max-w-[1240px] px-6 pb-16 pt-7 max-sm:px-4 max-sm:pt-5">
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 basis-[28rem] grow">
          <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.025em]">
            Benchmarks{' '}
            <span className="serif text-[30px] text-[var(--green-ink)]">of your boxes</span>
          </h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            How the sandbox providers compare on your own boxes, how long boxes take to boot and how
            often they fail, how fast the agents run, and where a slow box spends its time. Measured
            on this hub only; every figure shows its sample count.
          </p>
        </div>
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <ShareButton />
          {RANGES.map((r) => (
            <Button
              key={r.id}
              size="sm"
              variant={range === r.id ? 'default' : 'outline'}
              onClick={() => setRange(r.id)}
            >
              {r.label}
            </Button>
          ))}
        </div>
      </div>
      <RankingSection range={range} lab={lab} />
      <BootSection range={range} />
      <ThroughputSection range={range} />
      <BoxSection boxId={params.get('box')} onBox={setBox} />
      {lab ? <LabSection /> : null}
    </div>
  );
}

function Problem({ title, error }: { title: string; error: string }) {
  return (
    <EmptyBox>
      <div>{title}</div>
      <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
    </EmptyBox>
  );
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <EmptyBox>
      <div>{title}</div>
      <div className="mt-1.5 max-w-[34rem] text-xs text-muted-foreground">{children}</div>
    </EmptyBox>
  );
}

// ── ranking ──

interface RankingReport {
  minSpread: number;
  rankings: Rankings;
}

const RANK_EMPTY: Record<ChartMetric, string> = {
  perf: 'No size on this hub has both a work score and a disk probe in this window. A box measures both once it is idle.',
  boot: 'No box came up on this hub in this window. Create one and its boot time shows here.',
  cpu: 'No box on this hub reported a work score in this window. A box measures it once it is idle.',
  io: 'No box on this hub reported a disk probe in this window. A box runs one per boot, once it is idle.',
  cost: 'No box in this window ran on a provider with a list price. Docker and remote Docker run on your own machine.',
};

const RANK_CAPTIONS: Partial<Record<RankMetric, string>> = {
  cost: 'List price per hour of the size on each bar (the busiest size this hub ran that has a public price), fully busy. Not what you paid. Docker and remote Docker run on your own machine and are left out. Lower is better.',
};

const SOURCES = [
  { id: 'all', label: 'Both' },
  { id: 'boxes', label: 'Your boxes' },
  { id: 'lab', label: 'Lab' },
] as const;

/**
 * Whether this hub runs the owner-only lab benchmark (`AGENTBOX_BENCH_LAB`,
 * docs/bench-lab-plan.md): its routes answer 404 when it does not, and then the
 * page shows nothing about it.
 */
function useLabEnabled(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    // Re-checked every minute: the switch can be turned off while the page is open.
    const probe = (): void => {
      hubRpc.benchmarks
        .labRuns({ limit: 1 })
        .then(() => live && setOn(true))
        // A refusal (404 with the switch off) hides the lab; a network error keeps the last answer.
        .catch((e: unknown) => live && e instanceof ORPCError && setOn(false));
    };
    probe();
    const t = setInterval(probe, 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  return on;
}

function RankingSection({ range, lab }: { range: string; lab: boolean }) {
  const [picked, setSource] = useState<(typeof SOURCES)[number]['id']>('all');
  const source = lab ? picked : 'all';
  const { data, error } = usePoll<RankingReport>(
    `ranking:${range}:${source}`,
    () => hubRpc.benchmarks.ranking({ since: range, ...(source === 'all' ? {} : { source }) }),
    { keep: true },
  );
  // Which boxes the ranking reads: lab runs (docs/bench-lab-plan.md) are this
  // hub's boxes too, so the switch splits them out.
  const switcher = (
    <div className="mt-6 flex items-center gap-1.5 text-[12px]">
      <span className="mr-1 text-muted-foreground">Data from</span>
      {SOURCES.map((s) => (
        <Button
          key={s.id}
          size="sm"
          variant={source === s.id ? 'default' : 'outline'}
          onClick={() => setSource(s.id)}
        >
          {s.label}
        </Button>
      ))}
    </div>
  );
  if (error && !data)
    return (
      <div className="mt-6">
        <Problem title="Couldn’t load the ranking." error={error} />
      </div>
    );
  if (!data) return <div className="mt-6 text-sm text-muted-foreground">Loading…</div>;
  return (
    <>
      {lab ? switcher : null}
      <BenchRanking
        rankings={data.rankings}
        winners
        className={lab ? 'mt-3' : 'mt-6'}
        emptyMessage={(m) => RANK_EMPTY[m]}
        captions={RANK_CAPTIONS}
        hiddenMessage={(n, m) =>
          m === 'cost'
            ? `${String(n)} more provider${n === 1 ? '' : 's'} ran only sizes with no list price.`
            : `${String(n)} more provider${n === 1 ? '' : 's'} with boxes here ${n === 1 ? 'has' : 'have'} no samples for this metric yet.`
        }
      />
    </>
  );
}

// ── anonymous benchmark sharing ──

function ShareButton() {
  const [preview, setPreview] = useState<BenchPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(() => {
    hubRpc.benchmarks
      .sharePreview()
      .then((p) => {
        setPreview(p as BenchPreview);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(load, [load]);
  const on = preview?.share === 'on';
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!preview && !error}
        title={error ? `${error} (click to retry)` : undefined}
        // Without a preview the click retries: the sender may be back.
        onClick={() => (preview ? setOpen(true) : load())}
      >
        <Icons.share />
        Share anonymous data
        <span
          className={`ml-0.5 rounded px-1.5 py-px font-mono text-[10.5px] ${on ? 'bg-[var(--green-soft)] text-[var(--green-ink)]' : 'bg-secondary text-muted-foreground'}`}
        >
          {preview ? (on ? 'on' : 'off') : error ? 'unavailable' : '…'}
        </span>
      </Button>
      {open && preview ? (
        <BenchShareDialog preview={preview} onClose={() => setOpen(false)} onChanged={load} />
      ) : null}
    </>
  );
}

// ── boot ──

function BootSection({ range }: { range: string }) {
  const { data, error } = usePoll<BootReport>(`boot:${range}`, () =>
    hubRpc.benchmarks.boot({ since: range }),
  );
  const [asTable, setAsTable] = useState(false);
  return (
    <>
      <SectionLabel
        right={
          data ? <TableToggle asTable={asTable} onToggle={() => setAsTable((v) => !v)} /> : null
        }
      >
        Boot time and failures
      </SectionLabel>
      {error ? (
        <Problem title="Couldn’t load boot times." error={error} />
      ) : !data ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : data.groups.length === 0 && data.failures.length === 0 ? (
        <Empty title="No box created in this window.">
          Every create is timed step by step. Create a box (<code>agentbox create</code> or New box)
          and its boot time shows here, by provider, size and location.
        </Empty>
      ) : asTable ? (
        <BootTable data={data} />
      ) : (
        <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
          <Card className="p-4 px-5">
            <div className="mb-3 text-[12px] text-muted-foreground">
              Boot time, p50 bar and p90 tick. Percentiles need {data.minSamples} boots.
            </div>
            <RankedBars
              unit="s"
              empty={`fewer than ${String(data.minSamples)} boots`}
              rows={[...data.groups]
                .sort((a, b) => (a.totalMs.p50 ?? Infinity) - (b.totalMs.p50 ?? Infinity))
                .map((g) => ({
                  key: placement(g),
                  label: placement(g),
                  node: <Placement g={g} />,
                  value: g.totalMs.p50 !== null ? g.totalMs.p50 / 1000 : null,
                  tick: g.totalMs.p90 !== null ? g.totalMs.p90 / 1000 : null,
                  note:
                    g.totalMs.p50 !== null
                      ? `${secs(g.totalMs.p50)} · p90 ${secs(g.totalMs.p90)} · n ${String(g.totalMs.n)}`
                      : `n ${String(g.totalMs.n)}`,
                }))}
            />
          </Card>
          <Card className="p-4 px-5">
            <div className="mb-3 text-[12px] text-muted-foreground">
              Create failure rate per provider (a failed create often never got a size or location).
              Your own configuration errors, such as a location that does not exist, are counted
              apart.
            </div>
            <div className="flex flex-col gap-2">
              {data.failures.map((g) => {
                const rate = g.failureRate ?? 0;
                return (
                  <div
                    key={g.provider}
                    className="grid grid-cols-[minmax(0,14rem)_1fr_auto] items-center gap-3 text-[12.5px] max-sm:grid-cols-[1fr_auto]"
                  >
                    <div className="min-w-0 truncate">
                      <Placement g={{ provider: g.provider }} />
                    </div>
                    <div
                      className="h-1.5 overflow-hidden rounded-full bg-muted max-sm:col-span-2 max-sm:row-start-2"
                      title={topErrors(g.errors)}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${String(rate * 100)}%`, background: 'var(--red)' }}
                      />
                    </div>
                    <div
                      className="text-right tabular-nums text-muted-foreground"
                      title={topErrors(g.errors, 10)}
                    >
                      {g.failureRate === null
                        ? '-'
                        : `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`}{' '}
                      · {g.failed}/{g.ready + g.failed}
                      {g.configFailed ? ` · ${String(g.configFailed)} config` : ''}
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        </div>
      )}
      {data && data.ops.length > 0 && !asTable ? (
        <Card className="mt-3 overflow-x-auto">
          <table className="w-full text-[12.5px] tabular-nums">
            <thead className="text-left text-[12px] text-muted-foreground">
              <tr>
                <th className="px-5 py-2 font-normal">Provider</th>
                <th className="px-2 py-2 font-normal">Op</th>
                <th className="px-2 py-2 text-right font-normal">p50</th>
                <th className="px-2 py-2 text-right font-normal">p90</th>
                <th className="px-2 py-2 text-right font-normal">Done</th>
                <th className="px-2 py-2 text-right font-normal">Failed</th>
                <th className="px-5 py-2 font-normal">Why</th>
              </tr>
            </thead>
            <tbody>
              {data.ops.map((o) => (
                <tr key={`${o.provider}:${o.op}`} className="border-t border-border/60">
                  <td className="px-5 py-1.5">
                    <Placement g={{ provider: o.provider }} />
                  </td>
                  <td className="px-2 py-1.5">{o.op}</td>
                  <td className="px-2 py-1.5 text-right">{secs(o.ms.p50)}</td>
                  <td className="px-2 py-1.5 text-right">{secs(o.ms.p90)}</td>
                  <td className="px-2 py-1.5 text-right">{o.ok}</td>
                  <td className="px-2 py-1.5 text-right">{o.failed}</td>
                  <td className="px-5 py-1.5 text-muted-foreground">{topErrors(o.errors)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : null}
    </>
  );
}

function BootTable({ data }: { data: BootReport }) {
  const steps = [...new Set(data.groups.flatMap((g) => g.steps.map((s) => s.step)))];
  const head = 'text-left text-[12px] text-muted-foreground';
  return (
    <div className="flex flex-col gap-3">
      <Card className="overflow-x-auto">
        <table className="w-full text-[12.5px] tabular-nums">
          <thead className={head}>
            <tr>
              <th className="px-5 py-2 font-normal">Placement</th>
              <th className="px-2 py-2 text-right font-normal">Ready</th>
              <th className="px-2 py-2 text-right font-normal">Total p50 / p90</th>
              {steps.map((s) => (
                <th key={s} className="px-2 py-2 text-right font-normal">
                  {s}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.groups.map((g) => (
              <tr key={placement(g)} className="border-t border-border/60">
                <td className="px-5 py-1.5">
                  <Placement g={g} />
                </td>
                <td className="px-2 py-1.5 text-right">{g.ready}</td>
                <td className="px-2 py-1.5 text-right">
                  {secs(g.totalMs.p50)} / {secs(g.totalMs.p90)}{' '}
                  <span className="text-muted-foreground">n {g.totalMs.n}</span>
                </td>
                {steps.map((s) => {
                  const st = g.steps.find((x) => x.step === s);
                  return (
                    <td
                      key={s}
                      className="px-2 py-1.5 text-right"
                      title={st ? `n ${String(st.n)}` : ''}
                    >
                      {st
                        ? st.p50 !== null
                          ? `${secs(st.p50)} / ${secs(st.p90)}`
                          : `n ${String(st.n)}`
                        : '-'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card className="overflow-x-auto">
        <table className="w-full text-[12.5px] tabular-nums">
          <thead className={head}>
            <tr>
              <th className="px-5 py-2 font-normal">Provider</th>
              <th className="px-2 py-2 text-right font-normal">Ready</th>
              <th className="px-2 py-2 text-right font-normal">Failed</th>
              <th className="px-2 py-2 text-right font-normal">Rate</th>
              <th className="px-2 py-2 font-normal">Why</th>
              <th className="px-5 py-2 font-normal">Failed at step</th>
            </tr>
          </thead>
          <tbody>
            {data.failures.map((g) => (
              <tr key={g.provider} className="border-t border-border/60">
                <td className="px-5 py-1.5">
                  <Placement g={{ provider: g.provider }} />
                </td>
                <td className="px-2 py-1.5 text-right">{g.ready}</td>
                <td className="px-2 py-1.5 text-right">
                  {g.failed}
                  {g.configFailed ? ` (+${String(g.configFailed)} config)` : ''}
                </td>
                <td className="px-2 py-1.5 text-right">
                  {g.failureRate === null ? '-' : `${(g.failureRate * 100).toFixed(1)}%`}
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">{topErrors(g.errors, 10)}</td>
                <td className="px-5 py-1.5 text-muted-foreground">{topErrors(g.steps, 10)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

// ── throughput ──

function ThroughputSection({ range }: { range: string }) {
  const turns = usePoll<{ groups: TurnGroup[]; minTokens: number }>(`turns:${range}`, () =>
    hubRpc.benchmarks.turns({ since: range }),
  );
  const [model, setModel] = useState('');
  const series = usePoll<ThroughputReport>(
    `throughput:${range}:${model}`,
    () => hubRpc.benchmarks.throughput({ since: range, ...(model ? { model } : {}) }),
    { keep: true },
  );
  // A model picked in another window may have no turn in this one: fall back to
  // the window's top model rather than show a name the list does not hold.
  useEffect(() => {
    if (model && series.fresh && !series.data?.models.some((m) => m.model === model)) {
      setModel('');
    }
  }, [model, series.fresh, series.data]);
  const groups = turns.data?.groups ?? [];
  return (
    <>
      <SectionLabel>Agent throughput and model API errors</SectionLabel>
      {turns.error ? (
        <Problem title="Couldn’t load agent throughput." error={turns.error} />
      ) : !turns.data ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : groups.length === 0 ? (
        <Empty title="No agent turn in this window.">
          Throughput comes from the session transcripts the hub records. Run an agent turn in a box,
          or record this PC&apos;s own sessions with <code>agentbox sessions host on</code>.
        </Empty>
      ) : (
        <>
          <Card className="overflow-x-auto">
            <table className="w-full text-[12.5px] tabular-nums">
              <thead className="text-left text-[12px] text-muted-foreground">
                <tr>
                  <th className="px-5 py-2 font-normal">Agent · model</th>
                  <th className="px-2 py-2 font-normal">Placement</th>
                  <th className="px-2 py-2 text-right font-normal">Turns</th>
                  <th
                    className="px-2 py-2 text-right font-normal"
                    title={`over turns with ${String(turns.data.minTokens)}+ output tokens`}
                  >
                    Tokens/s p10 / p50 / p90
                  </th>
                  <th className="px-2 py-2 text-right font-normal">TTFT p50</th>
                  <th className="px-5 py-2 font-normal">API errors</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <tr
                    key={`${g.agent}:${g.model ?? ''}:${g.provider ?? ''}:${g.location ?? ''}`}
                    className="border-t border-border/60"
                  >
                    <td className="px-5 py-1.5 font-medium">
                      {g.agent} ·{' '}
                      <span className="font-mono text-[12px]">{g.model ?? 'unknown model'}</span>
                    </td>
                    <td className="px-2 py-1.5">
                      <Placement g={g} />
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {g.turns}{' '}
                      <span className="text-muted-foreground">({g.measured} measured)</span>
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {g.tps && g.measured >= (series.data?.minSamples ?? 5)
                        ? `${fmtNum(g.tps.p10)} / ${fmtNum(g.tps.p50)} / ${fmtNum(g.tps.p90)}`
                        : `needs ${String(series.data?.minSamples ?? 5)} turns`}
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      {g.ttftMs ? secs(g.ttftMs.p50) : '-'}
                    </td>
                    <td className="px-5 py-1.5 text-muted-foreground">
                      {topErrors(g.errors, 4)}
                      {g.fatalErrors ? ` · ${String(g.fatalErrors)} fatal` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <PlacementCharts
            data={series.data}
            error={series.error}
            model={model}
            onModel={setModel}
          />
        </>
      )}
    </>
  );
}

function PlacementCharts({
  data,
  error,
  model,
  onModel,
}: {
  data: ThroughputReport | null;
  error: string | null;
  model: string;
  onModel: (m: string) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const view = useMemo(() => {
    if (!data) return null;
    // Eight colour slots; the rest fold away (the table keeps every series).
    const shown = data.series.slice(0, SERIES.length);
    const xs = [...new Set(shown.flatMap((s) => s.points.map((p) => Date.parse(p.t))))].sort(
      (a, b) => a - b,
    );
    const at = (s: (typeof shown)[number], key: 'tpsP50' | 'errorRate') => {
      const m = new Map(s.points.map((p) => [Date.parse(p.t), p[key]]));
      return xs.map((x) => m.get(x) ?? null);
    };
    const mk = (key: 'tpsP50' | 'errorRate'): Series[] =>
      shown.map((s, i) => ({
        key: placement(s),
        label: placement(s),
        color: SERIES[i]!,
        values: at(s, key),
      }));
    return {
      xs,
      tps: mk('tpsP50'),
      err: mk('errorRate'),
      folded: data.series.length - shown.length,
    };
  }, [data]);
  // Buckets start on UTC hours: label each with its real local start, so a
  // :30 or :45 time zone reads 14:30, not "14h".
  const dayHour = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${String(d.getMonth() + 1)}/${String(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  return (
    <Card className="mt-3 p-4 px-5">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="text-[13px] font-medium">Same model, by provider and location</div>
        <Select
          size="sm"
          aria-label="Model"
          value={model && data?.models.some((m) => m.model === model) ? model : (data?.model ?? '')}
          onChange={(e) => onModel(e.target.value)}
        >
          {(data?.models ?? []).map((m) => (
            <option key={m.model} value={m.model}>
              {m.model} ({m.turns} turns)
            </option>
          ))}
        </Select>
        <span className="ml-auto">
          <TableToggle asTable={asTable} onToggle={() => setAsTable((v) => !v)} />
        </span>
      </div>
      <p className="mb-3 text-[12px] text-muted-foreground">
        Hourly. If one placement is slower or errors more at the same hour, the model vendor may be
        throttling its egress IP. Plan usage limits are counted apart: they are your subscription,
        not throttling.
      </p>
      {error ? (
        <div className="font-mono text-xs text-red-400">{error}</div>
      ) : !data || !view ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : data.series.length === 0 ? (
        <div className="text-sm text-muted-foreground">No turn of this model in the window.</div>
      ) : asTable ? (
        <div className="overflow-x-auto">
          <table className="w-full text-[12.5px] tabular-nums">
            <thead className="text-left text-[12px] text-muted-foreground">
              <tr>
                <th className="py-1 pr-4 font-normal">Placement</th>
                <th className="py-1 pr-4 font-normal">Hour</th>
                <th className="py-1 pr-4 text-right font-normal">Turns</th>
                <th className="py-1 pr-4 text-right font-normal">Tokens/s p50</th>
                <th className="py-1 pr-4 text-right font-normal">Errors</th>
                <th className="py-1 pr-4 text-right font-normal">Plan limit</th>
                <th className="py-1 text-right font-normal">Errors / 100 turns</th>
              </tr>
            </thead>
            <tbody>
              {data.series.flatMap((s) =>
                s.points.map((p) => (
                  <tr key={`${placement(s)}:${p.t}`} className="border-t border-border/60">
                    <td className="py-1 pr-4">{placement(s)}</td>
                    <td className="py-1 pr-4 font-mono">{dayHour(Date.parse(p.t))}</td>
                    <td className="py-1 pr-4 text-right">{p.turns}</td>
                    <td className="py-1 pr-4 text-right">
                      {p.tpsP50 ?? `n ${String(p.measured)}`}
                    </td>
                    <td className="py-1 pr-4 text-right">{p.errors}</td>
                    <td className="py-1 pr-4 text-right">{p.planLimit}</td>
                    <td className="py-1 text-right">{p.errorRate ?? '-'}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          <Legend
            items={view.tps.map((s, i) => ({
              label: `${s.label} (${String(data.series[i]!.turns)} turns${
                data.series[i]!.tps.p50 !== null
                  ? `, p50 ${String(data.series[i]!.tps.p50)} tok/s`
                  : ''
              })`,
              color: s.color,
            }))}
            right={view.folded > 0 ? `${String(view.folded)} more in the table` : undefined}
          />
          <div className="grid grid-cols-2 gap-5 max-lg:grid-cols-1">
            <TimeChart
              title="Output tokens per second, p50"
              unit="tok/s"
              xs={view.xs}
              series={view.tps}
              hover={hover}
              onHover={setHover}
              height={170}
              formatX={dayHour}
              showXLabels
            />
            <TimeChart
              title="API errors per 100 turns"
              unit="/100"
              xs={view.xs}
              series={view.err}
              hover={hover}
              onHover={setHover}
              height={170}
              formatX={dayHour}
              showXLabels
            />
          </div>
          <p className="mt-2 text-[11.5px] text-muted-foreground">
            An hour with fewer than {data.minSamples} measured turns has no tokens/s point.
          </p>
        </>
      )}
    </Card>
  );
}

// ── one box ──

const PSI_SERIES = [
  { k: 'cpu' as const, label: 'CPU', color: SERIES[0]! },
  { k: 'io' as const, label: 'I/O', color: SERIES[1]! },
  { k: 'mem' as const, label: 'Memory', color: SERIES[2]! },
];

function BoxSection({ boxId, onBox }: { boxId: string | null; onBox: (id: string) => void }) {
  const [range, setRange] = useState<(typeof BOX_RANGES)[number]['id']>('1h');
  const list = usePoll<{ boxes: BoxRow[] }>('boxes:24h', () =>
    hubRpc.benchmarks.boxes({ since: '24h' }),
  );
  const boxes = list.data?.boxes ?? [];
  // A linked box that is not in the 24-hour list (stopped longer ago) is still
  // shown: the timeline route reads it by id until retention drops it.
  const id = boxId ?? boxes[0]?.id ?? null;
  const listed = id !== null && boxes.some((b) => b.id === id);
  const perf = usePoll<BoxPerf>(id ? `perf:${id}:${range}` : null, () =>
    hubRpc.boxes.perf({ params: { id: id! }, query: { since: range } }),
  );
  const row = boxes.find((b) => b.id === id);
  return (
    <>
      <SectionLabel>Box resources</SectionLabel>
      {list.error ? (
        <Problem title="Couldn’t load box samples." error={list.error} />
      ) : !list.data ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : boxes.length === 0 && !id ? (
        <Empty title="No box reported samples in the last 24 hours.">
          Every running box samples its CPU, steal, throttling, pressure, memory and disk every 15
          seconds. Start a box and its timeline appears here within a minute.
        </Empty>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <Select
              size="sm"
              aria-label="Box"
              value={id ?? ''}
              onChange={(e) => onBox(e.target.value)}
            >
              {id && !listed ? (
                <option value={id}>{id.slice(0, 12)} (no sample in 24 h)</option>
              ) : null}
              {boxes.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name ?? b.id.slice(0, 12)}
                  {b.provider ? ` (${b.provider})` : ''}
                  {b.flags.length ? ` - ${b.flags.map((f) => PERF_FLAG_LABELS[f]).join(', ')}` : ''}
                </option>
              ))}
            </Select>
            {BOX_RANGES.map((r) => (
              <Button
                key={r.id}
                size="sm"
                variant={range === r.id ? 'default' : 'outline'}
                onClick={() => setRange(r.id)}
              >
                {r.label}
              </Button>
            ))}
          </div>
          {perf.error ? (
            <Problem title="Couldn’t load this box’s samples." error={perf.error} />
          ) : !perf.data ? (
            <div className="text-sm text-muted-foreground">Loading…</div>
          ) : perf.data.buckets.length === 0 ? (
            <Empty title="No sample in this window.">
              The box has not reported in the last {range}. Pick a longer window, or start the box.
            </Empty>
          ) : (
            <BoxTimeline perf={perf.data} row={row} />
          )}
        </>
      )}
    </>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="p-4 px-5">
      <div className="text-[12px] text-muted-foreground">{label}</div>
      <div className="mt-1 text-[22px] font-semibold tabular-nums tracking-[-0.02em]">{value}</div>
      {sub ? <div className="mt-0.5 text-[12px] text-muted-foreground">{sub}</div> : null}
    </Card>
  );
}

function BoxTimeline({ perf, row }: { perf: BoxPerf; row?: BoxRow }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const v = useMemo(() => {
    const byMin = new Map(perf.buckets.map((b) => [Date.parse(b.minute), b]));
    const first = Date.parse(perf.buckets[0]!.minute);
    const last = Date.parse(perf.buckets[perf.buckets.length - 1]!.minute);
    const xs: number[] = [];
    for (let t = first; t <= last; t += 60_000) xs.push(t);
    const bs = xs.map((x) => byMin.get(x) ?? null);
    const pick = (f: (b: Bucket) => number | undefined): Array<number | null> =>
      bs.map((b) => {
        const r = b ? f(b) : undefined;
        return r === undefined ? null : Math.round(r * 10) / 10;
      });
    const flags = bs.map((b) => (b ? bucketFlags(b) : []));
    const shadesFor = (want: PerfFlag[]): Shade[] =>
      flags.flatMap((fs, i) => {
        const hit = fs.filter((f) => want.includes(f));
        return hit.length
          ? [{ index: i, label: hit.map((f) => PERF_FLAG_LABELS[f]).join(', ') }]
          : [];
      });
    const own = perf.buckets.some((b) => b.use);
    const cpus = perf.buckets[perf.buckets.length - 1]!.cpus;
    const mbps = (bytes: number, dt: number): number => (dt > 0 ? bytes / dt / 1000 : 0);
    return {
      xs,
      bs,
      states: bs.map((b) => (b ? bucketState(b) : null)),
      own,
      cpus,
      cpu: pick((b) => (b.use ? b.use.avg : b.busy.avg)),
      steal: pick((b) => b.steal.avg),
      iow: pick((b) => b.iow.avg),
      thr: pick((b) => throttledShare(b)),
      psi: PSI_SERIES.map((p) => pick((b) => b.psi?.[p.k]?.some.avg)),
      mem: pick((b) =>
        b.memAvailMiB && b.memTotalMiB ? (1 - b.memAvailMiB.avg / b.memTotalMiB) * 100 : undefined,
      ),
      rd: pick((b) => (b.disk ? mbps(b.disk.rB, b.dtMs) : undefined)),
      wr: pick((b) => (b.disk ? mbps(b.disk.wB, b.dtMs) : undefined)),
      hasThr: perf.buckets.some((b) => throttledShare(b) !== undefined),
      hasPsi: perf.buckets.some((b) => b.psi),
      wholeDisk: perf.buckets.some((b) => b.disk && b.disk.dev === null),
      cpuShades: shadesFor(['steal', 'throttled']),
      psiShades: shadesFor(['io-stall', 'mem-pressure']),
      flagCount: flags.filter((f) => f.length).length,
    };
  }, [perf]);
  const score = perf.scores[perf.scores.length - 1];
  const hb = hover !== null ? v.bs[hover] : null;
  const common = { xs: v.xs, hover, onHover: setHover };
  const statesSeen = [...new Set(v.states.filter((s): s is PerfState => s !== null))];
  return (
    <>
      <div className="mb-3 grid grid-cols-4 gap-3 max-lg:grid-cols-2">
        <Tile
          label="Work score"
          value={score ? String(Math.round(score.score)) : '-'}
          sub={
            score
              ? `sha256 kernel, ${String(Math.round(score.ms))} ms; higher is faster`
              : 'runs once the box is idle'
          }
        />
        <Tile label="CPUs" value={fmtNum(v.cpus, 2)} sub={row?.provider ?? undefined} />
        <Tile
          label="Stalled minutes"
          value={String(v.flagCount)}
          sub={`of ${String(v.xs.length)}: steal, throttling, I/O or memory stalls`}
        />
        <Tile
          label="Now"
          value={row ? PERF_STATE_LABELS[row.activity] : '-'}
          sub={
            row?.flags.length
              ? row.flags.map((f) => PERF_FLAG_LABELS[f]).join(', ')
              : 'no stall flagged'
          }
        />
      </div>
      <Card className="p-4 px-5">
        <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-secondary-foreground">
          {statesSeen.map((s) => (
            <span key={s} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block size-2.5 rounded-[3px]"
                style={{ background: STATE_COLORS[s] }}
              />
              {PERF_STATE_LABELS[s]}
            </span>
          ))}
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-[3px] border border-[var(--amber-line)] bg-[var(--amber-soft)]" />
            Stall flagged
          </span>
          <span className="ml-auto">
            <TableToggle asTable={asTable} onToggle={() => setAsTable((x) => !x)} />
          </span>
        </div>
        {asTable ? (
          <BoxTable xs={v.xs} bs={v.bs} />
        ) : (
          <div className="flex flex-col gap-3">
            <div>
              <StateBand
                {...common}
                states={v.states}
                colors={STATE_COLORS}
                labels={PERF_STATE_LABELS}
              />
              <div className="h-4 text-[11.5px] text-muted-foreground">
                {hb ? (
                  <>
                    {PERF_STATE_LABELS[bucketState(hb)]}
                    {hb.agentShare
                      ? ` · agent working ${String(Math.round(hb.agentShare.working * 100))}% (model ${String(Math.round(hb.agentShare.model * 100))}%, tools ${String(Math.round(hb.agentShare.tools * 100))}%)`
                      : ''}
                  </>
                ) : (
                  'A boot minute is the box building, not a slow box.'
                )}
              </div>
            </div>
            <TimeChart
              {...common}
              title={v.own ? 'CPU used by the box' : 'CPU busy (host view)'}
              unit={v.own ? '% of one CPU' : '% of all CPUs'}
              yMax={100}
              series={[{ key: 'cpu', label: 'CPU', color: SERIES[0]!, values: v.cpu }]}
              shades={v.cpuShades}
            />
            <TimeChart
              {...common}
              title="Steal and I/O wait"
              unit="%"
              yMax={10}
              series={[
                { key: 'steal', label: 'Steal', color: SERIES[1]!, values: v.steal },
                { key: 'iow', label: 'I/O wait', color: SERIES[2]!, values: v.iow },
              ]}
              shades={v.cpuShades}
            />
            {v.hasThr ? (
              <TimeChart
                {...common}
                title="CPU throttled"
                unit="% of periods"
                yMax={10}
                series={[{ key: 'thr', label: 'Throttled', color: SERIES[1]!, values: v.thr }]}
                shades={v.cpuShades}
              />
            ) : null}
            {v.hasPsi ? (
              <TimeChart
                {...common}
                title="Pressure stall (PSI some)"
                unit="%"
                yMax={10}
                series={PSI_SERIES.map((p, i) => ({
                  key: p.k,
                  label: p.label,
                  color: p.color,
                  values: v.psi[i]!,
                }))}
                shades={v.psiShades}
              />
            ) : null}
            <TimeChart
              {...common}
              title="Memory used"
              unit="%"
              yMax={100}
              series={[{ key: 'mem', label: 'Memory', color: SERIES[0]!, values: v.mem }]}
            />
            <TimeChart
              {...common}
              title={v.wholeDisk ? 'Disk (whole host disk)' : 'Disk'}
              unit="MB/s"
              series={[
                { key: 'rd', label: 'Read', color: SERIES[0]!, values: v.rd },
                { key: 'wr', label: 'Write', color: SERIES[1]!, values: v.wr },
              ]}
              showXLabels
            />
          </div>
        )}
      </Card>
    </>
  );
}

function BoxTable({ xs, bs }: { xs: number[]; bs: Array<Bucket | null> }) {
  return (
    <div className="max-h-[480px] overflow-auto">
      <table className="w-full text-[12.5px] tabular-nums">
        <thead className="sticky top-0 bg-card text-left text-[12px] text-muted-foreground">
          <tr>
            <th className="py-1 pr-3 font-normal">Minute</th>
            <th className="py-1 pr-3 font-normal">State</th>
            <th className="py-1 pr-3 text-right font-normal">CPU %</th>
            <th className="py-1 pr-3 text-right font-normal">Steal %</th>
            <th className="py-1 pr-3 text-right font-normal">Thr %</th>
            <th className="py-1 pr-3 text-right font-normal">PSI cpu/io/mem</th>
            <th className="py-1 pr-3 text-right font-normal">Mem %</th>
            <th className="py-1 pr-3 text-right font-normal">Disk r/w MB</th>
            <th className="py-1 font-normal">Flags</th>
          </tr>
        </thead>
        <tbody>
          {bs.map((b, i) => (
            <tr key={xs[i]} className="border-t border-border/60">
              <td className="py-1 pr-3 font-mono">
                {new Date(xs[i]!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </td>
              {b ? (
                <>
                  <td className="py-1 pr-3">{PERF_STATE_LABELS[bucketState(b)]}</td>
                  <td className="py-1 pr-3 text-right">{fmtNum(b.use?.avg ?? b.busy.avg)}</td>
                  <td className="py-1 pr-3 text-right">{fmtNum(b.steal.avg)}</td>
                  <td className="py-1 pr-3 text-right">{throttledShare(b)?.toFixed(1) ?? '-'}</td>
                  <td className="py-1 pr-3 text-right">
                    {b.psi
                      ? PSI_SERIES.map((p) =>
                          b.psi?.[p.k] ? fmtNum(b.psi[p.k]!.some.avg) : '-',
                        ).join(' / ')
                      : '-'}
                  </td>
                  <td className="py-1 pr-3 text-right">
                    {b.memAvailMiB && b.memTotalMiB
                      ? fmtNum((1 - b.memAvailMiB.avg / b.memTotalMiB) * 100)
                      : '-'}
                  </td>
                  <td className="py-1 pr-3 text-right">
                    {b.disk ? `${fmtNum(b.disk.rB / 1e6)} / ${fmtNum(b.disk.wB / 1e6)}` : '-'}
                  </td>
                  <td className="py-1">
                    {bucketFlags(b)
                      .map((f) => PERF_FLAG_LABELS[f])
                      .join(', ') || '-'}
                  </td>
                </>
              ) : (
                <td className="py-1 text-muted-foreground" colSpan={8}>
                  no sample
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
