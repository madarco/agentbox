import { ImageResponse } from 'next/og';
import type { ReactElement } from 'react';
import { hoursSaved } from '@agentbox/usage-view';
import type { AgentId, ProviderId, UsageShare } from '@agentbox/usage-view';
import { OG, boxMark, loadOgFonts } from '@/lib/og';
import { SPEEDUP_LABEL, TAGLINE, dayMonth, hasSaving, num, shareTitle } from './format';
import { axisTop, dailySeries, slotLayout } from './og-series';
import type { DailySeries } from './og-series';

export const OG_SIZE = { width: 1200, height: 630 } as const;
export const OG_ALT =
  'Usage shared from AgentBox: how many times the work of one agent the coding agents did while two or more ran, the hours saved against one agent at a time, and a chart of agents at once over the period';

const mono = 'IBM Plex Mono';
const sans = 'IBM Plex Sans';

// Series colours per agent (packages/usage-view usage.css --s1..--s5, --faint).
const AGENT_COLOR: Record<AgentId, string> = {
  claude: '#2a78d6',
  codex: '#eb6834',
  pi: '#1baf7a',
  opencode: '#eda100',
  openclaw: '#e87ba4',
  other: '#a4a9b0',
};
const INK_2 = '#3d434c';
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
const LEFT_W = 380;
const CHART_W = 652;
const CHART_H = 250;
const AXIS_W = 30;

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

/** The chart's y for a count: the baseline is CHART_H, the top a few pixels down. */
const yOf = (v: number, top: number): number => CHART_H - (v / top) * (CHART_H - 6);

/** A sliver for a day with no activity, so the timeline still reads as days. */
const EMPTY_H = 3;

/**
 * Agents at once per bar, stacked by agent (each agent's hours over the bar's busy
 * hours), with a tick at the most at once. A plain function, not a component: satori
 * serializes <svg> children as they are and does not render components inside it.
 */
function atOnceChart(s: DailySeries): ReactElement {
  const plotW = CHART_W - AXIS_W;
  const { step, left } = slotLayout(s.bars.length, plotW);
  const gap = step > 8 ? 2 : step > 3 ? 1 : 0;
  const bar = Math.max(1, step - Math.max(gap, Math.min(10, step * 0.22)));
  const { top, grid } = axisTop(s.maxPeak);
  const y = (v: number): number => yOf(v, top);
  const lines: number[] = [];
  for (let v = 0; v <= top; v += grid) lines.push(v);
  return (
    <svg width={CHART_W} height={CHART_H} viewBox={`0 0 ${CHART_W} ${CHART_H}`}>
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
        const x = AXIS_W + left + i * step + (step - bar) / 2;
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
    </svg>
  );
}

/**
 * The top and 0 of the axis, each centred on its gridline (satori draws no SVG text,
 * so these are positioned divs over the chart).
 */
function Axis({ peak }: { peak: number }) {
  const { top } = axisTop(peak);
  const label = (v: number) => (
    <div
      key={v}
      style={{
        display: 'flex',
        position: 'absolute',
        left: 0,
        top: yOf(v, top) - 10,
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
    <div style={{ display: 'flex', position: 'absolute', left: 0, top: 0, height: CHART_H }}>
      {label(top)}
      {label(0)}
    </div>
  );
}

function Legend({ agents }: { agents: AgentId[] }) {
  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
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
          <div style={{ display: 'flex', fontFamily: mono, fontSize: 17, color: OG.muted }}>
            {a}
          </div>
        </div>
      ))}
      {agents.length > 0 && (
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
    </div>
  );
}

