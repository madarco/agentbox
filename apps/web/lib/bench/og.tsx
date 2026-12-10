import { ImageResponse } from 'next/og';
import type { ReactElement } from 'react';
import {
  pluginOf,
  benchProvider,
  benchProviderName,
  performanceRanking,
  type ChartMetric,
  type RankBar,
  type Rankings,
} from '@agentbox/usage-view';
import { OG, boxMark, loadOgFonts } from '@/lib/og';
import { PROVIDER } from '@/lib/share/og';
import { ms, noPrice, place, score, usdHour } from './format';
import { loadBench } from './load';
import { benchHref, providerHref } from './meta';
import { providerViews, type ProviderView } from './provider';
import type { BenchSource } from './view';

/** What the image's numbers come from, under the title (nothing for all data). */
const FROM: Record<BenchSource, string | null> = {
  all: null,
  users: 'User data only',
  lab: 'Lab runs only',
};

function SourceTag({ source }: { source: BenchSource }) {
  const t = FROM[source];
  if (!t) return null;
  return (
    <div
      style={{
        display: 'flex',
        marginLeft: 22,
        padding: '6px 16px',
        borderRadius: 30,
        backgroundColor: OG.accentSoft,
        color: OG.accent,
        fontFamily: mono,
        fontSize: 24,
      }}
    >
      {t}
    </div>
  );
}

export const BENCH_OG_SIZE = { width: 1200, height: 630 } as const;
export const BENCH_OG_ALT =
  'AgentBox sandbox benchmark: every provider ranked by CPU and disk speed, with the fastest boot and the cheapest';
export { PROVIDER_OG_ALT } from './meta';

const sans = 'IBM Plex Sans';
const mono = 'IBM Plex Mono';

/** Plugins have no brand mark here: a neutral disc with the name's first letter. */
function PluginMark({ id, size }: { id: string; size: number }) {
  return (
    <div
      style={{
        display: 'flex',
        width: size,
        height: size,
        borderRadius: size,
        backgroundColor: OG.ink,
        color: OG.paper,
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: mono,
        fontWeight: 600,
        fontSize: Math.round(size * 0.5),
      }}
    >
      {benchProviderName(id).charAt(0).toUpperCase()}
    </div>
  );
}

function Mark({ id, size }: { id: string; size: number }) {
  const p = PROVIDER[id as keyof typeof PROVIDER];
  if (!p) return pluginOf(id) ? <PluginMark id={id} size={size} /> : null;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="12" fill={p.bg} />
      {p.mark}
    </svg>
  );
}

function Frame({
  children,
  path,
  compact,
}: {
  children: ReactElement | ReactElement[];
  path: string;
  /** Tighter padding and footer, for the card with a chart. */
  compact?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        padding: compact ? '44px 64px 36px' : '64px 72px',
        backgroundColor: OG.paper,
        fontFamily: sans,
        borderBottom: `20px solid ${OG.accent}`,
      }}
    >
      {children}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 16,
          marginTop: 'auto',
          paddingTop: compact ? 20 : 28,
          borderTop: `2px solid ${OG.line}`,
        }}
      >
        {boxMark(OG.ink, compact ? 36 : 44)}
        <div
          style={{ fontFamily: mono, fontWeight: 600, fontSize: compact ? 28 : 32, color: OG.ink }}
        >
          agentbox
        </div>
        <div style={{ marginLeft: 'auto', fontFamily: mono, fontSize: 24, color: OG.accent }}>
          {path}
        </div>
      </div>
    </div>
  );
}

function Tile({
  label,
  value,
  note,
  mark,
  small,
}: {
  label: string;
  value: string;
  note: string;
  mark?: string;
  /** Four across: a smaller value so it stays on one line. */
  small?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        padding: '22px 24px',
        backgroundColor: OG.panel,
        border: `2px solid ${OG.line}`,
        borderRadius: 14,
      }}
    >
      <div style={{ fontFamily: mono, fontSize: 20, color: OG.muted, textTransform: 'uppercase' }}>
        {label}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 10 }}>
        {mark ? <Mark id={mark} size={small ? 30 : 40} /> : null}
        <div
          style={{
            fontFamily: mono,
            fontWeight: 600,
            fontSize: small ? 30 : 46,
            color: OG.ink,
            whiteSpace: 'nowrap',
          }}
        >
          {value}
        </div>
      </div>
      <div style={{ fontSize: 20, color: OG.muted, marginTop: 8 }}>{note}</div>
    </div>
  );
}

