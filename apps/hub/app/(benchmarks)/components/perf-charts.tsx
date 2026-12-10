'use client';

// Chart primitives for the Benchmarks page: a time chart (one axis, 2px lines,
// a crosshair shared across a set of small multiples, a per-chart tooltip and
// shaded stall minutes), a state band, and ranked bars with a p90 tick. Plain
// SVG on the hub's tokens; colours follow docs/sandbox-benchmark-plan.md, Phase 4.

import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';

export interface Series {
  key: string;
  label: string;
  color: string;
  values: Array<number | null>;
}

export interface Shade {
  index: number;
  label: string;
}

const DEFAULT_W = 1000;
const PAD_L = 44;
const PAD_R = 8;
const PAD_T = 8;

/** The element's pixel width, so a chart's viewBox matches it and its text stays 11px. */
function useWidth(fallback: number): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null);
  const [w, setW] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => {
      const cw = Math.round(e?.contentRect.width ?? 0);
      if (cw > 0) setW(cw);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** The axis ceiling rounded up to 1, 2, 2.5 or 5 times a power of ten. */
export function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = [1, 2, 2.5, 4, 5, 10].find((k) => k * p >= v - 1e-9) ?? 10;
  return m * p;
}

export function fmtNum(n: number, digits = 1): string {
  if (Math.abs(n) >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (Math.abs(n) >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (Math.abs(n) >= 100) return String(Math.round(n));
  return n.toFixed(digits).replace(/\.0+$/, '');
}

export function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Legend row: a swatch and a name per series (identity never by colour alone). */
export function Legend({
  items,
  right,
}: {
  items: Array<{ label: string; color: string }>;
  right?: ReactNode;
}) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-secondary-foreground">
      {items.map((s) => (
        <span key={s.label} className="inline-flex items-center gap-1.5">
          <span className="inline-block h-[3px] w-3 rounded-full" style={{ background: s.color }} />
          {s.label}
        </span>
      ))}
      {right ? <span className="ml-auto">{right}</span> : null}
    </div>
  );
}

/**
 * One measure over time. `xs` are epoch ms, evenly spaced; a null value breaks
 * the line (no sample that minute). `hover`/`onHover` are shared by the charts
 * of one timeline so the crosshair moves across all of them.
 */
