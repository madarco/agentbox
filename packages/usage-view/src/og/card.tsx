import type { ReactElement } from 'react';
import { hoursSaved } from '../index.js';
import type { AgentId, ProviderId, UsageShare } from '../index.js';
import { OG, boxMark } from './tokens.js';
import {
  TAGLINE,
  dayMonth,
  hasSaving,
  hm,
  num,
  periodText,
  sessionsTitle,
  shareTitle,
  usdText,
} from './format.js';
import {
  AXIS_W,
  MAX_BARS,
  ROW_GAP,
  axisTop,
  barWidth,
  chartLayout,
  dailySeries,
  dayProfile,
} from './series.js';
import type { DailySeries, DayProfile } from './series.js';

export const OG_SIZE = { width: 1200, height: 630 } as const;
export const OG_ALT =
  'Usage shared from AgentBox: how many times the work of one agent the coding agents did while two or more ran, the hours saved against one agent at a time, and a chart of boxes at once and of what the tokens would cost at API prices over the period';

const mono = 'IBM Plex Mono';
const sans = 'IBM Plex Sans';

// Series colours per agent (packages/usage-view usage.css --s1..--s6, --faint).
const AGENT_COLOR: Record<AgentId, string> = {
  claude: '#eb6834',
  codex: '#2a78d6',
  pi: '#1baf7a',
  opencode: '#eda100',
  antigravity: '#6250d6',
  openclaw: '#e87ba4',
  other: '#a4a9b0',
};
const INK_2 = '#3d434c';
/** The API-cost line: a hue no agent uses. */
const SPEND = '#7c5cff';
const BAR_EMPTY = '#ebebe6';

// Round provider marks in brand colour, as drawn by usage-view's ProviderLogo. Copied
// rather than imported: that module is client code, and satori needs plain SVG.
export const PROVIDER: Record<ProviderId, { label: string; bg: string; mark: ReactElement }> = {
  docker: {
    label: 'Docker',
    bg: '#1d63ed',
    mark: (
      <g fill="#fff">
        <rect x="5" y="10" width="3" height="3" rx=".5" />
        <rect x="8.6" y="10" width="3" height="3" rx=".5" />
        <rect x="12.2" y="10" width="3" height="3" rx=".5" />
        <rect x="8.6" y="6.4" width="3" height="3" rx=".5" />
        <rect x="12.2" y="6.4" width="3" height="3" rx=".5" />
        <path d="M4 14h13.5c.8-1.6 2.2-2.2 3-2-.2 1-.9 1.6-1.6 1.9C17.8 17 15 19 10.5 19 6.5 19 4.6 17 4 14z" />
      </g>
    ),
  },
  hetzner: {
    label: 'Hetzner',
    bg: '#d50c2d',
    mark: <path fill="#fff" d="M7 6h3v4.6h4V6h3v12h-3v-4.6h-4V18H7z" />,
  },
  daytona: {
    label: 'Daytona',
    bg: '#16181c',
    mark: <path fill="none" stroke="#fff" strokeWidth="2.4" d="M8 6.5h3.5a5.5 5.5 0 010 11H8z" />,
  },
  vercel: { label: 'Vercel', bg: '#000000', mark: <path fill="#fff" d="M12 6.5l6.5 11h-13z" /> },
  // usage-view draws "e2b" as SVG text, which satori does not render: three bars instead.
  e2b: {
    label: 'E2B',
    bg: '#ff8800',
    mark: (
      <g fill="#fff">
        <rect x="6.5" y="7" width="11" height="2.2" rx="1.1" />
        <rect x="6.5" y="10.9" width="11" height="2.2" rx="1.1" />
        <rect x="6.5" y="14.8" width="11" height="2.2" rx="1.1" />
      </g>
    ),
  },
  'remote-docker': {
    label: 'Remote Docker',
    bg: '#3d434c',
    mark: (
      <g>
        <g fill="none" stroke="#fff" strokeWidth="1.8">
          <rect x="5.5" y="6" width="13" height="5" rx="1.2" />
          <rect x="5.5" y="13" width="13" height="5" rx="1.2" />
        </g>
        <circle cx="8.5" cy="8.5" r="1" fill="#fff" />
        <circle cx="8.5" cy="15.5" r="1" fill="#fff" />
      </g>
    ),
  },
  digitalocean: {
    label: 'DigitalOcean',
    bg: '#0069ff',
    mark: (
      <path
        fill="#fff"
        d="M12 18.5v-2.7a3.8 3.8 0 10-3.8-3.8H5.5A6.5 6.5 0 1112 18.5zM9.3 16.3H12V19H9.3zM7.2 18.4h2.1v2.1H7.2zM7.2 14.2H9.3v2.1H7.2z"
      />
    ),
  },
  host: {
    label: 'this PC',
    bg: '#5b616b',
    mark: (
      <g fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round">
        <rect x="5" y="6.5" width="14" height="9" rx="1.5" />
        <path d="M9 18.5h6" />
      </g>
    ),
  },
  other: {
    label: 'other',
    bg: '#a4a9b0',
    mark: (
      <g fill="#fff">
        <circle cx="8" cy="12" r="1.4" />
        <circle cx="12" cy="12" r="1.4" />
        <circle cx="16" cy="12" r="1.4" />
      </g>
    ),
  },
};