async function render(el: ReactElement): Promise<ImageResponse> {
  const fonts = await loadOgFonts();
  return new ImageResponse(el, { ...BENCH_OG_SIZE, fonts: fonts.length ? fonts : undefined });
}

/** The disk half of a performance bar: the site chart's blue (`--color-bench-io`). */
const DISK = '#2a78d6';

/** Rows the card has room for; a longer ranking shows its best. */
const CHART_ROWS = 8;

function Swatch({ color, label }: { color: string; label: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <div style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: color }} />
      {label}
    </div>
  );
}

/** The performance ranking as horizontal bars: CPU points then disk points, best on top. */
function PerfChart({ bars }: { bars: RankBar[] }) {
  const rows = bars.slice(0, CHART_ROWS);
  const max = Math.max(...rows.map((b) => b.value));
  const rowH = Math.min(50, Math.floor(250 / rows.length));
  const barW = 400;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          fontFamily: mono,
          fontSize: 18,
          color: OG.muted,
          marginBottom: 10,
        }}
      >
        <div style={{ textTransform: 'uppercase' }}>Performance, points</div>
        <div style={{ display: 'flex', gap: 18, marginLeft: 'auto' }}>
          <Swatch color={OG.accent} label="CPU" />
          <Swatch color={DISK} label="Disk" />
        </div>
      </div>
      {rows.map((b, i) => (
        <div key={b.provider} style={{ display: 'flex', alignItems: 'center', height: rowH }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, width: 196 }}>
            <Mark id={b.provider} size={Math.min(26, rowH - 8)} />
            <div
              style={{
                fontSize: Math.min(22, rowH - 12),
                color: OG.ink,
                fontWeight: i === 0 ? 600 : 400,
                whiteSpace: 'nowrap',
              }}
            >
              {benchProviderName(b.provider)}
            </div>
          </div>
          <div
            style={{
              display: 'flex',
              height: Math.max(10, rowH - 16),
              width: Math.max(4, (b.value / max) * barW),
              borderRadius: 4,
              overflow: 'hidden',
            }}
          >
            <div style={{ flex: b.parts?.cpuPoints ?? b.value, backgroundColor: OG.accent }} />
            <div style={{ width: 2, backgroundColor: OG.paper }} />
            <div style={{ flex: b.parts?.ioPoints ?? 0, backgroundColor: DISK }} />
          </div>
          <div
            style={{
              marginLeft: 12,
              fontFamily: mono,
              fontSize: Math.min(20, rowH - 12),
              fontWeight: i === 0 ? 600 : 400,
              color: i === 0 ? OG.ink : OG.muted,
            }}
          >
            {score(b.value)}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The card's tiles when there is no performance ranking to draw. */
const LEADER: Partial<Record<ChartMetric, { label: string; fmt: (v: number) => string }>> = {
  perf: { label: 'Fastest box', fmt: (v) => `${score(v)} pts` },
  boot: { label: 'Fastest boot', fmt: ms },
  cost: { label: 'Cheapest', fmt: usdHour },
};

/**
 * /bench: the performance ranking of every provider with boot time and cost
 * beside it; the leader of each metric without one, or the provider list while
 * there is no data at all.
 */
export function renderBenchOg(
  rankings: Rankings | null,
  views: readonly ProviderView[],
  source: BenchSource = 'all',
): Promise<ImageResponse> {
  const perf = rankings ? performanceRanking(rankings.cpu, rankings.io) : null;
  const leaders = (Object.keys(LEADER) as ChartMetric[]).flatMap((m) => {
    const bar = (m === 'perf' ? perf : rankings?.[m])?.bars[0];
    return bar ? [{ m, bar, leader: LEADER[m]! }] : [];
  });
  const side = leaders.filter((l) => l.m !== 'perf');
  const title = (size: number) => (
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <div style={{ fontSize: size, fontWeight: 600, color: OG.ink, letterSpacing: '-0.02em' }}>
        Sandbox benchmark
      </div>
      <SourceTag source={source} />
    </div>
  );
  if (perf?.bars.length) {
    return render(
      <Frame path={`agent-box.sh${benchHref(source)}`} compact>
        {title(50)}
        <div style={{ fontSize: 24, color: OG.muted, marginTop: 6 }}>
          Every provider ranked on CPU and disk speed,{' '}
          {source === 'lab' ? 'from our scheduled lab runs.' : 'from real use.'}
        </div>
        <div style={{ display: 'flex', gap: 36, marginTop: 30 }}>
          <PerfChart bars={perf.bars} />
          {side.length ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: 300 }}>
              {side.map(({ m, bar, leader }) => (
                <Tile
                  key={m}
                  label={leader.label}
                  value={leader.fmt(bar.value)}
                  note={benchProviderName(bar.provider)}
                  mark={bar.provider}
                  small
                />
              ))}
            </div>
          ) : (
            <></>
          )}
        </div>
      </Frame>,
    );
  }
  return render(
    <Frame path={`agent-box.sh${benchHref(source)}`}>
      {title(72)}
      <div style={{ fontSize: 30, color: OG.muted, marginTop: 14 }}>
        CPU and disk speed, boot time and cost of dev sandboxes, from real use.
      </div>
      {leaders.length ? (
        <div style={{ display: 'flex', gap: 18, marginTop: 44 }}>
          {leaders.map(({ m, bar, leader }) => (
            <Tile
              key={m}
              label={leader.label}
              value={leader.fmt(bar.value)}
              note={benchProviderName(bar.provider)}
              mark={bar.provider}
              small
            />
          ))}
        </div>
      ) : (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 48 }}>
          {views.map((v) => (
            <div
              key={v.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '10px 18px 10px 12px',
                backgroundColor: OG.panel,
                border: `2px solid ${OG.line}`,
                borderRadius: 40,
                fontSize: 26,
                color: OG.ink,
              }}
            >
              <Mark id={v.id} size={34} />
              {benchProviderName(v.id)}
            </div>
          ))}
        </div>
      )}
    </Frame>,
  );
}