export function TimeChart({
  title,
  unit,
  xs,
  series,
  yMax,
  shades = [],
  hover,
  onHover,
  height = 100,
  formatX = hhmm,
  showXLabels = false,
}: {
  title: string;
  unit: string;
  xs: number[];
  series: Series[];
  /** The axis ceiling; default the data's max (at least 1). */
  yMax?: number;
  shades?: Shade[];
  hover: number | null;
  onHover: (i: number | null) => void;
  height?: number;
  formatX?: (ms: number) => string;
  showXLabels?: boolean;
}) {
  const [box, W] = useWidth(DEFAULT_W);
  const padB = showXLabels ? 20 : 4;
  const plotH = height - PAD_T - padB;
  const max = useMemo(() => {
    let m = 0;
    for (const s of series) for (const v of s.values) if (v !== null && v > m) m = v;
    return niceCeil(Math.max(yMax ?? 0, m, 1));
  }, [series, yMax]);
  const n = xs.length;
  const slot = (W - PAD_L - PAD_R) / Math.max(n, 1);
  const x = (i: number): number => PAD_L + slot * (i + 0.5);
  const y = (v: number): number => PAD_T + plotH - (v / max) * plotH;
  const paths = series.map((s) => {
    let d = '';
    let pen = false;
    const dots: Array<[number, number]> = [];
    s.values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      const prevNull = i === 0 || s.values[i - 1] === null;
      const nextNull = i === n - 1 || s.values[i + 1] === null;
      // A lone point has no segment to draw: mark it.
      if (prevNull && nextNull) dots.push([x(i), y(v)]);
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return { s, d, dots };
  });
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(W / 90))));
  const hv = hover !== null && hover < n ? hover : null;
  return (
    <div className="relative" ref={box}>
      <div className="mb-1 flex items-baseline gap-2 text-[12px]">
        <span className="font-medium">{title}</span>
        <span className="text-muted-foreground">{unit}</span>
      </div>
      <svg
        viewBox={`0 0 ${String(W)} ${String(height)}`}
        className="h-auto w-full touch-none"
        role="img"
        aria-label={`${title}, ${unit}`}
        onMouseLeave={() => onHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const vx = ((e.clientX - r.left) / r.width) * W;
          const i = Math.floor((vx - PAD_L) / slot);
          onHover(i >= 0 && i < n ? i : null);
        }}
      >
        {shades.map((sh) => (
          <rect
            key={sh.index}
            x={PAD_L + slot * sh.index}
            y={PAD_T}
            width={Math.max(slot, 2)}
            height={plotH}
            fill="var(--amber-soft)"
            stroke="var(--amber-line)"
            strokeWidth={0.5}
          />
        ))}
        {[0, max / 2, max].map((t) => (
          <g key={t}>
            <line
              x1={PAD_L}
              x2={W - PAD_R}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--grid)"
              strokeWidth={1}
            />
            <text
              x={PAD_L - 6}
              y={y(t) + 4}
              textAnchor="end"
              className="fill-[var(--faint)] text-[11px]"
            >
              {fmtNum(t)}
            </text>
          </g>
        ))}
        {paths.map(({ s, d, dots }) => (
          <g key={s.key}>
            <path
              d={d}
              fill="none"
              stroke={s.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {dots.map(([cx, cy]) => (
              <circle key={`${String(cx)}`} cx={cx} cy={cy} r={2.5} fill={s.color} />
            ))}
          </g>
        ))}
        {hv !== null ? (
          <g>
            <line
              x1={x(hv)}
              x2={x(hv)}
              y1={PAD_T}
              y2={PAD_T + plotH}
              stroke="currentColor"
              className="text-muted-foreground"
              strokeWidth={1}
            />
            {series.map((s) => {
              const v = s.values[hv];
              return v === null || v === undefined ? null : (
                <circle
                  key={s.key}
                  cx={x(hv)}
                  cy={y(v)}
                  r={4}
                  fill={s.color}
                  stroke="hsl(var(--card))"
                  strokeWidth={2}
                />
              );
            })}
          </g>
        ) : null}
        {showXLabels
          ? xs.map((ms, i) =>
              i % labelEvery === 0 ? (
                <text
                  key={ms}
                  x={x(i)}
                  y={height - 5}
                  textAnchor="middle"
                  className="fill-[var(--faint)] text-[11px]"
                >
                  {formatX(ms)}
                </text>
              ) : null,
            )
          : null}
      </svg>
      {hv !== null ? (
        <div
          className="pointer-events-none absolute top-5 z-10 min-w-[150px] rounded-md border bg-popover px-3 py-2 text-[12px] shadow-sm"
          style={x(hv) / W > 0.6 ? { left: 8 } : { right: 8 }}
        >
          <div className="font-mono font-medium">{formatX(xs[hv]!)}</div>
          {series.map((s) => {
            const v = s.values[hv];
            return (
              <div key={s.key} className="flex items-center gap-2 tabular-nums">
                <span
                  className="inline-block h-[3px] w-2.5 rounded-full"
                  style={{ background: s.color }}
                />
                <span className="flex-1 text-secondary-foreground">{s.label}</span>
                <span>{v === null || v === undefined ? 'no sample' : `${fmtNum(v)} ${unit}`}</span>
              </div>
            );
          })}
          {shades
            .filter((sh) => sh.index === hv)
            .map((sh) => (
              <div key={sh.label} className="mt-1 font-medium text-[var(--amber-ink)]">
                ! {sh.label}
              </div>
            ))}
        </div>
      ) : null}
    </div>
  );
}

