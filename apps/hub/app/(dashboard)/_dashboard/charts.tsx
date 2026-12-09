'use client';

// Hand-drawn SVG charts for the Dashboard (no chart library): a sparkline, KPI
// mini bars, the week's bars and the day's lanes. Colors are theme tokens.

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { groupLanes, laneRows } from '@agentbox/usage-view';
import type { LaneParent } from '@agentbox/usage-view';
import { agentIcon } from '@/components/icons';
import { lanesPeak } from '@/lib/dashboard-view';
import type { Lane, SegKind } from '@/lib/dashboard-view';
import { cn } from '@/lib/utils';

const plural = (n: number, one: string, many: string): string =>
  `${String(n)} ${n === 1 ? one : many}`;

/** The element's width, so a chart draws at real pixels (crisp lines, round dots). */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!ref.current) return undefined;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e!.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

const smooth = (pts: Array<[number, number]>): string => {
  if (pts.length < 2) return '';
  let d = `M${String(pts[0]![0])},${String(pts[0]![1])}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!;
    const [x1, y1] = pts[i]!;
    const mx = (x0 + x1) / 2;
    d += ` C${String(mx)},${String(y0)} ${String(mx)},${String(y1)} ${String(x1)},${String(y1)}`;
  }
  return d;
};

export function Sparkline({
  data,
  color = 'var(--c1)',
  height = 36,
  className,
  step,
  dot = true,
  label,
}: {
  data: number[];
  color?: string;
  height?: number;
  className?: string;
  /** Step line (counts) instead of a curve. */
  step?: boolean;
  dot?: boolean;
  label?: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const id = useId().replace(/:/g, '');
  const max = Math.max(1, ...data);
  const pad = 3;
  const pts: Array<[number, number]> =
    w && data.length > 1
      ? data.map((v, i) => [
          pad + (i * (w - pad * 2)) / (data.length - 1),
          height - pad - (v / max) * (height - pad * 2),
        ])
      : [];
  const line = step
    ? pts
        .map((p, i) =>
          i ? `H${String(p[0])}V${String(p[1])}` : `M${String(p[0])},${String(p[1])}`,
        )
        .join('')
    : smooth(pts);
  const last = pts[pts.length - 1];
  return (
    <div
      ref={ref}
      className={cn('w-full', className)}
      style={{ height }}
      role="img"
      aria-label={label}
    >
      {w && last ? (
        <svg width={w} height={height} className="block overflow-visible" aria-hidden="true">
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity=".22" />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d={`${line} L${String(last[0])},${String(height)} L${String(pts[0]![0])},${String(height)} Z`}
            fill={`url(#${id})`}
          />
          <path
            d={line}
            fill="none"
            stroke={color}
            strokeWidth="1.6"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {dot ? (
            <circle
              cx={last[0]}
              cy={last[1]}
              r="2.6"
              fill={color}
              stroke="hsl(var(--card))"
              strokeWidth="1.5"
            />
          ) : null}
        </svg>
      ) : null}
    </div>
  );
}