function ProviderAvatar({ id, size, overlap }: { id: ProviderId; size: number; overlap: boolean }) {
  const p = PROVIDER[id];
  return (
    <div
      style={{
        display: 'flex',
        width: size + 6,
        height: size + 6,
        borderRadius: size,
        backgroundColor: OG.paper,
        alignItems: 'center',
        justifyContent: 'center',
        marginLeft: overlap ? -14 : 0,
      }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="12" fill={p.bg} />
        {p.mark}
      </svg>
    </div>
  );
}

/** Font size that keeps `text` on one line within `width` (Plex at ~0.55em per glyph). */
const fit = (text: string, max: number, width: number): number =>
  Math.min(max, Math.floor(width / (text.length * 0.55)));

/** 9,999,999 stays readable up to 6 digits, then 1.2M. */
const compact = (v: number): string =>
  v < 1_000_000 ? num(v) : `${(Math.floor(v / 100_000) / 10).toFixed(1)}M`;

const W = 1072;
const CHART_H = 250;
/** A narrow chart (a short window) is shorter too, so its stacked title and legend fit. */
const NARROW_CHART_H = 200;

/** A big number over a small label that says what it counts. */
function Headline({
  value,
  unit,
  label,
  color,
  width,
  size,
}: {
  value: string;
  unit?: string;
  label: string;
  color: string;
  width: number;
  size: number;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width }}>
      <div style={{ display: 'flex', alignItems: 'baseline', lineHeight: 1 }}>
        <div
          style={{
            display: 'flex',
            fontSize: fit(value, size, width - 60),
            fontWeight: 600,
            color,
            letterSpacing: '-0.04em',
          }}
        >
          {value}
        </div>
        {unit && (
          <div
            style={{
              display: 'flex',
              fontSize: Math.round(size * 0.42),
              fontWeight: 500,
              color: OG.muted,
              marginLeft: 6,
            }}
          >
            {unit}
          </div>
        )}
      </div>
      <div style={{ display: 'flex', fontSize: 22, color: INK_2, marginTop: 10, lineHeight: 1.25 }}>
        {label}
      </div>
    </div>
  );
}

/** The chart's y for a count: the baseline is `h`, the top a few pixels down. */
const yOf = (v: number, top: number, h: number): number => h - (v / top) * (h - 6);

/** A sliver for a day with no activity, so the timeline still reads as days. */
const EMPTY_H = 3;

/**
 * Agents at once per bar, stacked by agent (each agent's hours over the bar's busy
 * hours), with a tick at the most at once. A plain function, not a component: satori
 * serializes <svg> children as they are and does not render components inside it.
 */
