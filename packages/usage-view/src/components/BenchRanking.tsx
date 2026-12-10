// The benchmark ranking chart (docs/sandbox-benchmark-plan.md, Phase 6b), the
// hero of agent-box.sh/bench and of the hub's Benchmarks page. Styled with
// Tailwind utilities over `bench-*` colors that each app maps onto its own theme
// in an `@theme inline` block, and each app `@source`s this file.
import { useEffect, useMemo, useState } from 'react';
import { hasNoSize, sizeLabel } from '../bench-catalog.js';
import { benchProviderName } from '../bench-providers.js';
import {
  performanceRanking,
  sourcesLabel,
  type ChartMetric,
  type ChartRanking,
  type RankBar,
  type RankMetric,
  type Ranking,
} from '../bench-rank.js';

const METRICS: Array<{
  id: ChartMetric;
  label: string;
  /** What the bar is, under the chart. */
  caption: string;
  unit: string;
  best: string;
}> = [
  {
    id: 'perf',
    label: 'Performance',
    caption:
      'CPU and disk together: the median work score and the median fsync write speed of the same size, each scaled so 500 points is one modern server core or 1 GB/s, then added. Hover a bar for both. Higher is better.',
    unit: 'points',
    best: 'Fastest box',
  },
  {
    id: 'boot',
    label: 'Boot time',
    caption:
      'Median time from the first create step to the agent ready, successful creates. The whisker spans p10 to p90. Lower is better.',
    unit: 'seconds',
    best: 'Fastest boot',
  },
  {
    id: 'cpu',
    label: 'CPU speed',
    caption:
      'Median single-thread work score per box (sha256 over 256 MiB; about 1000 = one modern server core), measured once the box is idle. Higher is better.',
    unit: 'work score',
    best: 'Fastest CPU',
  },
  {
    id: 'io',
    label: 'I/O speed',
    caption:
      'Median write throughput of 64 MiB with fsync on the workspace disk, once per box when idle; the O_DIRECT read is in the readout above the bars. Higher is better.',
    unit: 'MB/s',
    best: 'Fastest disk',
  },
  {
    id: 'cost',
    label: 'Cost',
    caption:
      'List price per hour of the size on each bar (the busiest size the hubs ran that has a public price), fully busy. Not what anyone paid. Docker and remote Docker run on your own machine, and islo and Sprites publish no per-box price, so they are left out. Lower is better.',
    unit: 'USD per hour',
    best: 'Cheapest',
  },
];

const providerName = benchProviderName;

function fmt(metric: ChartMetric, v: number): string {
  switch (metric) {
    case 'perf':
      return String(Math.round(v));
    case 'boot':
      return v < 60_000
        ? `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} s`
        : `${(v / 60_000).toFixed(1)} min`;
    case 'cpu':
      return String(Math.round(v));
    case 'io':
      return `${Math.round(v)} MB/s`;
    case 'cost':
      return `$${v < 0.1 ? v.toFixed(3) : v.toFixed(2)}/h`;
  }
}

/** Axis ticks: a round step giving 3 to 5 lines from 0 past `max`. */
function ticks(max: number): number[] {
  if (!(max > 0)) return [0];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
  if (out[out.length - 1]! < max) out.push(out[out.length - 1]! + step);
  return out;
}

/**
 * An axis label, as precise as the tick step needs and no more: whole seconds
 * and cents unless the steps are finer, so two ticks never read the same.
 */
function axisLabel(metric: ChartMetric, t: number, step: number): string {
  if (metric === 'boot') return `${(t / 1000).toFixed(step > 0 && step < 1000 ? 1 : 0)}s`;
  if (metric === 'cost') {
    const digits = step > 0 && step < 0.01 ? Math.ceil(-Math.log10(step)) : t < 1 ? 2 : 1;
    return `$${t.toFixed(digits)}`;
  }
  return String(Math.round(t));
}