export function MiniBars({
  data,
  color = 'var(--c1)',
  height = 34,
  className,
  label,
}: {
  data: number[];
  color?: string;
  height?: number;
  className?: string;
  label?: string;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const max = Math.max(1, ...data);
  const gap = 3;
  const bw = w ? (w - gap * (data.length - 1)) / data.length : 0;
  return (
    <div
      ref={ref}
      className={cn('w-full', className)}
      style={{ height }}
      role="img"
      aria-label={label}
    >
      {w ? (
        <svg width={w} height={height} className="block" aria-hidden="true">
          {data.map((v, i) => {
            const h = Math.max(2, (v / max) * (height - 2));
            return (
              <rect
                key={i}
                x={i * (bw + gap)}
                y={height - h}
                width={bw}
                height={h}
                rx="2"
                fill={color}
                opacity={i === data.length - 1 ? 1 : 0.32}
              />
            );
          })}
        </svg>
      ) : null}
    </div>
  );
}

/** Bars per day with an axis, hover tooltips and a dot per merged PR above each bar. */
export function WeekBars({
  labels,
  values,
  secondary,
  color = 'var(--c1)',
  height = 160,
  tip,
}: {
  labels: string[];
  values: number[];
  secondary?: number[];
  color?: string;
  height?: number;
  tip: (i: number) => ReactNode;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const top = 14;
  const bottom = 22;
  // Room above the tallest bar for its PR dots.
  const dots = Math.max(0, ...(secondary ?? [0]));
  const max = Math.max(1, ...values) * 1.12;
  const gap = 10;
  const bw = w ? (w - gap * (values.length - 1)) / values.length : 0;
  const plotTop = top + Math.min(dots, 6) * 8;
  const y = (v: number) => plotTop + (1 - v / max) * (height - plotTop - bottom);
  return (
    <div
      ref={ref}
      className="relative w-full"
      style={{ height }}
      onMouseLeave={() => setHover(null)}
    >
      {w ? (
        <svg width={w} height={height} className="block" role="img" aria-label="Commits per day">
          {[0.5, 1].map((f) => (
            <line
              key={f}
              x1="0"
              x2={w}
              y1={y((max * f) / 1.12)}
              y2={y((max * f) / 1.12)}
              stroke="var(--grid)"
              strokeDasharray="2 4"
            />
          ))}
          <line
            x1="0"
            x2={w}
            y1={height - bottom}
            y2={height - bottom}
            stroke="hsl(var(--border))"
          />
          {values.map((v, i) => {
            const x = i * (bw + gap);
            const last = i === values.length - 1;
            const n = Math.min(secondary?.[i] ?? 0, 6);
            return (
              <g key={i} onMouseEnter={() => setHover(i)}>
                <rect x={x} y={top} width={bw} height={height - top - bottom} fill="transparent" />
                <rect
                  x={x}
                  y={y(v)}
                  width={bw}
                  height={Math.max(2, height - bottom - y(v))}
                  rx="4"
                  fill={color}
                  opacity={hover === i || (hover === null && last) ? 1 : 0.38}
                />
                {Array.from({ length: n }).map((_, k) => (
                  <circle
                    key={k}
                    cx={x + bw / 2}
                    cy={y(v) - 7 - k * 8}
                    r="2.6"
                    fill="var(--violet)"
                  />
                ))}
                <text
                  x={x + bw / 2}
                  y={height - 6}
                  textAnchor="middle"
                  className="fill-muted-foreground font-mono"
                  fontSize="10.5"
                >
                  {labels[i]}
                </text>
              </g>
            );
          })}
        </svg>
      ) : null}
      {hover !== null && w ? (
        <div
          className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs shadow-md"
          style={{
            left: Math.min(Math.max(hover * (bw + gap) + bw / 2, 70), w - 70),
            top: y(values[hover] ?? 0) - 10 - Math.min(secondary?.[hover] ?? 0, 6) * 8,
          }}
        >
          {tip(hover)}
        </div>
      ) : null}
    </div>
  );
}

const SEG_COLOR = { running: 'var(--c1)', paused: 'var(--faint)' } as const;

/** Where a lane belongs: its project, then the manager session that made the box. */
export interface LaneGrouping {
  project: LaneParent | null;
  manager: LaneParent | null;
}

// 24-hour, so the "now" pill always fits "18:05".
const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hoursText = (h: number): string =>
  h < 1 ? `${String(Math.max(1, Math.round(h * 60)))} min` : `${h.toFixed(1)} h`;
const laneFrom = (l: Lane): number =>
  Math.max(0, ...l.segs.map((s) => s[0]), ...l.pushes, ...l.merges);
const laneTo = (l: Lane): number => Math.min(...l.segs.map((s) => s[1]), ...l.pushes, ...l.merges);

interface Card {
  left: number;
  top: number;
  body: ReactNode;
}

/**
 * What each box did over the window, now on the right, grouped by project and then by
 * the manager session that made it. A group row draws a hatched bar over the time its
 * boxes ran and collapses on click; a segment's hover card says what that stretch was.
 */
export function Lanes({
  lanes,
  span = 12,
  rowH = 30,
  onOpen,
  groupOf,
  now = Date.now(),
}: {
  lanes: Lane[];
  span?: number;
  rowH?: number;
  onOpen?: (boxId: string) => void;
  groupOf?: (lane: Lane) => LaneGrouping;
  /** When the activity was read: the right edge, and the clock the cards print. */
  now?: number;
}) {
  const [ref, w] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const hatch = useId().replace(/:/g, '');
  const toggle = (key: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const tree = useMemo(
    () =>
      groupLanes(lanes, {
        project: (l) => groupOf?.(l).project ?? null,
        manager: (l) => groupOf?.(l).manager ?? null,
        // Newest activity first, as buildLanes orders them: groups by their newest box.
        start: (l) => -l.last,
      }),
    [lanes, groupOf],
  );
  const rows = laneRows(tree, collapsed);
  const groupH = rowH;
  const labelW = w < 520 ? 130 : 210;
  const plotW = Math.max(0, w - labelW - 16);
  const x = (hAgo: number) => labelW + (1 - Math.min(span, hAgo) / span) * plotW;
  const rowY: number[] = [];
  let acc = 0;
  for (const r of rows) {
    rowY.push(acc);
    acc += r.type === 'group' ? groupH : rowH;
  }
  const H = acc + 26;
  const ticks = [12, 9, 6, 3, 0].filter((t) => t <= span);
  const indent = 14;
  const centre = (i: number) => rowY[i]! + (rows[i]!.type === 'group' ? groupH : rowH) / 2;
  const at = (hAgo: number) => clock(now - hAgo * 3_600_000);

  // Each visible row's parent group row, for the connectors.
  const parentOf: (number | null)[] = [];
  const open: number[] = [];
  rows.forEach((r, i) => {
    while (open.length && rows[open[open.length - 1]!]!.depth >= r.depth) open.pop();
    parentOf.push(open.length ? open[open.length - 1]! : null);
    if (r.type === 'group' && !r.collapsed) open.push(i);
  });

  const showCard = (ev: React.MouseEvent, body: ReactNode) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    setCard({ left: ev.clientX - box.left, top: ev.clientY - box.top, body });
  };
  const segCard = (l: Lane, f: number, e: number, k: SegKind, ev: React.MouseEvent) => {
    const g = groupOf?.(l);
    const where = [g?.project?.label, g?.manager?.label].filter(Boolean).join(' · ');
    const pushes = l.pushes.filter((p) => p <= f && p >= e).length;
    const merges = l.merges.filter((p) => p <= f && p >= e).length;
    showCard(
      ev,
      <>
        <div className="flex items-baseline gap-3">
          <span className="font-medium text-foreground">{l.label}</span>
          {l.box ? (
            <span className="ml-auto whitespace-nowrap text-[11px] text-[var(--green-ink)]">
              Open box ↗
            </span>
          ) : null}
        </div>
        <div className="mt-0.5 text-muted-foreground">
          {k === 'running' ? 'Running' : 'Paused'}
          {l.agent ? ` · ${l.agent}` : ''}
          {where ? ` · ${where}` : ''}
        </div>
        <div className="text-muted-foreground">
          {at(f)} – {e <= 0.01 ? 'now' : at(e)}
        </div>
        <div className="mt-1.5 flex gap-3 border-t border-border pt-1.5 font-mono text-[11px] text-muted-foreground">
          <span>
            <b className="font-semibold text-foreground">{hoursText(f - e)}</b>
          </span>
          <span>
            <b className="font-semibold text-foreground">{pushes}</b>{' '}
            {pushes === 1 ? 'push' : 'pushes'}
          </span>
          {merges ? (
            <span>
              <b className="font-semibold text-foreground">{merges}</b> merged
            </span>
          ) : null}
        </div>
      </>,
    );
  };

  return (
    <div
      ref={ref}
      className="relative w-full"
      onMouseLeave={() => {
        setHover(null);
        setCard(null);
      }}
    >
      {w ? (
        <svg
          width={w}
          height={H}
          className="block"
          role="group"
          aria-label={`Boxes over the last ${String(span)} hours`}
        >
          <defs>
            <pattern
              id={hatch}
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="6" height="6" fill="hsl(var(--muted))" />
              <rect width="2" height="6" fill="var(--faint)" opacity=".55" />
            </pattern>
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <line
                x1={x(t)}
                x2={x(t)}
                y1="0"
                y2={H - 22}
                stroke="var(--grid)"
                strokeDasharray="2 4"
              />
              {t === 0 ? null : (
                <text
                  x={x(t)}
                  y={H - 6}
                  textAnchor="middle"
                  className="fill-muted-foreground font-mono"
                  fontSize="10.5"
                >
                  {`-${String(t)}h`}
                </text>
              )}
            </g>
          ))}
          {rows.map((r, i) => {
            const p = parentOf[i];
            if (p === null || p === undefined) return null;
            const kids = r.type === 'lane' ? [r.lane] : r.group.lanes;
            const a = Math.max(...kids.map(laneFrom));
            const b = Math.min(...kids.map(laneTo));
            const y0 = centre(p) + 6;
            const y1 = centre(i);
            return (
              <g key={`c${String(i)}`} pointerEvents="none">
                {[a, b].map((h, k) => (
                  <g key={k}>
                    <line
                      x1={x(h)}
                      x2={x(h)}
                      y1={y0}
                      y2={y1 - (k ? 0 : 5)}
                      stroke="var(--faint)"
                      strokeDasharray="2 3"
                      opacity=".7"
                    />
                    <circle
                      cx={x(h)}
                      cy={y0}
                      r="2.3"
                      fill="hsl(var(--card))"
                      stroke="var(--faint)"
                    />
                  </g>
                ))}
              </g>
            );
          })}
          {rows.map((r, i) => {
            const cy = centre(i);
            const pad = r.depth * indent;
            if (r.type === 'group') {
              const g = r.group;
              const a = Math.max(...g.lanes.map(laneFrom));
              const b = Math.min(...g.lanes.map(laneTo));
              const bw = Math.max(4, x(b) - x(a));
              const tag = `${String(lanesPeak(g.lanes))} at once`;
              return (
                <g
                  key={g.key}
                  className="cursor-pointer outline-none"
                  role="button"
                  tabIndex={0}
                  aria-expanded={!r.collapsed}
                  aria-label={`${g.label}, ${plural(g.lanes.length, 'box', 'boxes')}, ${tag}`}
                  onClick={() => toggle(g.key)}
                  onKeyDown={(e: KeyboardEvent<SVGGElement>) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggle(g.key);
                    }
                  }}
                  onMouseEnter={() => setHover(null)}
                >
                  <rect x="0" y={rowY[i]} width={w} height={groupH} fill="transparent" />
                  <path
                    d={
                      r.collapsed
                        ? `M${String(pad + 8)},${String(cy - 4)}l5,4l-5,4z`
                        : `M${String(pad + 6)},${String(cy - 3)}l4,5l4,-5z`
                    }
                    fill="hsl(var(--muted-foreground))"
                  />
                  <foreignObject
                    x={pad + 18}
                    y={rowY[i]! + 3}
                    width={labelW - pad - 24}
                    height={groupH - 6}
                  >
                    <div
                      className={cn(
                        'flex h-full items-center truncate text-[12.5px] leading-tight text-foreground',
                        g.kind === 'project' ? 'font-semibold' : 'font-medium',
                      )}
                      title={g.label}
                    >
                      <span className="truncate">{g.label}</span>
                    </div>
                  </foreignObject>
                  <rect
                    x={x(a)}
                    y={cy - 8}
                    width={bw}
                    height="16"
                    rx="5"
                    fill={`url(#${hatch})`}
                    stroke="hsl(var(--border))"
                    onMouseLeave={() => setCard(null)}
                    onMouseMove={(ev) =>
                      showCard(
                        ev,
                        <>
                          <div className="font-medium text-foreground">{g.label}</div>
                          <div className="text-muted-foreground">
                            {g.kind === 'project' ? 'Project' : 'Manager session'} · {at(a)} –{' '}
                            {b <= 0.01 ? 'now' : at(b)}
                          </div>
                          <div className="mt-1.5 flex gap-3 border-t border-border pt-1.5 font-mono text-[11px] text-muted-foreground">
                            <span>
                              <b className="font-semibold text-foreground">{g.lanes.length}</b>{' '}
                              {g.lanes.length === 1 ? 'box' : 'boxes'}
                            </span>
                            <span>
                              <b className="font-semibold text-foreground">{lanesPeak(g.lanes)}</b>{' '}
                              at once
                            </span>
                          </div>
                        </>,
                      )
                    }
                  />
                  <text
                    x={bw > tag.length * 6.4 + 14 ? x(a) + 7 : x(a) + bw + 6}
                    y={cy + 3.5}
                    className={cn(
                      'font-mono',
                      bw > tag.length * 6.4 + 14 ? 'fill-foreground' : 'fill-muted-foreground',
                    )}
                    fontSize="10.5"
                    pointerEvents="none"
                  >
                    {tag}
                  </text>
                </g>
              );
            }
            const l = r.lane;
            const live = l.box?.status === 'running';
            const Glyph = agentIcon(l.agent ?? '');
            const boxId = l.box?.id;
            return (
              <g
                key={l.key}
                className={boxId ? 'cursor-pointer outline-none' : ''}
                onClick={() => boxId && onOpen?.(boxId)}
                onMouseEnter={() => setHover(i)}
                // A lane with a box is a link to it, by keyboard too.
                {...(boxId
                  ? {
                      role: 'link',
                      tabIndex: 0,
                      'aria-label': `Open ${l.label}`,
                      onFocus: () => setHover(i),
                      onBlur: () => setHover(null),
                      onKeyDown: (e: KeyboardEvent<SVGGElement>) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onOpen?.(boxId);
                        }
                      },
                    }
                  : {})}
              >
                <rect
                  x="0"
                  y={rowY[i]}
                  width={w}
                  height={rowH}
                  fill={hover === i ? 'hsl(var(--muted) / .55)' : 'transparent'}
                  rx="6"
                />
                <foreignObject
                  x={6 + pad}
                  y={rowY[i]! + 3}
                  width={labelW - 14 - pad}
                  height={rowH - 6}
                >
                  <div className="flex h-full items-center gap-2 text-[12.5px] leading-tight text-foreground">
                    <Glyph className="size-3.5 flex-none text-muted-foreground" />
                    <span className="min-w-0 truncate">{l.label}</span>
                  </div>
                </foreignObject>
                <line x1={labelW} x2={labelW + plotW} y1={cy} y2={cy} stroke="var(--grid)" />
                {l.segs.map(([f, e, k], j) => {
                  const run = k === 'running';
                  return (
                    <rect
                      key={j}
                      x={x(f)}
                      y={cy - (run ? 5 : 3)}
                      width={Math.max(2, x(e) - x(f))}
                      height={run ? 10 : 6}
                      rx={run ? 5 : 3}
                      fill={SEG_COLOR[k]}
                      opacity={run ? 0.9 : 0.55}
                      onMouseMove={(ev) => segCard(l, f, e, k, ev)}
                      onMouseLeave={() => setCard(null)}
                    />
                  );
                })}
                {live ? (
                  <circle
                    cx={x(0)}
                    cy={cy}
                    r="4"
                    fill="var(--c1)"
                    stroke="hsl(var(--card))"
                    strokeWidth="2"
                  />
                ) : null}
                {l.pushes.map((c, j) => (
                  <circle
                    key={`c${String(j)}`}
                    cx={x(c)}
                    cy={cy}
                    r="2.4"
                    fill="hsl(var(--card))"
                    stroke="var(--green-ink)"
                    strokeWidth="1.4"
                  />
                ))}
                {l.merges.map((p, j) => (
                  <g key={`p${String(j)}`} transform={`translate(${String(x(p))},${String(cy)})`}>
                    <rect
                      x="-5"
                      y="-5"
                      width="10"
                      height="10"
                      rx="2"
                      transform="rotate(45)"
                      fill="var(--violet)"
                      stroke="hsl(var(--card))"
                      strokeWidth="1.5"
                    />
                  </g>
                ))}
              </g>
            );
          })}
          <g pointerEvents="none">
            <line x1={x(0)} x2={x(0)} y1="0" y2={H - 22} stroke="var(--c1)" strokeWidth="1.5" />
            <rect x={x(0) - 40} y={H - 21} width="40" height="17" rx="4" fill="var(--c1)" />
            <text
              x={x(0) - 20}
              y={H - 8.5}
              textAnchor="middle"
              className="font-mono"
              fontSize="10.5"
              fontWeight="600"
              fill="#fff"
            >
              {clock(now)}
            </text>
          </g>
        </svg>
      ) : null}
      {card && w ? (
        <div
          className="pointer-events-none absolute z-10 w-max max-w-[320px] rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-md"
          style={{
            left: Math.max(0, Math.min(card.left + 14, w - 320)),
            top: card.top + 16,
          }}
        >
          {card.body}
        </div>
      ) : null}
    </div>
  );
}

export function Legend({
  items,
}: {
  items: Array<{ label: string; color?: string; shape?: 'bar' | 'dot' | 'diamond'; op?: number }>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11.5px] text-muted-foreground">
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          {it.shape === 'dot' ? (
            <span className="size-[7px] rounded-full border-[1.4px] border-[var(--green-ink)] bg-card" />
          ) : it.shape === 'diamond' ? (
            <span
              className="size-[7px] rotate-45 rounded-[1.5px]"
              style={{ background: it.color }}
            />
          ) : (
            <span
              className="h-[6px] w-3 rounded-full"
              style={{ background: it.color, opacity: it.op ?? 0.9 }}
            />
          )}
          {it.label}
        </span>
      ))}
    </div>
  );
}