function atOnceChart(s: DailySeries, CHART_H: number, maxPlotW?: number): ReactElement {
  const { plotW, step, chartW } = chartLayout(s.bars.length, maxPlotW);
  const bar = barWidth(step);
  // The gap between stacked segments.
  const gap = step > 8 ? 2 : step > 3 ? 1 : 0;
  const { top, grid } = axisTop(s.maxPeak);
  const y = (v: number): number => yOf(v, top, CHART_H);
  const lines: number[] = [];
  for (let v = 0; v <= top; v += grid) lines.push(v);
  return (
    <svg width={chartW} height={CHART_H} viewBox={`0 0 ${chartW} ${CHART_H}`}>
      {lines.map((v) => (
        <rect
          key={`g${v}`}
          x={AXIS_W}
          y={y(v) - 0.5}
          width={plotW}
          height={1}
          fill={v ? '#ededea' : '#d9d9d3'}
        />
      ))}
      {s.bars.map((b, i) => {
        const x = AXIS_W + i * step + (step - bar) / 2;
        if (b.peak === 0 || b.wall <= 0)
          return (
            <rect
              key={i}
              x={x}
              y={CHART_H - EMPTY_H}
              width={bar}
              height={EMPTY_H}
              fill={BAR_EMPTY}
            />
          );
        let acc = 0;
        const parts = b.hours.map((h, k) => ({ v: h / b.wall, k })).filter((p) => p.v > 0);
        return (
          <g key={i}>
            {parts.map((p, j) => {
              const y1 = y(acc + p.v);
              const y0 = y(acc);
              acc += p.v;
              const h = Math.max(0, y0 - y1 - (j ? gap : 0));
              if (h <= 0.4) return null;
              return (
                <rect
                  key={p.k}
                  x={x}
                  y={y1}
                  width={bar}
                  height={h}
                  rx={j === parts.length - 1 ? Math.min(3, bar / 3) : 0}
                  fill={AGENT_COLOR[s.agents[p.k]!]}
                />
              );
            })}
            <rect x={x - 1} y={y(b.peak) - 1.5} width={bar + 2} height={3} rx={1.5} fill={INK_2} />
          </g>
        );
      })}
      {spendLine(s, step, CHART_H)}
    </svg>
  );
}

/**
 * What each bar's tokens would cost at API prices, as a line over the bars on its own
 * scale (the dearest bar at about four fifths of the height, under the top ticks). Its values are printed in the header and legend,
 * not on an axis. Nothing without cost.
 */
function spendLine(s: DailySeries, step: number, h: number): ReactElement | null {
  if (s.maxSpend <= 0) return null;
  const pts = s.bars.map(
    (b, i) => [AXIS_W + i * step + step / 2, h - 2 - (b.spend / s.maxSpend) * h * 0.78] as const,
  );
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const dots = step >= 12 || pts.length === 1;
  return (
    <g>
      {pts.length > 1 && (
        <path
          d={d}
          fill="none"
          stroke={SPEND}
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      )}
      {dots &&
        pts.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={3.5} fill={SPEND} stroke={OG.paper} strokeWidth={1.5} />
        ))}
    </g>
  );
}

/** Where the day chart's plot starts below its top: room for the peak label. */
const DAY_TOP = 34;

/**
 * Today's boxes at once over the hours of the day, as the page draws it: a step line
 * with the peak shaded and labelled, its axis and hours as divs over the SVG.
 */