/** A machine you bring has no size; a cloud box with none named ran the provider's default. */
const placeOf = (b: RankBar): string =>
  [sizeLabel(b.provider, b.size) ?? (hasNoSize(b.provider) ? null : 'default size'), b.location]
    .filter(Boolean)
    .join(' · ');

const n = (v: number): string => v.toLocaleString('en-US');

/**
 * The bar's sample count, with its sources when it has them: `lab + user data ·
 * 12 creates (lab 8, user data 4 · 3 hubs)`; one hub's own data shows just the count.
 */
function samplesText(metric: ChartMetric, b: RankBar): string {
  const unit = metric === 'boot' ? 'creates' : 'boxes';
  const s = b.sources;
  if (!s)
    return `${n(b.samples)} ${unit}${b.submitters !== undefined ? ` · ${b.submitters} hubs` : ''}`;
  const head = `${sourcesLabel(s)} · ${n(b.samples)} ${unit}`;
  if (s.lab && s.users) {
    return `${head} (lab ${n(s.lab.samples)}, user data ${n(s.users.samples)} · ${s.users.hubs} hubs)`;
  }
  return s.users ? `${head} · ${s.users.hubs} hubs` : head;
}

/** The hovered (or focused) bar's numbers, in a fixed line above the chart: never clipped by its scroll. */
/** A color key square, for the two parts of a performance bar. */
function Swatch({ className }: { className: string }) {
  return (
    <span className={`mr-1.5 inline-block size-2.5 rounded-[3px] align-[-1px] ${className}`} />
  );
}

/** The two parts of a performance bar: CPU at the bottom, disk on top. */
const PERF_CPU = 'bg-bench-accent';
const PERF_IO = 'bg-bench-io';

function Readout({ metric, bar }: { metric: ChartMetric; bar: RankBar }) {
  return (
    <div className="flex min-h-[44px] flex-wrap items-baseline gap-x-4 gap-y-0.5 font-mono text-[12px] tabular-nums text-bench-muted">
      <span className="font-sans text-[13px] font-semibold text-bench-fg">
        {providerName(bar.provider)}
      </span>
      <span>{placeOf(bar)}</span>
      <span>
        <span className="font-semibold text-bench-fg">{fmt(metric, bar.value)}</span>{' '}
        {metric === 'cost' ? 'list price, busy' : metric === 'perf' ? 'points' : 'median'}
      </span>
      {bar.parts && (
        <>
          <span>
            <Swatch className={PERF_CPU} />
            CPU <span className="text-bench-fg">{Math.round(bar.parts.cpu)}</span> (
            {Math.round(bar.parts.cpuPoints)} pts)
          </span>
          <span>
            <Swatch className={PERF_IO} />
            disk <span className="text-bench-fg">{Math.round(bar.parts.io)} MB/s</span> (
            {Math.round(bar.parts.ioPoints)} pts)
          </span>
        </>
      )}
      {bar.spread && (
        <span>
          p10 {fmt(metric, bar.spread.p10)} · p90 {fmt(metric, bar.spread.p90)}
        </span>
      )}
      {bar.extra?.readMBs !== undefined && (
        <span>
          <span className="text-bench-fg">{Math.round(bar.extra.readMBs)} MB/s</span> O_DIRECT read
        </span>
      )}
      {bar.extra?.idleUsdPerHour !== undefined && (
        <span>
          <span className="text-bench-fg">{fmt('cost', bar.extra.idleUsdPerHour)}</span> idle
        </span>
      )}
      <span>{samplesText(metric, bar)}</span>
    </div>
  );
}

const CHART_H = 300;

