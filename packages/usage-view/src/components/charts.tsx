import { useId, useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { maxOf, minOf, overlapAtLeast, overlapProfile } from '../aggregate.js';
import { groupLanes, laneRows } from '../lanes.js';
import type { LaneGroup, LaneParent } from '../lanes.js';
import type { AgentId, ProviderId } from '../schema.js';
import {
  AGENT_COLOR,
  AGENT_LABEL as AGENT_LABEL_SHORT,
  DOW,
  MONTHS,
  barPath,
  barPathDown,
  dayMonth,
  dayNum,
  dow,
  fmt,
  fullDay,
  hm,
  monthIdx,
  nf,
  niceMax,
} from './format.js';
import { TipRow, useTip, useWidth } from './hooks.js';
import { AgentGlyph } from './marks.js';

const max0 = (xs: readonly number[]): number => xs.reduce((a, b) => (b > a ? b : a), 0);

// ---------------------------------------------------------------------------
// Sparkline

export function Spark({
  values,
  color,
}: {
  values: readonly number[];
  color: string;
}): ReactElement {
  const [ref, W] = useWidth<SVGSVGElement>(260);
  const H = 38;
  if (values.length < 2) return <svg ref={ref} className="spark" />;
  const max = max0(values) || 1;
  const sx = (i: number): number => 4 + (i / (values.length - 1)) * (W - 10);
  const sy = (v: number): number => H - 5 - (v / max) * (H - 12);
  const pts = values.map((v, i) => `${sx(i)},${sy(v)}`).join(' L');
  const last = values.length - 1;
  return (
    <svg ref={ref} className="spark" viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <path
        d={`M${sx(0)},${H} L${pts} L${sx(last)},${H}Z`}
        style={{ fill: color }}
        fillOpacity={0.1}
      />
      <path
        d={`M${pts}`}
        fill="none"
        style={{ stroke: color }}
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle
        cx={sx(last)}
        cy={sy(values[last]!)}
        r={4}
        style={{ fill: color, stroke: 'var(--card)' }}
        strokeWidth={2}
      />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Gantt: one day's boxes as lanes, with the boxes-at-once strip on top

export interface GanttLane {
  agent: AgentId;
  provider: ProviderId;
  intervals: readonly (readonly [number, number])[];
  /** The box name; null on a public share, where the lane is "agent on provider". */
  label: string | null;
  /** `repo#n` of the merged PR; null on a share even when `merged`. */
  pr: string | null;
  merged: boolean;
  /** The project the box belongs to ("Project 2" on a share); null when unknown. */
  project: LaneParent | null;
  /** The manager session that made the box ("Session 1" on a share). */
  manager: LaneParent | null;
  /** The hub's box id, for the hover card's link; null on a share. */
  boxId: string | null;
  /** Tokens the box used that day; null when the payload has none (a share). */
  tokens: number | null;
}

export function laneName(l: GanttLane): string {
  return l.label ?? `${l.agent} on ${l.provider}`;
}

const laneSpans = (lanes: readonly GanttLane[]): { start: number; end: number }[] =>
  lanes.flatMap((l) => l.intervals.map(([start, end]) => ({ start, end })));

export function ganttSummary(lanes: readonly GanttLane[]): {
  peak: number;
  hours: number;
  busy: number;
  prs: number;
  /** Agent-hours over clock hours while 2+ boxes ran; 0 when none overlapped. */
  speedup: number;
} {
  const spans = laneSpans(lanes);
  const prof = overlapProfile(spans);
  const par = overlapAtLeast(spans, 2);
  return {
    peak: max0(prof.map((p) => p.n)),
    hours: spans.reduce((a, s) => a + s.end - s.start, 0),
    busy: prof.reduce((a, p) => a + p.end - p.start, 0),
    prs: lanes.filter((l) => l.merged).length,
    speedup: par.wallMs > 0 ? par.agentMs / par.wallMs : 0,
  };
}

const laneStart = (l: GanttLane): number => l.intervals[0]?.[0] ?? 0;
const laneEnd = (l: GanttLane): number => l.intervals[l.intervals.length - 1]?.[1] ?? 0;
const dur = (h: number): string =>
  h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : `${h.toFixed(1)} h`;

/**
 * One day's boxes as lanes, grouped by project and then manager session, with the
 * boxes-at-once strip on top. A group row draws a hatched bar over the time its boxes
 * ran and collapses on click; `now` (local clock hours) draws a cursor.
 */
export function Gantt({
  lanes,
  now = null,
  boxHref,
}: {
  lanes: readonly GanttLane[];
  now?: number | null;
  boxHref?: (boxId: string) => string;
}): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(900);
  const tip = useTip();
  const hatchId = useId().replace(/:/g, '');
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string): void =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const tree = useMemo(
    () =>
      groupLanes(lanes, {
        project: (l) => l.project,
        manager: (l) => l.manager,
        start: laneStart,
      }),
    [lanes],
  );
  const rows = laneRows(tree, collapsed);
  const narrow = W < 560;
  const LBL = narrow ? 118 : 200;
  const R = 12;
  const STRIP = 64;
  const LANE = 24;
  const GROUP = 28;
  const AX = 22;
  const TOP = STRIP + 16;
  const rowY: number[] = [];
  let acc = TOP;
  for (const r of rows) {
    rowY.push(acc);
    acc += r.type === 'group' ? GROUP : LANE;
  }
  const H = acc + AX;
  const spans = laneSpans(lanes);
  const minStart = spans.length ? minOf(spans.map((s) => s.start)) : 8;
  const maxEnd = spans.length ? maxOf(spans.map((s) => s.end)) : 20;
  const T0 = Math.max(0, Math.floor(Math.min(minStart, now ?? minStart) / 2) * 2);
  const T1 = Math.min(48, Math.max(T0 + 6, Math.ceil(Math.max(maxEnd, now ?? 0) / 2) * 2));
  const x = (h: number): number => LBL + ((h - T0) / (T1 - T0)) * (W - LBL - R);
  const prof = overlapProfile(spans);
  const peak = max0(prof.map((p) => p.n));
  const atPeak = prof.filter((p) => p.n === peak);
  const pa = atPeak[0]?.start ?? T0;
  const pb = atPeak[atPeak.length - 1]?.end ?? T0;
  const sy = (n: number): number => STRIP - (n / Math.max(peak, 1)) * (STRIP - 14);
  const tickStep = narrow ? 4 : 2;
  const indent = narrow ? 10 : 14;
  const cut = (s: string, room: number): string => {
    const max = Math.floor(room / 6.7);
    return s.length > max ? s.slice(0, Math.max(1, max - 1)) + '…' : s;
  };

  // The strip as a step line over [T0, T1], zero where nothing ran.
  let d = `M${x(T0)},${sy(0)}`;
  let t = T0;
  for (const p of prof) {
    if (p.start > t) d += `L${x(t)},${sy(0)}L${x(p.start)},${sy(0)}`;
    d += `L${x(p.start)},${sy(p.n)}L${x(p.end)},${sy(p.n)}`;
    t = p.end;
  }
  d += `L${x(t)},${sy(0)}L${x(T1)},${sy(0)}`;

  const running = (h: number): GanttLane[] =>
    lanes.filter((l) => l.intervals.some(([a, b]) => h >= a && h < b));
  const ticks: number[] = [];
  for (let h = T0; h <= T1; h += tickStep) ticks.push(h);

  // Each visible row's parent group row, for the connectors.
  const parentOf: (number | null)[] = rows.map(() => null);
  const open: number[] = [];
  rows.forEach((r, i) => {
    while (open.length && (rows[open[open.length - 1]!]!.depth ?? 0) >= r.depth) open.pop();
    parentOf[i] = open.length ? open[open.length - 1]! : null;
    if (r.type === 'group' && !r.collapsed) open.push(i);
  });
  const centre = (i: number): number => rowY[i]! + (rows[i]!.type === 'group' ? GROUP : LANE) / 2;

  const groupTip = (g: LaneGroup<GanttLane>, ev: React.MouseEvent): void => {
    const s = ganttSummary(g.lanes);
    const a = minOf(g.lanes.map(laneStart));
    const b = maxOf(g.lanes.map(laneEnd));
    tip.show(
      <>
        <div className="t">
          {g.label}
          <span className="muted"> {g.kind === 'project' ? 'project' : 'manager session'}</span>
        </div>
        <div className="r muted">
          {hm(a)} – {hm(b)}
        </div>
        <div className="hr" />
        <div className="tip-stats">
          <span>
            <b>{g.lanes.length}</b> {g.lanes.length === 1 ? 'box' : 'boxes'}
          </span>
          <span>
            <b>{s.peak}</b> at once
          </span>
          <span>
            <b>{dur(s.hours)}</b> of work
          </span>
          {s.prs > 0 && (
            <span>
              <b>{s.prs}</b> merged
            </span>
          )}
        </div>
      </>,
      ev,
    );
  };

  const segTip = (
    l: GanttLane,
    a: number,
    b: number,
    last: boolean,
    ev: React.MouseEvent,
  ): void => {
    const where = [l.project?.label, l.manager?.label].filter(Boolean).join(' · ');
    const total = l.intervals.reduce((s, [p, q]) => s + q - p, 0);
    tip.show(
      <>
        <div className="t tip-head">
          <span>{laneName(l)}</span>
          {boxHref && l.boxId ? <span className="tip-act">Open box ↗</span> : null}
        </div>
        <div className="r muted">
          {AGENT_LABEL_SHORT[l.agent] ?? l.agent} on {l.provider}
          {where ? ` · ${where}` : ''}
        </div>
        <div className="r muted">
          {hm(a)} – {hm(b)}
          {l.intervals.length > 1 ? `, one of ${l.intervals.length} stretches` : ''}
        </div>
        {l.merged && last && (
          <div className="r">
            Merged<b>{l.pr ?? 'a pull request'}</b>
          </div>
        )}
        <div className="hr" />
        <div className="tip-stats">
          <span>
            <b>{dur(b - a)}</b>
          </span>
          <span>
            <b>{dur(total)}</b> that day
          </span>
          {l.tokens !== null && (
            <span>
              <b>{fmt(l.tokens)}</b> tokens
            </span>
          )}
        </div>
      </>,
      ev,
    );
  };

  return (
    <div ref={ref} className="chart-wrap">
      <svg
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${peak} boxes at once`}
      >
        <defs>
          <pattern
            id={hatchId}
            width={6}
            height={6}
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width={6} height={6} style={{ fill: 'var(--line-2)' }} />
            <rect width={2} height={6} style={{ fill: 'var(--faint)' }} fillOpacity={0.55} />
          </pattern>
        </defs>
        {peak > 0 && (
          <rect
            x={x(pa)}
            y={4}
            width={Math.max(2, x(pb) - x(pa))}
            height={H - AX - 4}
            rx={4}
            style={{ fill: 'var(--green-soft)' }}
          />
        )}
        {ticks.map((h) => (
          <g key={h}>
            <line x1={x(h)} x2={x(h)} y1={STRIP + 8} y2={H - AX} className="grid-line" />
            <text x={x(h)} y={H - 6} textAnchor={h === T1 ? 'end' : 'middle'}>
              {String(h % 24).padStart(2, '0')}:00
            </text>
          </g>
        ))}
        <path d={d + 'Z'} style={{ fill: 'var(--w3)' }} fillOpacity={0.14} />
        <path
          d={d}
          fill="none"
          style={{ stroke: 'var(--w4)' }}
          strokeWidth={2}
          strokeLinejoin="round"
        />
        <line x1={LBL} x2={W - R} y1={STRIP} y2={STRIP} className="axis-line" />
        <text x={LBL - 10} y={sy(peak) + 4} textAnchor="end">
          {peak}
        </text>
        <text x={LBL - 10} y={STRIP + 4} textAnchor="end">
          0
        </text>
        <text x={0} y={STRIP / 2 + 4} className="strong-label">
          {narrow ? 'At once' : 'Boxes at once'}
        </text>
        {peak > 0 && (
          <text x={(x(pa) + x(pb)) / 2} y={sy(peak) - 6} textAnchor="middle" className="peak-label">
            {peak} at once · {hm(pa)}
          </text>
        )}
        <rect
          x={LBL}
          y={0}
          width={Math.max(0, W - LBL - R)}
          height={STRIP}
          fill="transparent"
          onMouseMove={(ev) => {
            const r = (
              ev.currentTarget.ownerSVGElement ?? ev.currentTarget
            ).getBoundingClientRect();
            const h = T0 + ((ev.clientX - r.left - LBL) / (W - LBL - R)) * (T1 - T0);
            const on = running(h);
            tip.show(
              <>
                <div className="t">
                  {hm(h)} · {on.length} running
                </div>
                {on.map((l, i) => (
                  <div key={i} className="r muted">
                    {laneName(l)}
                  </div>
                ))}
              </>,
              ev,
            );
          }}
          onMouseLeave={tip.hide}
        />
        {/* Connectors first, under the bars: a parent's bar to where each child starts and ends. */}
        {rows.map((r, i) => {
          const p = parentOf[i];
          if (p === null || p === undefined) return null;
          const parent = rows[p]!;
          if (parent.type !== 'group') return null;
          const kids = r.type === 'lane' ? [r.lane] : r.group.lanes;
          const a = minOf(kids.map(laneStart));
          const b = maxOf(kids.map(laneEnd));
          const y0 = centre(p) + 6;
          const y1 = centre(i);
          return (
            <g key={`c${i}`} className="gantt-link">
              {[a, b].map((h, k) => (
                <g key={k}>
                  <line x1={x(h)} x2={x(h)} y1={y0} y2={y1 - (k ? 0 : 7)} strokeDasharray="2 3" />
                  <circle cx={x(h)} cy={y0} r={2.4} />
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
            const a = minOf(g.lanes.map(laneStart));
            const b = maxOf(g.lanes.map(laneEnd));
            const s = ganttSummary(g.lanes);
            const bw = Math.max(4, x(b) - x(a));
            const tag = `${s.peak} at once`;
            return (
              <g
                key={g.key}
                className="gantt-group"
                role="button"
                tabIndex={0}
                aria-expanded={!r.collapsed}
                aria-label={`${g.label}, ${g.lanes.length} boxes, ${tag}`}
                onClick={() => toggle(g.key)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggle(g.key);
                  }
                }}
              >
                <rect x={0} y={rowY[i]!} width={W} height={GROUP} fill="transparent" />
                <path
                  d={
                    r.collapsed
                      ? `M${pad + 3},${cy - 4}l5,4l-5,4z`
                      : `M${pad + 1},${cy - 3}l4,5l4,-5z`
                  }
                  className="chev"
                />
                <text x={pad + 14} y={cy + 4} className={`group-label ${g.kind}`}>
                  <title>{g.label}</title>
                  {cut(g.label, LBL - pad - 22)}
                </text>
                <rect
                  x={x(a)}
                  y={cy - 9}
                  width={bw}
                  height={18}
                  rx={5}
                  fill={`url(#${hatchId})`}
                  className="group-bar"
                  onMouseMove={(ev) => groupTip(g, ev)}
                  onMouseLeave={tip.hide}
                />
                {bw > tag.length * 6.4 + 14 ? (
                  <text x={x(a) + 7} y={cy + 4} className="group-tag">
                    {tag}
                  </text>
                ) : (
                  <text x={x(a) + bw + 6} y={cy + 4} className="group-tag out">
                    {tag}
                  </text>
                )}
              </g>
            );
          }
          const l = r.lane;
          const color = AGENT_COLOR[l.agent];
          const segs = l.intervals;
          const end = laneEnd(l);
          const href = boxHref && l.boxId ? boxHref(l.boxId) : null;
          const body = (
            <>
              {segs.length > 1 && (
                <line
                  x1={x(segs[0]![0])}
                  x2={x(end)}
                  y1={cy}
                  y2={cy}
                  style={{ stroke: 'var(--line)' }}
                  strokeWidth={2}
                  strokeDasharray="2 3"
                />
              )}
              {segs.map(([a, b], si) => (
                <rect
                  key={si}
                  x={x(a)}
                  y={cy - 7}
                  width={Math.max(3, x(b) - x(a))}
                  height={14}
                  rx={7}
                  className="u-grow-x seg"
                  style={{ fill: color, animationDelay: `${i * 30}ms` }}
                  onMouseMove={(ev) => segTip(l, a, b, si === segs.length - 1, ev)}
                  onMouseLeave={tip.hide}
                />
              ))}
            </>
          );
          return (
            <g key={`l${i}`}>
              <AgentGlyph agent={l.agent} x={pad} y={cy - 8} size={16} />
              <text x={pad + 24} y={cy + 4} className="lane-label">
                <title>{laneName(l)}</title>
                {cut(laneName(l), LBL - pad - 30)}
              </text>
              {href ? (
                <a href={href} aria-label={`Open ${laneName(l)}`}>
                  {body}
                </a>
              ) : (
                body
              )}
              {l.merged && (
                <g
                  onMouseMove={(ev) =>
                    tip.show(
                      <>
                        <div className="t">Merged {l.pr ?? 'a pull request'}</div>
                        <div className="r muted">
                          {laneName(l)} · {hm(end)}
                        </div>
                      </>,
                      ev,
                    )
                  }
                  onMouseLeave={tip.hide}
                >
                  <circle
                    cx={x(end)}
                    cy={cy}
                    r={7}
                    style={{ fill: 'var(--violet)', stroke: 'var(--card)' }}
                    strokeWidth={2}
                  />
                  <path
                    d={`M${x(end) - 3},${cy}l2,2l4,-4`}
                    fill="none"
                    stroke="#fff"
                    strokeWidth={1.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              )}
            </g>
          );
        })}
        {now !== null && now >= T0 && now <= T1 && (
          <g className="now-cursor" pointerEvents="none">
            <line x1={x(now)} x2={x(now)} y1={STRIP + 4} y2={H - AX} />
            <rect x={x(now) - 22} y={H - AX - 18} width={44} height={16} rx={4} />
            <text x={x(now)} y={H - AX - 6} textAnchor="middle">
              {hm(now)}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Boxes at once, every day: peak bars and the average line

export interface ConcRow {
  date: string;
  peak: number;
  avgAtOnce: number;
  agentHours: number;
  prsMerged: number;
}

export function ConcChart({ rows }: { rows: readonly ConcRow[] }): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(560);
  const tip = useTip();
  const H = 230;
  const L = 30;
  const R = 8;
  const T = 12;
  const B = 26;
  const top = max0(rows.map((r) => r.peak));
  const max = top <= 10 ? Math.max(4, Math.ceil((top + 1) / 2) * 2) : niceMax(top);
  const ticks =
    max <= 12
      ? Array.from({ length: max / 2 + 1 }, (_, i) => i * 2)
      : [0, 1, 2, 3, 4].map((i) => (max / 4) * i);
  const y = (v: number): number => T + (H - T - B) * (1 - v / max);
  const n = Math.max(rows.length, 1);
  const slot = Math.max(0, (W - L - R) / n);
  const bw = Math.max(1, Math.min(16, slot - 3));
  const px = (i: number): number => L + slot * i + slot / 2;
  const line = rows.map((r, i) => `${px(i)},${y(r.avgAtOnce)}`).join(' L');
  const last = rows[rows.length - 1];
  return (
    <div ref={ref} className="chart-wrap">
      <svg
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Boxes at once per day"
      >
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v ? 'grid-line' : 'axis-line'} />
            <text x={L - 8} y={y(v) + 4} textAnchor="end">
              {v}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const bx = L + slot * i + (slot - bw) / 2;
          const best = r.peak === top && top > 0;
          return (
            <g key={r.date}>
              {r.peak > 0 && (
                <path
                  d={barPath(bx, y(r.peak), bw, y(0) - y(r.peak), 4)}
                  className="u-grow"
                  style={{ fill: best ? 'var(--w4)' : 'var(--w2)', animationDelay: `${i * 18}ms` }}
                />
              )}
              {best && (
                <text x={bx + bw / 2} y={y(r.peak) - 6} textAnchor="middle" className="peak-label">
                  {r.peak}
                </text>
              )}
              {dayTick(r.date, i, rows.length) && (
                <text x={bx + bw / 2} y={H - 6} textAnchor="middle">
                  {dayTick(r.date, i, rows.length)}
                </text>
              )}
            </g>
          );
        })}
        {rows.length > 1 && (
          <path
            d={`M${line}`}
            fill="none"
            style={{ stroke: 'var(--s6)' }}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}
        {last && (
          <circle
            cx={px(rows.length - 1)}
            cy={y(last.avgAtOnce)}
            r={4}
            style={{ fill: 'var(--s6)', stroke: 'var(--card)' }}
            strokeWidth={2}
          />
        )}
        {rows.map((r, i) => (
          <rect
            key={r.date}
            x={L + slot * i}
            y={T}
            width={slot}
            height={H - T - B}
            fill="transparent"
            onMouseMove={(ev) =>
              tip.show(
                <>
                  <div className="t">{dayMonth(r.date)}</div>
                  <TipRow color="var(--w3)" label="Most at once" value={r.peak} />
                  <TipRow color="var(--s6)" label="Average" value={r.avgAtOnce.toFixed(1)} />
                  <div className="hr" />
                  <div className="r muted">
                    {nf(r.agentHours)} agent-hours · {r.prsMerged} PRs
                  </div>
                </>,
                ev,
              )
            }
            onMouseLeave={tip.hide}
          />
        ))}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Hero: boxes at once over the window, stacked by agent, with each day's peak

export interface HeroRow {
  date: string;
  /** Average boxes at once while any ran, by series key: agent-hours over wall hours. */
  parts: Record<string, number>;
  peak: number;
  agentHours: number;
  wallHours: number;
}

export function HeroChart({
  rows,
  series,
}: {
  rows: readonly HeroRow[];
  series: readonly StackSeries[];
}): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(680);
  const tip = useTip();
  const H = W < 520 ? 170 : 210;
  const L = 26;
  const R = 4;
  const T = 14;
  const B = 22;
  const top = max0(rows.map((r) => r.peak));
  // Whole boxes on the axis: steps of 1 up to 6, then 2, then a quarter of the top.
  const step = top <= 6 ? 1 : top <= 12 ? 2 : Math.ceil(top / 4);
  const max = top <= 6 ? Math.max(2, top) : Math.ceil(top / step) * step;
  const ticks = Array.from({ length: Math.floor(max / step) + 1 }, (_, i) => i * step);
  const y = (v: number): number => T + (H - T - B) * (1 - v / max);
  const n = Math.max(rows.length, 1);
  const slot = Math.max(0, (W - L - R) / n);
  const gap = slot > 8 ? 2 : slot > 3 ? 1 : 0;
  const bw = Math.max(1, Math.min(28, slot - gap));
  // A narrow chart drops a label that would run into the one before (30 then 1).
  let lastLabelX = -Infinity;
  const labels = rows.map((r, i) => {
    const text = dayTick(r.date, i, rows.length);
    const cx = L + slot * i + slot / 2;
    if (!text || cx - lastLabelX < text.length * 7 + 8) return null;
    lastLabelX = cx;
    return text;
  });
  return (
    <div ref={ref} className="chart-wrap hero-chart">
      <svg
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`Boxes at once per day, by agent; most at once ${top}`}
      >
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v ? 'grid-line' : 'axis-line'} />
            <text x={L - 8} y={y(v) + 4} textAnchor="end">
              {nf(v)}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = L + slot * i + (slot - bw) / 2;
          const label = labels[i];
          const present = series.filter((s) => (r.parts[s.key] ?? 0) > 0);
          let acc = 0;
          return (
            <g key={r.date}>
              <g className="u-grow" style={{ animationDelay: `${i * 12}ms` }}>
                {present.map((s, si) => {
                  const v = r.parts[s.key] ?? 0;
                  const y1 = y(acc + v);
                  const y0 = y(acc);
                  acc += v;
                  const h = Math.max(0, y0 - y1 - (si ? gap : 0));
                  if (h <= 0.4) return null;
                  return (
                    <path
                      key={s.key}
                      d={
                        si === present.length - 1
                          ? barPath(x, y1, bw, h, Math.min(4, bw / 2))
                          : `M${x},${y1}h${bw}v${h}h${-bw}z`
                      }
                      style={{ fill: s.color }}
                    />
                  );
                })}
              </g>
              {r.peak > 0 && (
                <line
                  x1={x - (bw > 6 ? 1 : 0)}
                  x2={x + bw + (bw > 6 ? 1 : 0)}
                  y1={y(r.peak)}
                  y2={y(r.peak)}
                  className="peak-tick"
                />
              )}
              {label && (
                <text x={x + bw / 2} y={H - 6} textAnchor="middle">
                  {label}
                </text>
              )}
              <rect
                x={L + slot * i}
                y={T}
                width={slot}
                height={H - T - B}
                fill="transparent"
                onMouseMove={(ev) =>
                  tip.show(
                    <>
                      <div className="t">{dayMonth(r.date)}</div>
                      {r.peak > 0 ? (
                        <>
                          {[...present]
                            .sort((a, b) => (r.parts[b.key] ?? 0) - (r.parts[a.key] ?? 0))
                            .map((s) => (
                              <TipRow
                                key={s.key}
                                color={s.color}
                                label={s.label}
                                value={(r.parts[s.key] ?? 0).toFixed(1)}
                              />
                            ))}
                          <div className="hr" />
                          <div className="r">
                            Most at once<b>{r.peak}</b>
                          </div>
                          <div className="r muted">
                            {nf(r.agentHours)} agent-hours in {nf(r.wallHours)} h
                          </div>
                        </>
                      ) : (
                        <div className="r muted">No boxes ran</div>
                      )}
                    </>,
                    ev,
                  )
                }
                onMouseLeave={tip.hide}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Which x labels to print: day 1 and every 5th in a month, sparser for longer windows. */
export function dayTick(date: string, i: number, n: number): string | null {
  const d = dayNum(date);
  if (n <= 8) return `${DOW[dow(date)]} ${d}`;
  if (n <= 31) return d === 1 || d % 5 === 0 ? String(d) : i === 0 ? String(d) : null;
  if (n <= 120) return d === 1 || d === 15 ? `${d} ${MONTHS[monthIdx(date)]}` : null;
  return d === 1 ? MONTHS[monthIdx(date)]! : null;
}

// ---------------------------------------------------------------------------
// Daily stacked bars, with a hatched forecast to the end of the window

export interface StackSeries {
  key: string;
  label: string;
  color: string;
}

export interface StackRow {
  date: string;
  forecast: boolean;
  total: number;
  /** Values per series key, summing to `total` (or less). */
  parts: Record<string, number>;
  prsMerged: number;
  commits: number;
}

export function DailyChart({
  rows,
  series,
  format,
  showToday,
}: {
  rows: readonly StackRow[];
  series: readonly StackSeries[];
  format: (v: number) => string;
  showToday: boolean;
}): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(1100);
  const tip = useTip();
  const hatchId = useId().replace(/:/g, '');
  const H = 300;
  const L = 48;
  const R = 8;
  const T = 12;
  const B = 40;
  const max = niceMax(max0(rows.map((r) => r.total)));
  const y = (v: number): number => T + (H - T - B) * (1 - v / max);
  const n = Math.max(rows.length, 1);
  const slot = Math.max(0, (W - L - R) / n);
  const bw = Math.max(1, Math.min(24, slot - 4));
  const todayIdx = rows.findIndex((r) => r.forecast);
  return (
    <div ref={ref} className="chart-wrap">
      <svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Per day">
        <defs>
          <pattern
            id={hatchId}
            width={5}
            height={5}
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <rect width={5} height={5} style={{ fill: 'var(--hatch-bg)' }} />
            <rect width={2} height={5} style={{ fill: 'var(--s1)' }} fillOpacity={0.55} />
          </pattern>
        </defs>
        {[0, 1, 2, 3, 4].map((i) => {
          const v = (max / 4) * i;
          return (
            <g key={i}>
              <line
                x1={L}
                x2={W - R}
                y1={y(v)}
                y2={y(v)}
                className={i ? 'grid-line' : 'axis-line'}
              />
              <text x={L - 8} y={y(v) + 4} textAnchor="end">
                {i ? format(v) : '0'}
              </text>
            </g>
          );
        })}
        {showToday && todayIdx > 0 && (
          <>
            <line
              x1={L + slot * todayIdx}
              x2={L + slot * todayIdx}
              y1={T}
              y2={H - B + 6}
              style={{ stroke: 'var(--faint)' }}
              strokeDasharray="3 3"
            />
            <text
              x={L + slot * todayIdx - slot / 2}
              y={H - 6}
              textAnchor="middle"
              className="today-label"
            >
              today
            </text>
          </>
        )}
        {rows.map((r, i) => {
          const x = L + slot * i + (slot - bw) / 2;
          const label = dayTick(r.date, i, rows.length);
          let acc = 0;
          const present = series.filter((s) => (r.parts[s.key] ?? 0) > 0);
          return (
            <g key={r.date}>
              <g className="u-grow" style={{ animationDelay: `${i * 18}ms` }}>
                {r.forecast
                  ? r.total > 0 && (
                      <path
                        d={barPath(x, y(r.total), bw, y(0) - y(r.total), 4)}
                        fill={`url(#${hatchId})`}
                      />
                    )
                  : present.map((s, si) => {
                      const seg = r.parts[s.key] ?? 0;
                      const y1 = y(acc + seg);
                      const y0 = y(acc);
                      acc += seg;
                      const isTop = si === present.length - 1;
                      const h = Math.max(0, y0 - y1 - (si ? 2 : 0));
                      if (h <= 0.4) return null;
                      return (
                        <path
                          key={s.key}
                          d={isTop ? barPath(x, y1, bw, h, 4) : `M${x},${y1}h${bw}v${h}h${-bw}z`}
                          style={{ fill: s.color }}
                        />
                      );
                    })}
              </g>
              {label && (
                <text x={x + bw / 2} y={H - B + 18} textAnchor="middle">
                  {label}
                </text>
              )}
              <rect
                x={L + slot * i}
                y={T}
                width={slot}
                height={H - T - B}
                fill="transparent"
                onMouseMove={(ev) =>
                  tip.show(
                    <>
                      <div className="t">
                        {dayMonth(r.date)}
                        {r.forecast && <span className="muted"> forecast</span>}
                      </div>
                      {!r.forecast && (
                        <>
                          {[...present]
                            .sort((a, b) => (r.parts[b.key] ?? 0) - (r.parts[a.key] ?? 0))
                            .map((s) => (
                              <TipRow
                                key={s.key}
                                color={s.color}
                                label={s.label}
                                value={format(r.parts[s.key] ?? 0)}
                              />
                            ))}
                          <div className="hr" />
                        </>
                      )}
                      <div className="r">
                        Total<b>{format(r.total)}</b>
                      </div>
                      {!r.forecast && (
                        <div className="r muted">
                          {r.prsMerged} PRs merged · {nf(r.commits)} commits
                        </div>
                      )}
                    </>,
                    ev,
                  )
                }
                onMouseLeave={tip.hide}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Activity wall: one square per day, weeks as columns, Sunday on top

export interface WallCell {
  date: string;
  value: number;
  /** The tooltip body; null for an empty day. */
  detail: ReactNode;
}

const WALL_RAMP = ['var(--w0)', 'var(--w1)', 'var(--w2)', 'var(--w3)', 'var(--w4)', 'var(--w5)'];

/** Quantile cuts over the non-zero values, so one huge day does not flatten the rest. */
export function wallLevels(values: readonly number[]): (v: number) => number {
  const vals = values.filter((v) => v > 0).sort((a, b) => a - b);
  const q = (p: number): number => vals[Math.floor(p * (vals.length - 1))] ?? 1;
  const cuts = [q(0.2), q(0.45), q(0.7), q(0.9)];
  return (v: number) => (v <= 0 ? 0 : 1 + cuts.filter((c) => v > c).length);
}

/**
 * The last days as a calendar: one row per week (Monday first), one square per day,
 * sized to fill the card so a sprint reads at a glance.
 */
export function Wall({
  cells,
  firstDate,
}: {
  cells: readonly WallCell[];
  firstDate: string | null;
}): ReactElement {
  const [ref, avail] = useWidth<HTMLDivElement>(640);
  const tip = useTip();
  const gap = 4;
  const L = 44;
  const T = 18;
  const lead = cells.length ? (dow(cells[0]!.date) + 6) % 7 : 0;
  const weeks = Math.max(1, Math.ceil((cells.length + lead) / 7));
  const colW = Math.max(26, Math.min(120, Math.floor((avail - L) / 7)));
  const cw = colW - gap;
  const ch = Math.max(22, Math.min(40, cw));
  const W = L + 7 * colW;
  const H = T + weeks * (ch + gap);
  const level = useMemo(() => wallLevels(cells.map((c) => c.value)), [cells]);
  return (
    <div ref={ref} className="wall-measure">
      <svg
        className="wall-svg"
        width={W}
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Activity per day"
      >
        {[1, 2, 3, 4, 5, 6, 0].map((d, col) => (
          <text key={d} x={L + col * colW} y={11}>
            {DOW[d]}
          </text>
        ))}
        {cells.map((c, idx) => {
          const i = idx + lead;
          const row = Math.floor(i / 7);
          const col = i % 7;
          const x = L + col * colW;
          const yy = T + row * (ch + gap);
          const lv = level(c.value);
          const isToday = idx === cells.length - 1;
          const weekLabel = col === 0 || idx === 0;
          return (
            <g key={c.date}>
              {weekLabel && (
                <text x={0} y={yy + ch / 2 + 4}>
                  {dayNum(c.date)} {MONTHS[monthIdx(c.date)]}
                </text>
              )}
              <rect
                x={x}
                y={yy}
                width={cw}
                height={ch}
                rx={4}
                className="cell u-pop"
                style={{ fill: WALL_RAMP[lv], animationDelay: `${row * 40 + col * 12}ms` }}
                onMouseMove={(ev) =>
                  tip.show(
                    <>
                      <div className="t">{fullDay(c.date)}</div>
                      {c.detail ?? (
                        <div className="muted">
                          {firstDate && c.date < firstDate
                            ? 'Before your first box'
                            : 'No activity'}
                        </div>
                      )}
                    </>,
                    ev,
                  )
                }
                onMouseLeave={tip.hide}
              />
              {cw >= 30 && (
                <text className={`wall-day l${lv}`} x={x + 6} y={yy + 13}>
                  {dayNum(c.date)}
                </text>
              )}
              {isToday && (
                <rect
                  x={x - 1.5}
                  y={yy - 1.5}
                  width={cw + 3}
                  height={ch + 3}
                  rx={5}
                  fill="none"
                  style={{ stroke: 'var(--ink)' }}
                  strokeWidth={1.5}
                />
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Punchcard: when the agents work

export function Punchcard({ grid }: { grid: readonly (readonly number[])[] }): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(560);
  const tip = useTip();
  const H = 230;
  const L = 36;
  const T = 8;
  const B = 26;
  const R = 6;
  const cw = Math.max(0, (W - L - R) / 24);
  const ch = (H - T - B) / 7;
  const order = [1, 2, 3, 4, 5, 6, 0];
  const max = max0(grid.flat()) || 1;
  return (
    <div ref={ref} className="chart-wrap">
      <svg
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Agent-hours by hour of day"
      >
        <rect
          x={L}
          y={T - 4}
          width={cw * 7}
          height={H - T - B + 8}
          rx={6}
          style={{ fill: 'var(--night)' }}
        />
        <text x={L + cw * 3.5} y={H - 2} textAnchor="middle" className="night-label">
          overnight
        </text>
        {order.map((d, ri) => (
          <g key={d}>
            <text x={0} y={T + ri * ch + ch / 2 + 4}>
              {DOW[d]}
            </text>
            {(grid[d] ?? []).map((v, h) => {
              const rr = Math.max(1.5, Math.sqrt(v / max) * Math.min(cw, ch) * 0.46);
              return (
                <circle
                  key={h}
                  cx={L + h * cw + cw / 2}
                  cy={T + ri * ch + ch / 2}
                  r={rr}
                  className="u-pop"
                  style={{
                    fill: h < 7 ? 'var(--s6)' : 'var(--w4)',
                    animationDelay: `${(ri * 24 + h) * 4}ms`,
                  }}
                  fillOpacity={0.25 + 0.75 * (v / max)}
                  onMouseMove={(ev) =>
                    tip.show(
                      <>
                        <div className="t">
                          {DOW[d]}s, {String(h).padStart(2, '0')}:00–
                          {String(h + 1).padStart(2, '0')}:00
                        </div>
                        <div className="r">
                          Agent-hours<b>{Math.round(v * 10) / 10} h</b>
                        </div>
                      </>,
                      ev,
                    )
                  }
                  onMouseLeave={tip.hide}
                />
              );
            })}
          </g>
        ))}
        {[0, 6, 12, 18, 23].map((h) => (
          <text key={h} x={L + h * cw + cw / 2} y={H - 14} textAnchor="middle">
            {String(h).padStart(2, '0')}
          </text>
        ))}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Lines changed per day: additions up, deletions down

export interface DiffRow {
  date: string;
  additions: number;
  deletions: number;
  prsMerged: number;
}

export function DiffChart({ rows }: { rows: readonly DiffRow[] }): ReactElement {
  const [ref, W] = useWidth<HTMLDivElement>(560);
  const tip = useTip();
  const H = 240;
  const L = 46;
  const R = 8;
  const T = 10;
  const B = 26;
  const maxA = niceMax(max0(rows.map((r) => r.additions)));
  const maxD = niceMax(max0(rows.map((r) => r.deletions)));
  const span = maxA + maxD;
  const mid = T + (H - T - B) * (maxA / span);
  const k = (H - T - B) / span;
  const n = Math.max(rows.length, 1);
  const slot = Math.max(0, (W - L - R) / n);
  const bw = Math.max(1, Math.min(16, slot - 3));
  return (
    <div ref={ref} className="chart-wrap">
      <svg
        width="100%"
        height={H}
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Lines changed per day"
      >
        {[maxA, maxA / 2, 0, -maxD].map((v) => (
          <g key={v}>
            <line
              x1={L}
              x2={W - R}
              y1={mid - v * k}
              y2={mid - v * k}
              className={v === 0 ? 'axis-line' : 'grid-line'}
            />
            <text x={L - 8} y={mid - v * k + 4} textAnchor="end">
              {v === 0 ? '0' : (v > 0 ? '+' : '−') + fmt(Math.abs(v))}
            </text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = L + slot * i + (slot - bw) / 2;
          const label = dayTick(r.date, i, rows.length);
          const net = r.additions - r.deletions;
          return (
            <g key={r.date}>
              {r.additions > 0 && (
                <path
                  d={barPath(x, mid - r.additions * k, bw, Math.max(0, r.additions * k - 1), 4)}
                  className="u-grow"
                  style={{ fill: 'var(--add)', animationDelay: `${i * 20}ms` }}
                />
              )}
              {r.deletions > 0 && (
                <path
                  d={barPathDown(x, mid + 1, bw, Math.max(0, r.deletions * k - 1), 4)}
                  style={{ fill: 'var(--del)' }}
                  fillOpacity={0.85}
                />
              )}
              {label && (
                <text x={x + bw / 2} y={H - 6} textAnchor="middle">
                  {label}
                </text>
              )}
              <rect
                x={L + slot * i}
                y={T}
                width={slot}
                height={H - T - B}
                fill="transparent"
                onMouseMove={(ev) =>
                  tip.show(
                    <>
                      <div className="t">{dayMonth(r.date)}</div>
                      <TipRow color="var(--add)" label="Added" value={'+' + nf(r.additions)} />
                      <TipRow color="var(--del)" label="Removed" value={'−' + nf(r.deletions)} />
                      <div className="hr" />
                      <div className="r">
                        {r.prsMerged} PRs merged
                        <b>
                          net {net >= 0 ? '+' : '−'}
                          {nf(Math.abs(net))}
                        </b>
                      </div>
                    </>,
                    ev,
                  )
                }
                onMouseLeave={tip.hide}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