function DayChart({ p, width, height }: { p: DayProfile; width: number; height: number }) {
  const { top, grid } = axisTop(p.peak);
  const plotW = width - AXIS_W - 6;
  const x = (h: number): number => AXIS_W + ((h - p.from) / (p.to - p.from)) * plotW;
  const y = (n: number): number => height - (n / top) * (height - DAY_TOP);
  let d = `M${x(p.from)},${y(0)}`;
  let t = p.from;
  for (const s of p.steps) {
    if (s.start > t) d += `L${x(t)},${y(0)}L${x(s.start)},${y(0)}`;
    d += `L${x(s.start)},${y(s.n)}L${x(s.end)},${y(s.n)}`;
    t = s.end;
  }
  d += `L${x(t)},${y(0)}L${x(p.to)},${y(0)}`;
  const lines: number[] = [];
  for (let v = 0; v <= top; v += grid) lines.push(v);
  const span = p.to - p.from;
  const every = span > 16 ? 4 : span > 8 ? 2 : 1;
  const ticks: number[] = [];
  for (let h = Math.ceil(p.from / every) * every; h <= p.to; h += every) ticks.push(h);
  const peakX = (x(p.peakStart) + x(p.peakEnd)) / 2;
  const label = `${num(p.peak)} at once · ${hm(p.peakStart)}`;
  const labelW = label.length * 11.5;
  const muted = { fontFamily: mono, fontSize: 15, color: OG.muted } as const;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width }}>
      <div style={{ display: 'flex', position: 'relative', width, height }}>
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
          {lines.map((v) => (
            <rect
              key={v}
              x={AXIS_W}
              y={y(v) - 0.5}
              width={plotW}
              height={1}
              fill={v ? '#ededea' : '#d9d9d3'}
            />
          ))}
          <rect
            x={x(p.peakStart)}
            y={y(p.peak) - 6}
            width={Math.max(3, x(p.peakEnd) - x(p.peakStart))}
            height={y(0) - y(p.peak) + 6}
            fill={OG.accentSoft}
          />
          <path d={`${d}Z`} fill={OG.accent} fillOpacity={0.12} />
          <path d={d} fill="none" stroke={OG.accent} strokeWidth={3} strokeLinejoin="round" />
        </svg>
        {[top, 0].map((v) => (
          <div
            key={v}
            style={{
              ...muted,
              display: 'flex',
              position: 'absolute',
              left: 0,
              top: y(v) - 10,
              height: 20,
              alignItems: 'center',
            }}
          >
            {num(v)}
          </div>
        ))}
        <div
          style={{
            display: 'flex',
            position: 'absolute',
            top: y(p.peak) - 32,
            left: Math.min(Math.max(AXIS_W, peakX - labelW / 2), width - labelW),
            width: labelW,
            justifyContent: 'center',
            whiteSpace: 'nowrap',
            fontFamily: mono,
            fontWeight: 600,
            fontSize: 18,
            color: OG.accent,
          }}
        >
          {label}
        </div>
      </div>
      <div style={{ display: 'flex', position: 'relative', height: 22, marginTop: 6 }}>
        {ticks.map((h) => (
          <div
            key={h}
            style={{
              ...muted,
              display: 'flex',
              position: 'absolute',
              top: 0,
              left: Math.min(Math.max(0, x(h) - 24), width - 48),
              width: 48,
              justifyContent: 'center',
            }}
          >
            {`${String(h % 24).padStart(2, '0')}:00`}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The top and 0 of the axis, each centred on its gridline (satori draws no SVG text,
 * so these are positioned divs over the chart).
 */
function Axis({ peak, height }: { peak: number; height: number }) {
  const { top } = axisTop(peak);
  const label = (v: number) => (
    <div
      key={v}
      style={{
        display: 'flex',
        position: 'absolute',
        left: 0,
        top: yOf(v, top, height) - 10,
        height: 20,
        alignItems: 'center',
        fontFamily: mono,
        fontSize: 15,
        color: OG.muted,
      }}
    >
      {num(v)}
    </div>
  );
  return (
    <div style={{ display: 'flex', position: 'absolute', left: 0, top: 0, height }}>
      {label(top)}
      {label(0)}
    </div>
  );
}

/** Compact: smaller type and no "most" entry, for a narrow chart. */
function Legend({
  agents,
  compact,
  spend,
}: {
  agents: AgentId[];
  compact: boolean;
  spend: boolean;
}) {
  const size = compact ? 15 : 17;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px', alignItems: 'center' }}>
      {agents.map((a) => (
        <div key={a} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div
            style={{
              display: 'flex',
              width: 13,
              height: 13,
              borderRadius: 3,
              backgroundColor: AGENT_COLOR[a],
            }}
          />
          <div style={{ display: 'flex', fontFamily: mono, fontSize: size, color: OG.muted }}>
            {a}
          </div>
        </div>
      ))}
      {agents.length > 0 && !compact && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div
            style={{
              display: 'flex',
              width: 15,
              height: 3,
              borderRadius: 2,
              backgroundColor: INK_2,
            }}
          />
          <div style={{ display: 'flex', fontFamily: mono, fontSize: 17, color: OG.muted }}>
            most
          </div>
        </div>
      )}
      {spend && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <div
            style={{
              display: 'flex',
              width: 18,
              height: 3,
              borderRadius: 2,
              backgroundColor: SPEND,
            }}
          />
          <div style={{ display: 'flex', fontFamily: mono, fontSize: size, color: OG.muted }}>
            API cost
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * "42 boxes · up to 10 at once": every box the window used and the most at the same
 * time. Without a claim the second headline is already the most at once.
 */
function BoxesLine({ share, size, peak }: { share: UsageShare; size: number; peak: boolean }) {
  const h = share.hero;
  const strong = { color: OG.ink, fontWeight: 600 } as const;
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', fontSize: size, color: INK_2 }}>
      <span style={strong}>{num(h.boxes)}</span>
      <span>{`\u00a0${num(h.boxes) === '1' ? 'box' : 'boxes'} used`}</span>
      {peak ? <span>{'\u00a0·\u00a0up to\u00a0'}</span> : null}
      {peak ? <span style={strong}>{num(h.peakAtOnce)}</span> : null}
      {peak ? <span>{'\u00a0at once'}</span> : null}
    </div>
  );
}

/** The chart's header: what it counts on the left, the period's API cost or peak on the right. */
function ChartHead({
  title,
  right,
  narrow,
  size,
}: {
  title: string;
  right: string;
  narrow: boolean;
  size: number;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: narrow ? 'column' : 'row',
        alignItems: narrow ? 'flex-start' : 'baseline',
        marginBottom: 12,
      }}
    >
      <div style={{ display: 'flex', fontSize: size, fontWeight: 600, color: OG.ink }}>{title}</div>
      <div
        style={{
          display: 'flex',
          marginLeft: narrow ? 0 : 'auto',
          marginTop: narrow ? 4 : 0,
          fontFamily: mono,
          fontSize: Math.round(size * 0.78),
          color: OG.muted,
        }}
      >
        {right}
      </div>
    </div>
  );
}

/** "$1,240 at API prices" when the share carries cost, else the busiest day. */
function chartRight(share: UsageShare, s: DailySeries): string {
  const total = share.cost?.total ?? 0;
  if (total > 0) return `${usdText(total)} at API prices`;
  return s.peakDay ? `${num(s.maxPeak)} on ${dayMonth(s.peakDay)}` : '';
}

type Big = { value: string; unit?: string; label: string; color: string };

/** The two numbers that matter; without a claim, the work and the most at once instead. */
function bigNumbers(share: UsageShare): [Big, Big] {
  const h = share.hero;
  const one = (n: number, a: string, b: string): string => (num(n) === '1' ? a : b);
  const saved = hoursSaved(h);
  return hasSaving(share)
    ? [
        { value: num(h.speedup), unit: 'x', label: 'productivity gain', color: OG.accent },
        { value: compact(saved), unit: 'h', label: 'hours saved', color: OG.ink },
      ]
    : [
        { value: compact(h.agentHours), unit: 'h', label: 'of agent work', color: OG.accent },
        {
          value: num(h.peakAtOnce),
          label: `${one(h.peakAtOnce, 'box', 'boxes')} at once, at most`,
          color: OG.ink,
        },
      ];
}

/** "12 PRs merged · 340 commits · " (the lines follow, in colour). */
function shippedText(share: UsageShare): string {
  const h = share.hero;
  const one = (n: number, a: string, b: string): string => (num(n) === '1' ? a : b);
  return (
    `${compact(h.prsMerged)} ${one(h.prsMerged, 'PR', 'PRs')} merged · ` +
    `${compact(h.commits)} ${one(h.commits, 'commit', 'commits')}\u00a0·\u00a0`
  );
}

function Lines({ share, size }: { share: UsageShare; size: number }) {
  const h = share.hero;
  return (
    <div style={{ display: 'flex', fontSize: size, color: INK_2 }}>
      <span>{shippedText(share)}</span>
      <span style={{ color: '#1baf7a', fontWeight: 600 }}>+{compact(h.additions)}</span>
      <span style={{ color: OG.faint }}>{'\u00a0/\u00a0'}</span>
      <span style={{ color: '#e34948', fontWeight: 600 }}>-{compact(h.deletions)}</span>
      <span>{'\u00a0lines'}</span>
    </div>
  );
}

/**
 * "Marco's coding sessions" with the name leading in ink and the rest muted, then the
 * period; "Coding agents" without a name.
 */
function ShareTitle({
  share,
  period,
  size,
  marginTop,
  stacked = false,
}: {
  share: UsageShare;
  period: string;
  size: number;
  marginTop: number;
  stacked?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: stacked ? 'column' : 'row',
        alignItems: stacked ? 'flex-start' : 'baseline',
        marginTop,
        fontSize: size,
        fontWeight: 600,
        letterSpacing: '-0.01em',
        lineHeight: 1.1,
      }}
    >
      <div style={{ display: 'flex', color: OG.ink }}>
        {share.name ? `${share.name}'s` : 'Coding sessions'}
        {share.name ? (
          <span style={{ color: OG.accent, marginLeft: Math.round(size * 0.28) }}>
            coding sessions
          </span>
        ) : null}
      </div>
      <div
        style={{
          display: 'flex',
          color: OG.muted,
          fontWeight: 400,
          fontSize: stacked ? Math.round(size * 0.5) : size,
          marginTop: stacked ? Math.round(size * 0.3) : 0,
        }}
      >
        {stacked ? period : `\u00a0· ${period}`}
      </div>
    </div>
  );
}