function OgCard({ share }: { share: UsageShare }) {
  const h = share.hero;
  const s = dailySeries(share);
  const per =
    s.bucketDays === 1 ? 'per day' : s.bucketDays === 7 ? 'per week' : `per ${s.bucketDays} days`;
  const title = shareTitle(share);
  const providers = [...share.providers].sort((a, b) => b.hours - a.hours).slice(0, 3);
  const names = providers.map((p) => PROVIDER[p.id].label);
  const one = (n: number, a: string, b: string): string => (num(n) === '1' ? a : b);

  const saved = hoursSaved(h);
  // The two numbers that matter; without a claim, the work and the most at once instead.
  const big = hasSaving(share)
    ? [
        { value: num(h.speedup), unit: 'x', label: SPEEDUP_LABEL, color: OG.accent },
        {
          value: compact(saved),
          unit: 'h',
          label: 'saved vs. one agent at a time',
          color: OG.ink,
        },
      ]
    : [
        {
          value: compact(h.agentHours),
          unit: 'h',
          label: 'of agent work',
          color: OG.accent,
        },
        {
          value: num(h.peakAtOnce),
          label: `${one(h.peakAtOnce, 'agent', 'agents')} at once, at most`,
          color: OG.ink,
        },
      ];
  const shipped =
    `${compact(h.prsMerged)} ${one(h.prsMerged, 'PR', 'PRs')} merged · ` +
    `${compact(h.commits)} ${one(h.commits, 'commit', 'commits')}\u00a0·\u00a0`;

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

      <div
        style={{
          display: 'flex',
          marginTop: 22,
          fontSize: fit(title, 38, W),
          fontWeight: 600,
          color: OG.ink,
          letterSpacing: '-0.01em',
        }}
      >
        {title}
      </div>

      <div style={{ display: 'flex', marginTop: 22, gap: 40 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: LEFT_W, gap: 26 }}>
          <Headline {...big[0]!} width={LEFT_W} size={112} />
          <Headline {...big[1]!} width={LEFT_W} size={76} />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', width: CHART_W }}>
          <div style={{ display: 'flex', alignItems: 'baseline', marginBottom: 12 }}>
            <div style={{ display: 'flex', fontSize: 22, fontWeight: 600, color: OG.ink }}>
              {`Agents at once, ${per}`}
            </div>
            <div
              style={{
                display: 'flex',
                marginLeft: 'auto',
                fontFamily: mono,
                fontSize: 17,
                color: OG.muted,
              }}
            >
              {s.peakDay ? `${num(s.maxPeak)} on ${dayMonth(s.peakDay)}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', position: 'relative' }}>
            <Axis peak={s.maxPeak} />
            {atOnceChart(s)}
          </div>
          {s.firstDay && s.lastDay && s.firstDay !== s.lastDay ? (
            <div
              style={{
                display: 'flex',
                marginTop: 6,
                marginLeft: AXIS_W + slotLayout(s.bars.length, CHART_W - AXIS_W).left,
                marginRight: slotLayout(s.bars.length, CHART_W - AXIS_W).left,
                fontFamily: mono,
                fontSize: 15,
                color: OG.muted,
              }}
            >
              <div style={{ display: 'flex' }}>{dayMonth(s.firstDay)}</div>
              <div style={{ display: 'flex', marginLeft: 'auto' }}>{dayMonth(s.lastDay)}</div>
            </div>
          ) : null}
          <div style={{ display: 'flex', marginTop: 12, marginLeft: AXIS_W }}>
            <Legend agents={s.agents} />
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', marginTop: 'auto' }}>
        {providers.map((p, i) => (
          <ProviderAvatar key={p.id} id={p.id} size={30} overlap={i > 0} />
        ))}
        {names.length > 0 && (
          <div
            style={{
              display: 'flex',
              fontFamily: mono,
              fontSize: 16,
              color: OG.muted,
              marginLeft: 10,
            }}
          >
            on {names.join(', ')}
          </div>
        )}
        <div style={{ display: 'flex', marginLeft: 'auto', fontSize: 21, color: INK_2 }}>
          <span>{shipped}</span>
          <span style={{ color: '#1baf7a', fontWeight: 600 }}>+{compact(h.additions)}</span>
          <span style={{ color: OG.faint }}>{'\u00a0/\u00a0'}</span>
          <span style={{ color: '#e34948', fontWeight: 600 }}>-{compact(h.deletions)}</span>
          <span>{'\u00a0lines'}</span>
        </div>
      </div>
    </div>
  );
}

/**
 * The link-preview card of one share. A share can be deleted, and nothing purges a
 * browser, a proxy or the CDN on delete (`revalidatePath` covers Next's own cache
 * only, and the meta URL carries a `?hash`), so the card is cached briefly and only
 * by the client: a deleted share's card is gone within minutes.
 */
export async function renderShareOg(share: UsageShare): Promise<ImageResponse> {
  const fonts = await loadOgFonts();
  // Missing fonts render a fallback face: cache that even more briefly.
  const cache = fonts.length === 4 ? 'public, max-age=300' : 'public, max-age=60';
  return new ImageResponse(<OgCard share={share} />, {
    ...OG_SIZE,
    fonts: fonts.length ? fonts : undefined,
    headers: { 'Cache-Control': cache },
  });
}