/** One coloured cell per minute: what the box was doing. */
export function StateBand({
  xs,
  states,
  colors,
  labels,
  hover,
  onHover,
}: {
  xs: number[];
  states: Array<string | null>;
  colors: Record<string, string>;
  labels: Record<string, string>;
  hover: number | null;
  onHover: (i: number | null) => void;
}) {
  const [box, W] = useWidth(DEFAULT_W);
  const n = xs.length;
  const slot = (W - PAD_L - PAD_R) / Math.max(n, 1);
  const H = 22;
  return (
    <div ref={box}>
      <svg
        viewBox={`0 0 ${String(W)} ${String(H)}`}
        className="h-auto w-full"
        role="img"
        aria-label="Box activity per minute"
        onMouseLeave={() => onHover(null)}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.floor((((e.clientX - r.left) / r.width) * W - PAD_L) / slot);
          onHover(i >= 0 && i < n ? i : null);
        }}
      >
        <text x={PAD_L - 6} y={15} textAnchor="end" className="fill-[var(--faint)] text-[11px]">
          state
        </text>
        {states.map((s, i) =>
          s ? (
            <rect
              key={xs[i]}
              x={PAD_L + slot * i + (slot > 4 ? 1 : 0)}
              y={3}
              width={Math.max(slot - (slot > 4 ? 2 : 0), 1)}
              height={H - 6}
              rx={slot > 6 ? 2 : 0}
              fill={colors[s] ?? 'var(--faint)'}
              opacity={hover !== null && hover !== i ? 0.55 : 1}
            >
              <title>{`${hhmm(xs[i]!)} ${labels[s] ?? s}`}</title>
            </rect>
          ) : null,
        )}
      </svg>
    </div>
  );
}

export interface RankedBar {
  key: string;
  label: string;
  /** Drawn in place of the label (a logo and name); the label stays its tooltip. */
  node?: ReactNode;
  /** Shown as the bar. */
  value: number | null;
  /** A thin tick past the bar. */
  tick?: number | null;
  /** The text on the right: the figure and its sample count. */
  note: string;
}

/** Horizontal bars on one baseline, largest first; a row with no value says why. */
export function RankedBars({
  rows,
  unit,
  empty,
}: {
  rows: RankedBar[];
  unit: string;
  empty: string;
}) {
  const max = Math.max(1, ...rows.flatMap((r) => [r.value ?? 0, r.tick ?? 0]));
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r) => (
        <div
          key={r.key}
          className="grid grid-cols-[minmax(0,14rem)_1fr_auto] items-center gap-3 text-[12.5px] max-sm:grid-cols-[1fr_auto]"
        >
          <div className="min-w-0 truncate font-medium" title={r.label}>
            {r.node ?? r.label}
          </div>
          <div
            className="relative h-3 max-sm:col-span-2 max-sm:row-start-2"
            title={r.value === null ? empty : `${fmtNum(r.value)} ${unit}`}
          >
            {r.value !== null ? (
              <div
                className="absolute inset-y-0 left-0 rounded-r-[4px]"
                style={{
                  width: `${String((r.value / max) * 100)}%`,
                  background: 'var(--series-1)',
                }}
              />
            ) : (
              <div className="absolute inset-y-[5px] left-0 right-0 rounded-full bg-muted" />
            )}
            {r.tick !== null && r.tick !== undefined ? (
              <div
                className="absolute inset-y-[-2px] w-[2px] rounded-full bg-foreground/60"
                style={{ left: `calc(${String((r.tick / max) * 100)}% - 1px)` }}
              />
            ) : null}
          </div>
          <div className="text-right tabular-nums text-muted-foreground">{r.note}</div>
        </div>
      ))}
    </div>
  );
}

/** "Show as table" / "Show chart" link. */
export function TableToggle({ asTable, onToggle }: { asTable: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="text-[12px] text-muted-foreground underline-offset-2 hover:underline"
      onClick={onToggle}
    >
      {asTable ? 'Show chart' : 'Show as table'}
    </button>
  );
}