/** "Boxes at once, per day" over the bars, or the day's hours for a Today share. */
function Chart({
  share,
  s,
  day,
  width,
  height,
  narrow,
  maxPlotW,
  titleSize,
}: {
  share: UsageShare;
  s: DailySeries;
  day: DayProfile | null;
  width: number;
  height: number;
  narrow: boolean;
  maxPlotW?: number;
  titleSize: number;
}) {
  const spend = share.cost?.total ?? 0;
  if (day) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', width }}>
        <ChartHead
          title="Boxes at once, through the day"
          right={spend > 0 ? `${usdText(spend)} at API prices` : ''}
          narrow={false}
          size={titleSize}
        />
        <DayChart p={day} width={width} height={height} />
      </div>
    );
  }
  const per =
    s.bucketDays === 1 ? 'per day' : s.bucketDays === 7 ? 'per week' : `per ${s.bucketDays} days`;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', width }}>
      <ChartHead
        title={narrow ? 'Boxes at once' : `Boxes at once, ${per}`}
        right={chartRight(share, s)}
        narrow={narrow}
        size={titleSize}
      />
      <div style={{ display: 'flex', position: 'relative' }}>
        <Axis peak={s.maxPeak} height={height} />
        {atOnceChart(s, height, maxPlotW)}
      </div>
      {s.firstDay && s.lastDay ? (
        <div
          style={{
            display: 'flex',
            marginTop: 6,
            marginLeft: AXIS_W,
            justifyContent: s.firstDay === s.lastDay ? 'center' : 'flex-start',
            fontFamily: mono,
            fontSize: 15,
            color: OG.muted,
          }}
        >
          <div style={{ display: 'flex' }}>{dayMonth(s.firstDay)}</div>
          {s.firstDay !== s.lastDay ? (
            <div style={{ display: 'flex', marginLeft: 'auto' }}>{dayMonth(s.lastDay)}</div>
          ) : null}
        </div>
      ) : null}
      <div style={{ display: 'flex', marginTop: 12, marginLeft: narrow ? 0 : AXIS_W }}>
        <Legend agents={s.agents} compact={narrow} spend={s.maxSpend > 0} />
      </div>
    </div>
  );
}