function Bars({
  ranking,
  hover,
  setHover,
}: {
  ranking: ChartRanking;
  hover: number | null;
  setHover: (i: number | null) => void;
}) {
  const metric = ranking.metric;
  const bars = ranking.bars;
  const top = Math.max(...bars.map((b) => b.spread?.p90 ?? b.value), ...bars.map((b) => b.value));
  const axis = ticks(top);
  const max = axis[axis.length - 1]!;
  const y = (v: number): number => (Math.min(v, max) / max) * CHART_H;
  return (
    <div className="flex">
      {/* The one value axis, with its unit. */}
      <div
        className="relative mt-6 shrink-0 pr-2 font-mono text-[11px] text-bench-muted"
        style={{ height: CHART_H, width: 56 }}
      >
        {axis.map((t) => (
          <div
            key={t}
            className="absolute right-2 translate-y-1/2 tabular-nums"
            style={{ bottom: y(t) }}
          >
            {axisLabel(metric, t, axis[1] ?? 0)}
          </div>
        ))}
      </div>
      <div className="min-w-0 flex-1 overflow-x-auto pb-1 pt-6">
        <div className="relative" style={{ minWidth: bars.length * 104 }}>
          <div className="relative" style={{ height: CHART_H }}>
            {axis.map((t) => (
              <div
                key={t}
                className={`absolute inset-x-0 h-px ${t === 0 ? 'bg-bench-muted/50' : 'bg-bench-border'}`}
                style={{ bottom: y(t) }}
              />
            ))}
            <div className="absolute inset-0 flex items-end justify-around">
              {bars.map((b, i) => (
                <div
                  key={b.provider}
                  tabIndex={0}
                  role="img"
                  aria-label={`${i + 1}. ${providerName(b.provider)}: ${fmt(metric, b.value)}`}
                  className="relative flex h-full w-[104px] cursor-default items-end justify-center outline-none focus-visible:ring-2 focus-visible:ring-bench-ring"
                  onMouseEnter={() => setHover(i)}
                  onMouseLeave={() => setHover(null)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                >
                  {b.spread && (
                    <div
                      className="absolute left-1/2 w-px -translate-x-1/2 bg-bench-fg/60"
                      style={{
                        bottom: y(b.spread.p10),
                        height: Math.max(1, y(b.spread.p90) - y(b.spread.p10)),
                      }}
                    >
                      <div className="absolute -left-[4px] top-0 h-px w-[9px] bg-bench-fg/60" />
                      <div className="absolute -left-[4px] bottom-0 h-px w-[9px] bg-bench-fg/60" />
                    </div>
                  )}
                  {b.parts ? (
                    <div
                      className={`relative flex w-9 flex-col-reverse ${i === 0 ? '' : 'opacity-55'} ${hover === i ? 'opacity-100' : ''}`}
                      style={{ height: Math.max(2, y(b.value)) }}
                    >
                      <div className={PERF_CPU} style={{ height: y(b.parts.cpuPoints) }} />
                      <div
                        className={`rounded-t-[4px] border-b-2 border-bench-card ${PERF_IO}`}
                        style={{ height: y(b.parts.ioPoints) }}
                      />
                    </div>
                  ) : (
                    <div
                      className={`relative w-9 rounded-t-[4px] bg-bench-accent ${i === 0 ? '' : 'opacity-55'} ${hover === i ? 'opacity-100' : ''}`}
                      style={{ height: Math.max(2, y(b.value)) }}
                    />
                  )}
                  <div
                    className={`absolute left-1/2 -translate-x-1/2 whitespace-nowrap font-mono text-[12px] tabular-nums ${i === 0 ? 'font-semibold text-bench-fg' : 'text-bench-muted'}`}
                    style={{ bottom: Math.max(y(b.value), b.spread ? y(b.spread.p90) : 0) + 6 }}
                  >
                    {fmt(metric, b.value)}
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className="flex justify-around pt-2">
            {bars.map((b, i) => (
              <div key={b.provider} className="w-[104px] text-center">
                <div
                  className={`text-[13px] ${i === 0 ? 'font-semibold text-bench-fg' : 'text-bench-fg'}`}
                >
                  {providerName(b.provider)}
                </div>
                <div className="truncate font-mono text-[11px] text-bench-muted" title={placeOf(b)}>
                  {placeOf(b)}
                </div>
                {b.sources && (
                  <div className="truncate font-mono text-[10px] uppercase tracking-wide text-bench-muted/80">
                    {sourcesLabel(b.sources)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function RankTable({ ranking }: { ranking: ChartRanking }) {
  const m = ranking.metric;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-bench-border text-left font-mono text-[11px] uppercase tracking-wide text-bench-muted">
            <th className="px-3 py-2 font-medium">#</th>
            <th className="px-3 py-2 font-medium">Provider</th>
            <th className="px-3 py-2 font-medium">Size · location</th>
            <th className="px-3 py-2 font-medium">
              {m === 'cost' ? 'List price' : m === 'perf' ? 'Points' : 'Median'}
            </th>
            <th className="px-3 py-2 font-medium">
              {m === 'io'
                ? 'Read'
                : m === 'cost'
                  ? 'Idle'
                  : m === 'perf'
                    ? 'CPU · disk'
                    : 'p10 - p90'}
            </th>
            <th className="px-3 py-2 font-medium">
              {ranking.bars.some((b) => b.sources) ? 'Source · samples' : 'Samples'}
            </th>
          </tr>
        </thead>
        <tbody>
          {ranking.bars.map((b, i) => (
            <tr key={b.provider} className="border-b border-bench-border last:border-0">
              <td className="px-3 py-2 font-mono text-[13px]">{i + 1}</td>
              <td className="px-3 py-2">{providerName(b.provider)}</td>
              <td className="px-3 py-2 font-mono text-[13px]">{placeOf(b)}</td>
              <td className="px-3 py-2 font-mono text-[13px] tabular-nums">{fmt(m, b.value)}</td>
              <td className="px-3 py-2 font-mono text-[13px] tabular-nums">
                {m === 'perf' && b.parts
                  ? `${Math.round(b.parts.cpu)} · ${Math.round(b.parts.io)} MB/s`
                  : m === 'io'
                    ? b.extra?.readMBs !== undefined
                      ? `${Math.round(b.extra.readMBs)} MB/s`
                      : '-'
                    : m === 'cost'
                      ? b.extra?.idleUsdPerHour !== undefined
                        ? fmt('cost', b.extra.idleUsdPerHour)
                        : 'same'
                      : b.spread
                        ? `${fmt(m, b.spread.p10)} - ${fmt(m, b.spread.p90)}`
                        : '-'}
              </td>
              <td className="px-3 py-2 font-mono text-[12px] text-bench-muted">
                {samplesText(m, b)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface BenchRankingProps {
  rankings: Record<RankMetric, Ranking>;
  /** The public page's threshold of hubs, named in its empty and hidden notes. */
  minSubmitters?: number;
  initial?: ChartMetric;
  /** What an empty metric says (default: the public page's threshold note). */
  emptyMessage?: (metric: ChartMetric) => string;
  /** The note on providers left out of a metric (default: the threshold note). */
  hiddenMessage?: (hidden: number, metric: ChartMetric) => string;
  /** Replaces a metric's caption under the chart. */
  captions?: Partial<Record<ChartMetric, string>>;
  /** The section's own classes (default `mt-8`). */
  className?: string;
  /**
   * Serializable forms of `emptyMessage` / `hiddenMessage`, for a server page
   * rendering this client component: the note per metric, used when set.
   */
  emptyNote?: string;
  hiddenNotes?: Partial<Record<ChartMetric, string>>;
  /** Which cell each bar is, after the caption (default: the busiest size and location). */
  barRule?: string;
}

/** The page's hero: one bar per provider, the best on the left, for the metric picked above it. */
export function BenchRanking({
  rankings,
  minSubmitters = 3,
  initial = 'perf',
  emptyMessage,
  hiddenMessage,
  captions,
  emptyNote,
  hiddenNotes,
  className = 'mt-8',
  barRule = "Each bar is one size: the provider's busiest size and location in the data.",
}: BenchRankingProps) {
  const [metric, setMetric] = useState<ChartMetric>(initial);
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  // `#rank-perf`, `#rank-boot`, `#rank-cpu`, `#rank-io`, `#rank-cost` link straight to a metric (read after
  // hydration: the page is static). Prefixed: `#boot` is the boot table's anchor.
  useEffect(() => {
    const h = window.location.hash.replace(/^#rank-/, '');
    if (METRICS.some((m) => m.id === h)) setMetric(h as ChartMetric);
  }, []);
  const perf = useMemo(() => performanceRanking(rankings.cpu, rankings.io), [rankings]);
  const info = METRICS.find((m) => m.id === metric)!;
  const ranking: ChartRanking = metric === 'perf' ? perf : rankings[metric];
  const winner = ranking.bars[0];
  return (
    <section
      aria-label="Sandbox ranking"
      className={`${className} rounded-xl border border-bench-border bg-bench-card p-4 sm:p-6`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="radiogroup"
          aria-label="Metric"
          className="inline-flex rounded-lg border border-bench-border bg-bench-bg p-0.5"
        >
          {METRICS.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={metric === m.id}
              onClick={() => {
                setMetric(m.id);
                setHover(null);
                window.history.replaceState(null, '', `#rank-${m.id}`);
              }}
              className={`rounded-md px-3 py-1.5 text-[13px] sm:px-4 ${
                metric === m.id
                  ? 'bg-bench-accent font-semibold text-bench-accent-fg'
                  : 'text-bench-muted hover:text-bench-fg'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setTable((t) => !t)}
          className="font-mono text-[12px] text-bench-muted underline-offset-2 hover:text-bench-fg hover:underline"
        >
          {table ? 'show chart' : 'show as table'}
        </button>
      </div>

      {winner ? (
        <p className="mt-5 text-[15px] text-bench-fg">
          <span className="font-mono text-[12px] uppercase tracking-wide text-bench-accent">
            {info.best}
          </span>{' '}
          <span className="text-xl font-semibold">{providerName(winner.provider)}</span>{' '}
          <span className="font-mono text-bench-muted">{fmt(metric, winner.value)}</span>
        </p>
      ) : null}

      <div className="mt-2">
        {ranking.bars.length === 0 ? (
          <div className="flex h-[200px] items-center justify-center rounded-lg border border-dashed border-bench-border px-4 text-center text-sm text-bench-muted">
            {emptyNote !== undefined
              ? emptyNote
              : emptyMessage
                ? emptyMessage(metric)
                : `No provider has numbers from ${minSubmitters} hubs for this metric yet.`}
          </div>
        ) : table ? (
          <RankTable ranking={ranking} />
        ) : (
          <>
            {/* A refresh can return fewer bars than the one still hovered. */}
            <Readout metric={metric} bar={ranking.bars[hover ?? 0] ?? ranking.bars[0]!} />
            <Bars ranking={ranking} hover={hover} setHover={setHover} />
            {metric === 'perf' && (
              <div className="mt-3 flex gap-4 pl-14 font-mono text-[12px] text-bench-muted">
                <span>
                  <Swatch className={PERF_CPU} />
                  CPU
                </span>
                <span>
                  <Swatch className={PERF_IO} />
                  Disk writes
                </span>
              </div>
            )}
          </>
        )}
      </div>

      <p className="mt-4 max-w-[860px] text-[13px] text-bench-muted">
        {captions?.[metric] ?? info.caption} {barRule} Axis: {info.unit}.
        {ranking.hidden > 0
          ? ` ${
              hiddenNotes?.[metric] !== undefined
                ? hiddenNotes[metric]
                : hiddenMessage
                  ? hiddenMessage(ranking.hidden, metric)
                  : `${ranking.hidden} more provider${ranking.hidden === 1 ? '' : 's'} hidden until ${minSubmitters} hubs contribute.`
            }`
          : ''}
      </p>
    </section>
  );
}
