// The benchmark ranking chart (docs/sandbox-benchmark-plan.md, Phase 6b), the
// hero of agent-box.sh/bench and of the hub's Benchmarks page. Styled with
// Tailwind utilities over `bench-*` colors that each app maps onto its own theme
// in an `@theme inline` block, and each app `@source`s this file.
import { useEffect, useMemo, useState } from 'react';
import { BenchProviderLogo } from './marks.js';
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
}> = [
  {
    id: 'perf',
    label: 'Performance',
    caption:
      'CPU and disk together: the median work score and the median fsync write speed of the same size, each scaled so 500 points is one modern server core or 1 GB/s, then added. Higher is better.',
    unit: 'points',
  },
  {
    id: 'boot',
    label: 'Boot time',
    caption:
      'Median time from the first create step to the agent ready, successful creates. The whisker spans p10 to p90. Lower is better.',
    unit: 'seconds',
  },
  {
    id: 'cpu',
    label: 'CPU speed',
    caption:
      'Median single-thread work score per box (sha256 over 256 MiB; about 1000 = one modern server core), measured once the box is idle. Higher is better.',
    unit: 'work score',
  },
  {
    id: 'io',
    label: 'I/O speed',
    caption:
      'Median write throughput of 64 MiB with fsync on the workspace disk, once per box when idle; the O_DIRECT read is in the readout above the bars. Higher is better.',
    unit: 'MB/s',
  },
  {
    id: 'cost',
    label: 'Cost',
    caption:
      'List price per hour of the size on each bar (the busiest size the hubs ran that has a public price), fully busy. Not what anyone paid. Docker and remote Docker run on your own machine, and islo and Sprites publish no per-box price, so they are left out. Lower is better.',
    unit: 'USD per hour',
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

/** A color key square, for the two parts of a performance bar. */
function Swatch({ className }: { className: string }) {
  return (
    <span className={`mr-1.5 inline-block size-2.5 rounded-[3px] align-[-1px] ${className}`} />
  );
}

/** The two parts of a performance bar: CPU first, disk after it. */
const PERF_CPU = 'bg-bench-accent';
const PERF_IO = 'bg-bench-io';

/** The winner's mark: a small pixel trophy, in the pixel style of the site and the hub. */
function Trophy({ size = 20 }: { size?: number }) {
  const gold = '#eda100';
  const dark = '#b47800';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      shapeRendering="crispEdges"
      role="img"
      aria-label="First"
    >
      <rect x="3" y="1" width="6" height="4" fill={gold} />
      <rect x="1" y="1" width="2" height="1" fill={gold} />
      <rect x="1" y="2" width="1" height="2" fill={gold} />
      <rect x="2" y="4" width="1" height="1" fill={gold} />
      <rect x="9" y="1" width="2" height="1" fill={gold} />
      <rect x="10" y="2" width="1" height="2" fill={gold} />
      <rect x="9" y="4" width="1" height="1" fill={gold} />
      <rect x="4" y="5" width="4" height="1" fill={gold} />
      <rect x="5" y="6" width="2" height="2" fill={dark} />
      <rect x="3" y="8" width="6" height="1" fill={gold} />
      <rect x="2" y="9" width="8" height="2" fill={dark} />
      <rect x="4" y="2" width="1" height="2" fill="#fff" opacity="0.7" />
    </svg>
  );
}

/** How many times the slowest bar's value this one is, for the metrics where higher wins. */
function timesSlowest(ranking: ChartRanking, b: RankBar): number | null {
  if (ranking.metric === 'boot' || ranking.metric === 'cost') return null;
  const last = ranking.bars[ranking.bars.length - 1];
  if (!last || last === b || !(last.value > 0)) return null;
  return b.value / last.value;
}

const times = (v: number): string => `${v < 10 ? v.toFixed(1) : Math.round(v)}×`;

/** The bar's extra numbers, as one muted line: the spread, the read speed, the idle price. */
function extrasText(metric: ChartMetric, b: RankBar): string {
  const out: string[] = [];
  if (b.parts)
    out.push(
      `CPU ${Math.round(b.parts.cpu)} (${Math.round(b.parts.cpuPoints)} pts), disk ${Math.round(b.parts.io)} MB/s (${Math.round(b.parts.ioPoints)} pts)`,
    );
  if (b.spread) out.push(`p10 ${fmt(metric, b.spread.p10)}, p90 ${fmt(metric, b.spread.p90)}`);
  if (b.extra?.readMBs !== undefined) out.push(`${Math.round(b.extra.readMBs)} MB/s O_DIRECT read`);
  if (b.extra?.idleUsdPerHour !== undefined)
    out.push(`${fmt('cost', b.extra.idleUsdPerHour)} idle`);
  return out.join('; ');
}

/** Of the track, the most a bar may take: the rest is room for its value. */
const BAR_MAX = 70;

/**
 * One lane per provider, the best on top: its rank, logo and name, then a bar on one
 * scale with its value printed at its end. A performance bar is two parts, CPU then
 * disk, each labelled inside when it has the room; a boot bar carries its p10-p90
 * whisker. Every number is printed, so nothing needs a hover.
 */
function Lanes({ ranking, focus }: { ranking: ChartRanking; focus?: string }) {
  const metric = ranking.metric;
  const bars = ranking.bars;
  const max = Math.max(...bars.map((b) => Math.max(b.value, b.spread?.p90 ?? 0)));
  const at = (v: number): number => (max > 0 ? (Math.min(v, max) / max) * BAR_MAX : 0);
  return (
    <ol className="mt-4 flex flex-col gap-1">
      {bars.map((b, i) => {
        const first = i === 0;
        const lit = focus ? b.provider === focus : first;
        const end = Math.max(at(b.value), b.spread ? at(b.spread.p90) : 0);
        const x = timesSlowest(ranking, b);
        const extras = extrasText(metric, b);
        return (
          <li
            key={b.provider}
            title={extras || undefined}
            className={`grid grid-cols-[1.75rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 rounded-lg px-2 py-2.5 sm:grid-cols-[1.75rem_minmax(0,12rem)_minmax(0,1fr)] sm:gap-x-4 ${
              lit ? 'bg-bench-accent/[0.07] ring-1 ring-inset ring-bench-accent/25' : ''
            }`}
          >
            <div className="flex justify-center font-mono text-[13px] tabular-nums text-bench-muted">
              {first ? <Trophy /> : i + 1}
            </div>
            <div className="flex min-w-0 items-center gap-2.5">
              <BenchProviderLogo id={b.provider} name={providerName(b.provider)} size={30} />
              <div className="min-w-0">
                <div
                  className={`truncate text-[15px] leading-tight text-bench-fg ${lit ? 'font-semibold' : 'font-medium'}`}
                >
                  {providerName(b.provider)}
                </div>
                <div
                  className="truncate font-mono text-[11.5px] leading-snug text-bench-muted"
                  title={samplesText(metric, b)}
                >
                  {[placeOf(b), b.sources ? sourcesLabel(b.sources) : null]
                    .filter(Boolean)
                    .join(', ')}
                </div>
              </div>
            </div>
            <div
              className="relative col-start-2 h-7 sm:col-start-auto"
              role="img"
              aria-label={`${i + 1}. ${providerName(b.provider)}: ${fmt(metric, b.value)}${extras ? `; ${extras}` : ''}`}
            >
              <div className="absolute inset-y-0 left-0 w-px bg-bench-border" />
              {b.parts ? (
                <div
                  className="absolute inset-y-0 left-0 flex gap-[2px]"
                  style={{ width: `${at(b.value)}%` }}
                >
                  <PerfPart
                    className={PERF_CPU}
                    grow={b.parts.cpuPoints}
                    label={`CPU ${Math.round(b.parts.cpu)}`}
                    room={at(b.parts.cpuPoints)}
                  />
                  <PerfPart
                    className={`rounded-r-[5px] ${PERF_IO}`}
                    grow={b.parts.ioPoints}
                    label={`${Math.round(b.parts.io)} MB/s`}
                    room={at(b.parts.ioPoints)}
                  />
                </div>
              ) : (
                <div
                  className="absolute inset-y-[3px] left-0 rounded-r-[5px] bg-bench-accent"
                  style={{ width: `${Math.max(0.6, at(b.value))}%` }}
                />
              )}
              {b.spread && (
                <div
                  className="absolute top-1/2 h-px -translate-y-1/2 bg-bench-fg/70"
                  style={{
                    left: `${at(b.spread.p10)}%`,
                    width: `${Math.max(0.3, at(b.spread.p90) - at(b.spread.p10))}%`,
                  }}
                >
                  <div className="absolute -top-[5px] left-0 h-[11px] w-px bg-bench-fg/70" />
                  <div className="absolute -top-[5px] right-0 h-[11px] w-px bg-bench-fg/70" />
                </div>
              )}
              <div
                className="absolute inset-y-0 flex items-center gap-2 whitespace-nowrap pl-2.5 font-mono tabular-nums"
                style={{ left: `${end}%` }}
              >
                <span
                  className={`text-[14px] ${lit ? 'font-semibold text-bench-fg' : 'text-bench-fg'}`}
                >
                  {fmt(metric, b.value)}
                </span>
                {x !== null && x >= 1.05 && (
                  <span className="hidden rounded-full bg-bench-accent/10 px-1.5 py-px text-[11.5px] text-bench-accent sm:inline">
                    {times(x)}
                  </span>
                )}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** One part of a performance bar, its label inside when the part is wide enough. */
function PerfPart({
  className,
  grow,
  label,
  room,
}: {
  className: string;
  grow: number;
  label: string;
  /** The part's width in percent of the track. */
  room: number;
}) {
  if (!(grow > 0)) return null;
  return (
    <div
      className={`flex min-w-[3px] items-center overflow-hidden ${className}`}
      style={{ flexGrow: grow, flexBasis: 0 }}
    >
      {room >= 17 && (
        <span className="hidden truncate px-2 font-mono text-[11.5px] font-medium text-white/95 sm:inline">
          {label}
        </span>
      )}
    </div>
  );
}

const ordinal = (k: number): string => {
  const t = k % 100;
  const suf = t >= 11 && t <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][k % 10] ?? 'th');
  return `${k}${suf}`;
};

const ON: Record<ChartMetric, string> = {
  perf: 'performance',
  boot: 'boot time',
  cpu: 'CPU speed',
  io: 'disk speed',
  cost: 'price',
};

/**
 * "Daytona is the fastest box: 2,150 points, 4.4× the slowest." With `focus` on
 * another provider: "Hetzner ranks 4th of 5 on performance: 488 points, 1.7× the slowest."
 */
function headline(ranking: ChartRanking, focus?: string): string | null {
  const at = focus ? ranking.bars.findIndex((x) => x.provider === focus) : 0;
  if (focus && at < 0) {
    return `${providerName(focus)} has no ${ON[ranking.metric]} numbers here yet.`;
  }
  const b = ranking.bars[at];
  if (!b) return null;
  if (at > 0) {
    const x = timesSlowest(ranking, b);
    const unit = ranking.metric === 'perf' ? ' points' : '';
    const v = ranking.metric === 'perf' ? n(Math.round(b.value)) : fmt(ranking.metric, b.value);
    return `${providerName(b.provider)} ranks ${ordinal(at + 1)} of ${ranking.bars.length} on ${ON[ranking.metric]}: ${v}${unit}${x !== null && x >= 1.05 ? `, ${times(x)} the slowest` : ''}.`;
  }
  const name = providerName(b.provider);
  const v = fmt(ranking.metric, b.value);
  const x = timesSlowest(ranking, b);
  const vs = x !== null && x >= 1.05 ? `, ${times(x)} the slowest` : '';
  switch (ranking.metric) {
    case 'perf':
      return `${name} is the fastest box: ${n(Math.round(b.value))} points${vs}.`;
    case 'boot':
      return `${name} boots fastest: ${v} to a ready agent.`;
    case 'cpu':
      return `${name} has the fastest CPU: a work score of ${v}${vs}.`;
    case 'io':
      return `${name} has the fastest disk: ${v} with fsync${vs}.`;
    case 'cost':
      return `${name} is the cheapest: ${v} at list price.`;
  }
}

function RankTable({ ranking }: { ranking: ChartRanking }) {
  const m = ranking.metric;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-sm">
        <thead>
          <tr className="border-b border-bench-border text-left text-[12px] text-bench-muted">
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
              <td className="px-3 py-2">
                <span className="flex items-center gap-2">
                  <BenchProviderLogo id={b.provider} name={providerName(b.provider)} size={20} />
                  {providerName(b.provider)}
                </span>
              </td>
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
  /** Above the chart, the winners of Performance, Boot time and Cost; each opens its ranking. */
  winners?: boolean;
  /** A provider to follow: its lane is marked and the headline gives its place. */
  focus?: string;
}

const PODIUM: Array<{ metric: ChartMetric; label: string }> = [
  { metric: 'perf', label: 'Fastest box' },
  { metric: 'boot', label: 'Fastest boot' },
  { metric: 'cost', label: 'Cheapest' },
];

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
  winners = false,
  focus,
}: BenchRankingProps) {
  const [metric, setMetric] = useState<ChartMetric>(initial);
  const [table, setTable] = useState(false);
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
  const lead = headline(ranking, focus);
  const leadId = focus ?? winner?.provider;
  const pick = (m: ChartMetric): void => {
    setMetric(m);
    window.history.replaceState(null, '', `#rank-${m}`);
  };
  const podium = PODIUM.flatMap((p) => {
    const b = (p.metric === 'perf' ? perf : rankings[p.metric]).bars[0];
    return b ? [{ ...p, bar: b }] : [];
  });
  return (
    <div className={className}>
      {winners && podium.length > 0 && (
        <div
          className={`mb-4 grid gap-px overflow-hidden rounded-2xl border border-bench-border bg-bench-border ${
            podium.length === 3 ? 'sm:grid-cols-3' : podium.length === 2 ? 'sm:grid-cols-2' : ''
          }`}
        >
          {podium.map((p) => (
            <button
              key={p.metric}
              type="button"
              aria-pressed={metric === p.metric}
              onClick={() => pick(p.metric)}
              className={`flex items-center gap-3.5 px-5 py-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-bench-ring ${
                metric === p.metric ? 'bg-bench-card' : 'bg-bench-bg hover:bg-bench-card'
              }`}
            >
              <BenchProviderLogo
                id={p.bar.provider}
                name={providerName(p.bar.provider)}
                size={38}
              />
              <span className="min-w-0">
                <span className="block text-[12.5px] text-bench-muted">{p.label}</span>
                <span className="block truncate text-[17px] font-semibold leading-tight text-bench-fg">
                  {providerName(p.bar.provider)}
                </span>
                <span className="block font-mono text-[13px] tabular-nums text-bench-fg">
                  {p.metric === 'perf'
                    ? `${n(Math.round(p.bar.value))} points`
                    : fmt(p.metric, p.bar.value)}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}
      <section
        aria-label="Sandbox ranking"
        className="rounded-2xl border border-bench-border bg-bench-card p-4 sm:p-7"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div
            role="radiogroup"
            aria-label="Metric"
            className="inline-flex max-w-full overflow-x-auto rounded-lg border border-bench-border bg-bench-bg p-0.5"
          >
            {METRICS.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={metric === m.id}
                onClick={() => pick(m.id)}
                className={`whitespace-nowrap rounded-md px-3 py-1.5 text-[13px] sm:px-4 ${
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

        {leadId && lead ? (
          <div className="mt-6 flex items-center gap-3">
            <BenchProviderLogo id={leadId} name={providerName(leadId)} size={40} />
            <p className="text-lg font-semibold leading-snug tracking-tight text-bench-fg sm:text-2xl">
              {lead}
            </p>
          </div>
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
              <Lanes ranking={ranking} focus={focus} />
              {metric === 'perf' && (
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 pl-2 text-[12.5px] text-bench-muted sm:pl-[3.25rem]">
                  <span>
                    <Swatch className={PERF_CPU} />
                    CPU work score
                  </span>
                  <span>
                    <Swatch className={PERF_IO} />
                    Disk writes with fsync
                  </span>
                  <span>
                    <span className="mr-1.5 rounded-full bg-bench-accent/10 px-1.5 py-px font-mono text-[11.5px] text-bench-accent">
                      ×
                    </span>
                    times the slowest box's points
                  </span>
                </div>
              )}
            </>
          )}
        </div>

        <p className="mt-4 max-w-[860px] text-[13px] text-bench-muted">
          {captions?.[metric] ?? info.caption} {barRule} Bars: {info.unit}.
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
    </div>
  );
}