function Footer({ share, size }: { share: UsageShare; size: number }) {
  const providers = [...share.providers].sort((a, b) => b.hours - a.hours).slice(0, 3);
  const names = providers.map((p) => PROVIDER[p.id].label);
  return (
    <div style={{ display: 'flex', alignItems: 'center', marginTop: 'auto' }}>
      {providers.map((p, i) => (
        <ProviderAvatar key={p.id} id={p.id} size={size + 9} overlap={i > 0} />
      ))}
      {names.length > 0 && (
        <div
          style={{
            display: 'flex',
            fontFamily: mono,
            fontSize: size - 5,
            color: OG.muted,
            marginLeft: 10,
          }}
        >
          on {names.join(', ')}
        </div>
      )}
      <div style={{ display: 'flex', marginLeft: 'auto' }}>
        <Lines share={share} size={size} />
      </div>
    </div>
  );
}

export function OgCard({ share }: { share: UsageShare }) {
  const s = dailySeries(share);
  const day = dayProfile(share);
  // Today's hours take the whole chart width; under about 4 days the bars make a narrow
  // chart, whose title shortens and stacks, and the numbers sit side by side.
  const layout = chartLayout(day ? MAX_BARS : s.bars.length);
  const narrow = layout.chartW < 400;
  const wide = layout.leftW >= 520;
  const title = shareTitle(share);
  const period = periodText(share);
  const big = bigNumbers(share);
  const claims = hasSaving(share);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        padding: '34px 64px 26px',
        backgroundColor: OG.paper,
        fontFamily: sans,
        borderBottom: `12px solid ${OG.accent}`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        {boxMark(OG.ink, 28)}
        <div
          style={{
            display: 'flex',
            fontFamily: mono,
            fontWeight: 600,
            fontSize: 22,
            color: OG.ink,
            marginLeft: 10,
          }}
        >
          agent-box.sh
        </div>
        <div style={{ display: 'flex', marginLeft: 'auto', fontSize: 19, color: OG.muted }}>
          {TAGLINE}
        </div>
      </div>

      <ShareTitle share={share} period={period} size={fit(title, 40, W)} marginTop={22} />

      <div style={{ display: 'flex', marginTop: 22, gap: ROW_GAP }}>
        {wide ? (
          <div style={{ display: 'flex', flexDirection: 'column', width: layout.leftW, gap: 24 }}>
            <div style={{ display: 'flex', gap: 40, alignItems: 'flex-start' }}>
              <Headline {...big[0]} width={(layout.leftW - 40) / 2} size={112} />
              <Headline {...big[1]} width={(layout.leftW - 40) / 2} size={112} />
            </div>
            <BoxesLine share={share} size={24} peak={claims} />
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', width: layout.leftW, gap: 24 }}>
            <Headline {...big[0]} width={layout.leftW} size={112} />
            <Headline {...big[1]} width={layout.leftW} size={76} />
            <BoxesLine share={share} size={22} peak={claims} />
          </div>
        )}
        <Chart
          share={share}
          s={s}
          day={day}
          width={layout.chartW}
          height={narrow ? NARROW_CHART_H : CHART_H}
          narrow={narrow}
          titleSize={22}
        />
      </div>

      <Footer share={share} size={21} />
    </div>
  );
}