/** /bench/<provider>: boot p50, work score and list price. */
export function renderProviderOg(v: ProviderView): Promise<ImageResponse> {
  const p = benchProvider(v.id);
  const at = (h: { size: string | null; location: string | null } | null) =>
    h ? place(v.id, h.size, h.location) : 'no data yet';
  return render(
    <Frame path={`agent-box.sh${providerHref(v.id, v.source)}`}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 22 }}>
        <Mark id={v.id} size={76} />
        <div style={{ fontSize: 76, fontWeight: 600, color: OG.ink, letterSpacing: '-0.02em' }}>
          {p.name}
        </div>
        <SourceTag source={v.source} />
      </div>
      <div style={{ fontSize: 30, color: OG.muted, marginTop: 16 }}>{p.tagline}</div>
      {p.plugin ? (
        <div style={{ fontFamily: mono, fontSize: 22, color: OG.faint, marginTop: 8 }}>
          {`community plugin · ${p.plugin.package}`}
        </div>
      ) : (
        <div style={{ display: 'flex' }} />
      )}
      <div style={{ display: 'flex', gap: 18, marginTop: 44 }}>
        <Tile
          label="Boot p50"
          value={v.headline.boot ? ms(v.headline.boot.value) : '-'}
          note={at(v.headline.boot)}
        />
        <Tile
          label="CPU score"
          value={v.headline.cpu ? score(v.headline.cpu.value) : '-'}
          note={at(v.headline.cpu)}
        />
        <Tile
          label="List price"
          value={v.price ? usdHour(v.price.usdPerHour) : p.plugin ? 'None' : noPrice(v.id).value}
          note={
            v.price
              ? `${v.price.size}, busy`
              : p.plugin
                ? 'no public per-box rate'
                : noPrice(v.id).note
          }
        />
      </div>
    </Frame>,
  );
}

/** /bench, /bench/users or /bench/lab, from that page's cached view. */
export async function renderBenchOgFor(source: BenchSource): Promise<ImageResponse> {
  const bench = await loadBench(source);
  return renderBenchOg(bench?.rankings ?? null, providerViews(bench, source), source);
}