export const SQUARE_SIZE = { width: 1080, height: 1080 } as const;
const SQ_W = 1080 - 2 * 64;

/** The same story stacked for a square post: name, the two numbers, the chart, what shipped. */
export function SquareCard({ share }: { share: UsageShare }) {
  const s = dailySeries(share);
  const day = dayProfile(share);
  const big = bigNumbers(share);
  const period = periodText(share);
  const title = sessionsTitle(share);
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        padding: '52px 64px 40px',
        backgroundColor: OG.paper,
        backgroundImage: `linear-gradient(180deg, ${OG.accentSoft} 0%, ${OG.paper} 46%)`,
        fontFamily: sans,
        borderBottom: `14px solid ${OG.accent}`,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center' }}>
        {boxMark(OG.ink, 32)}
        <div
          style={{
            display: 'flex',
            fontFamily: mono,
            fontWeight: 600,
            fontSize: 24,
            color: OG.ink,
            marginLeft: 12,
          }}
        >
          agent-box.sh
        </div>
      </div>

      <ShareTitle
        share={share}
        period={period}
        size={fit(title, 60, SQ_W)}
        marginTop={36}
        stacked
      />

      <div style={{ display: 'flex', gap: 48, marginTop: 38 }}>
        <Headline {...big[0]} width={(SQ_W - 48) / 2} size={150} />
        <Headline {...big[1]} width={(SQ_W - 48) / 2} size={150} />
      </div>
      <div style={{ display: 'flex', marginTop: 22 }}>
        <BoxesLine share={share} size={26} peak={hasSaving(share)} />
      </div>

      <div style={{ display: 'flex', marginTop: 40 }}>
        <Chart
          share={share}
          s={s}
          day={day}
          width={SQ_W}
          height={day ? 270 : 250}
          narrow={false}
          maxPlotW={SQ_W - AXIS_W}
          titleSize={24}
        />
      </div>

      <Footer share={share} size={22} />
      <div style={{ display: 'flex', marginTop: 14, fontSize: 18, color: OG.muted }}>{TAGLINE}</div>
    </div>
  );
}
