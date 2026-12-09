import { useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import {
  addDays,
  claimsHoursSaved,
  dayStart,
  hoursSaved,
  maxOf,
  zoneOffset,
} from '../aggregate.js';
import { decodeDaily, decodeWall } from '../columns.js';
import { upgradeShare } from '../share.js';
import { MODEL_PRICES } from '../api-prices.js';
import { AGENT_IDS, PROVIDER_IDS } from '../schema.js';
import type {
  AgentId,
  BoxRow,
  DailyStats,
  FeedItem,
  ProjectRow,
  ProviderId,
  RangeId,
  SplitValues,
  CostStats,
  SubscriptionRow,
  UsageShare,
  UsageStats,
} from '../schema.js';
import {
  ConcChart,
  DailyChart,
  DiffChart,
  Gantt,
  HeroChart,
  Punchcard,
  Spark,
  Wall,
  ganttSummary,
} from './charts.js';
import type { GanttLane, HeroRow, StackRow, StackSeries, WallCell } from './charts.js';
import {
  AGENT_COLOR,
  AGENT_LABEL,
  DOW,
  DOW_LONG,
  PROVIDER_COLOR,
  PROVIDER_LABEL,
  SERIES_COLORS,
  dayMonth,
  daysInclusive,
  dm,
  duration,
  fmt,
  usd,
  fmtLines,
  hoursLabel,
  hrs,
  nf,
  previousLabel,
  rangeLabel,
  rangeNoun,
  shortDay,
} from './format.js';
import { CountUp, Seg, TipProvider, TipRow } from './hooks.js';
import { AgentIcon, Icons, ProviderLogo } from './marks.js';

export interface UsageViewProps {
  /** A hub's full stats, or a public share (which hides every name). */
  data: UsageStats | UsageShare;
  /** The window control; omitted, the page shows no range switch. */
  onRangeChange?: (id: RangeId) => void;
  /**
   * A day picked in "Running in parallel". Hub stats carry the lanes of the busiest days
   * only: the page fetches the picked day's (`?day=`) and keeps asking for it.
   */
  onGanttDayChange?: (date: string) => void;
  /** A box's page, for the Gantt's hover cards and lanes (the hub); none on a share. */
  boxHref?: (boxId: string) => string;
  /** Extra header controls: the subscription filter, Export CSV, Share. */
  actions?: ReactNode;
  /** Replaces the footer line. */
  footer?: ReactNode;
  /** False when the page draws its own title above (the hub): the head keeps only the controls. */
  title?: boolean;
  className?: string;
}

/** The fields both variants render; the private ones are absent on a share. */
interface View {
  share: boolean;
  /** A share's display name, if it has one. */
  name: string | null;
  range: UsageStats['range'];
  hero: UsageStats['hero'];
  /** A share has no `hoursSaved` KPI: its value comes from the hero, with no delta. */
  kpis: UsageShare['kpis'] & Partial<Pick<UsageStats['kpis'], 'hoursSaved'>>;
  daily: (Omit<DailyStats, 'byProject'> & { byProject?: Record<string, SplitValues> })[];
  wall: UsageStats['wall'];
  streaks: UsageStats['streaks'];
  punchcard: number[][];
  gantt: { date: string; lanes: GanttLane[] }[];
  /** Every day the picker offers; a day may be listed before its lanes have arrived. */
  ganttDays: { date: string; peak: number; agentHours: number }[];
  sessions: {
    agent: AgentId;
    provider: ProviderId;
    boxes: number;
    peak: number;
    prsMerged: number;
    minutes: number;
    title: string | null;
    project: string | null;
  }[];
  providers: { id: ProviderId; hours: number; boxes: number; note: string | null }[];
  feed: FeedItem[] | null;
  feedTotal: number;
  boxes: BoxRow[] | null;
  projects: ProjectRow[] | null;
  subscriptions: SubscriptionRow[] | null;
  /** What the tokens would cost at API prices; null on a share made before it was modelled. */
  cost: CostStats | null;
  generatedAt: string | null;
}

/**
 * A share's lane: no names, so its project and manager session read "Project 2" and
 * "Session 1" from the share's numbers (none on a share made before grouping).
 */
function shareLane(l: UsageShare['gantt'][number]['lanes'][number]): GanttLane {
  const [p, m] = l.group ?? [0, 0];
  return {
    agent: l.agent,
    provider: l.provider,
    intervals: l.intervals,
    label: null,
    pr: null,
    merged: l.merged,
    project: p ? { key: String(p), label: `Project ${p}` } : null,
    manager: m ? { key: String(m), label: `Session ${m}` } : null,
    boxId: null,
    tokens: null,
  };
}

function toView(raw: UsageStats | UsageShare): View {
  if (!('generatedAt' in raw)) {
    const data = upgradeShare(raw);
    return {
      share: true,
      name: data.name ?? null,
      range: data.range,
      hero: data.hero,
      kpis: data.kpis,
      daily: decodeDaily(data.daily),
      wall: decodeWall(data.wall),
      streaks: data.streaks,
      punchcard: data.punchcard,
      gantt: data.gantt.map((g) => ({ date: g.date, lanes: g.lanes.map(shareLane) })),
      ganttDays: data.gantt.map((g) => {
        const s = ganttSummary(g.lanes.map(shareLane));
        return { date: g.date, peak: s.peak, agentHours: s.hours };
      }),
      sessions: data.sessions.map((s) => ({ ...s, title: null, project: null })),
      providers: data.providers.map((p) => ({ ...p, note: null })),
      feed: null,
      feedTotal: data.hero.prsMerged,
      boxes: null,
      projects: null,
      subscriptions: null,
      cost: data.cost ? { ...data.cost, unpricedModels: [] } : null,
      generatedAt: null,
    };
  }
  const data = raw;
  return {
    share: false,
    name: null,
    range: data.range,
    hero: data.hero,
    kpis: data.kpis,
    daily: data.daily,
    wall: data.wall,
    streaks: data.streaks,
    punchcard: data.punchcard,
    gantt: data.gantt.map((g) => ({
      date: g.date,
      lanes: g.lanes.map(
        (l): GanttLane => ({
          agent: l.agent,
          provider: l.provider,
          intervals: l.intervals,
          label: l.box,
          pr: l.pr,
          merged: l.pr !== null,
          project: l.project ? { key: l.project, label: l.project } : null,
          manager: l.manager
            ? { key: l.manager.id, label: l.manager.title ?? 'Manager session' }
            : null,
          boxId: l.boxId,
          tokens: l.tokens,
        }),
      ),
    })),
    ganttDays: data.ganttDays,
    sessions: data.sessions,
    providers: data.providers,
    feed: data.feed,
    feedTotal: data.feedTotal,
    boxes: data.boxes,
    projects: data.projects,
    subscriptions: data.subscriptions,
    cost: data.cost,
    generatedAt: data.generatedAt,
  };
}

const RANGE_OPTIONS = [
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['month', 'This month'],
  ['90d', '90 days'],
  ['year', 'Year'],
] as const;

function Delta({
  value,
  suffix = '',
}: {
  value: number | null;
  suffix?: string;
}): ReactElement | null {
  if (value === null || value === 0) return null;
  const up = value > 0;
  return (
    <span className={`delta ${up ? 'up' : 'down'}`}>
      {up ? '+' : '−'}
      {Math.abs(value)}
      {suffix}
    </span>
  );
}

export function UsageView({
  data,
  onRangeChange,
  onGanttDayChange,
  boxHref,
  actions,
  footer,
  title = true,
  className,
}: UsageViewProps): ReactElement {
  const v = useMemo(() => toView(data), [data]);
  return (
    <div className={`usage${title ? '' : ' untitled'}${className ? ` ${className}` : ''}`}>
      <TipProvider>
        <Header v={v} onRangeChange={onRangeChange} actions={actions} title={title} />
        <Hero v={v} />
        <Kpis v={v} />
        <Parallel v={v} onDayChange={onGanttDayChange} boxHref={boxHref} />
        <Daily v={v} />
        {v.cost && <Cost v={v} cost={v.cost} />}
        <Activity v={v} />
        <Boxes v={v} />
        <Code v={v} />
        {!v.share && <Leaderboard v={v} />}
        <div className="foot-note">
          {Icons.info}
          {footer ??
            (v.share
              ? `Shared ${v.name ? `by ${v.name} ` : ''}from AgentBox. Numbers only: no project, box or pull request names leave the hub.`
              : `Updated ${v.generatedAt ? new Date(v.generatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : 'just now'}.`)}
        </div>
      </TipProvider>
    </div>
  );
}

function Header({
  v,
  onRangeChange,
  actions,
  title,
}: {
  v: View;
  onRangeChange?: (id: RangeId) => void;
  actions?: ReactNode;
  title: boolean;
}): ReactElement | null {
  if (!title && !onRangeChange && !actions) return null;
  return (
    <div className="head">
      {title && (
        <div>
          <h1>
            Usage <em>and output</em>
          </h1>
          <p>
            {v.share
              ? `What ${v.name ? `${v.name}'s` : 'these'} agents did side by side, what they shipped, and the hours it took.`
              : 'What your agents did side by side, what they shipped, and the hours and tokens it used.'}
          </p>
        </div>
      )}
      {(onRangeChange || actions) && (
        <div className="controls">
          {onRangeChange && (
            <Seg
              label="Range"
              options={RANGE_OPTIONS}
              value={v.range.id}
              onChange={onRangeChange}
            />
          )}
          {actions}
        </div>
      )}
    </div>
  );
}

const AGENT_HOURS_HINT =
  'Time agents spent busy in a turn, summed over agents. Waiting for the next prompt never counts, nor a wakeup the agent did nothing with.';

/** What the multiplier counts, said wherever it is shown. */
const SPEEDUP_HINT =
  'Agent-hours over hours on the clock, counting only the time when two or more boxes ran at once.';

function heroRows(v: View): { rows: HeroRow[]; series: StackSeries[] } {
  // From the first day with work to the last: idle days at either end would leave part
  // of the chart blank. The idle days between stay, so the bars still read as days.
  const all = v.daily.filter((d) => d.date <= v.range.today);
  const worked = (d: (typeof all)[number]): boolean => d.peak > 0 || d.agentHours > 0;
  const first = all.findIndex(worked);
  let last = all.length - 1;
  while (last > first && !worked(all[last]!)) last--;
  const days = first < 0 ? all : all.slice(first, last + 1);
  const agents = AGENT_IDS.filter((a) => days.some((d) => (d.byAgent[a]?.agentHours ?? 0) > 0));
  return {
    series: agents.map((a) => ({ key: a, label: AGENT_LABEL[a], color: AGENT_COLOR[a] })),
    rows: days.map((d) => ({
      date: d.date,
      parts: Object.fromEntries(
        agents.map((a) => [a, d.wallHours > 0 ? (d.byAgent[a]?.agentHours ?? 0) / d.wallHours : 0]),
      ),
      peak: d.peak,
      agentHours: d.agentHours,
      wallHours: d.wallHours,
    })),
  };
}

function Hero({ v }: { v: View }): ReactElement {
  const h = v.hero;
  const saved = hoursSaved(h);
  const claims = claimsHoursSaved(h);
  const { rows, series } = useMemo(() => heroRows(v), [v]);
  const line =
    h.agentHours <= 0
      ? 'No agent work in this window yet.'
      : h.parallelHours <= 0
        ? 'One box at a time so far: run two or more side by side to see the multiplier.'
        : `Up to ${h.peakAtOnce} boxes at once${h.peakDate ? ` on ${shortDay(h.peakDate)}` : ''}, ${hoursLabel(h.parallelHours)} with 2 or more running.`;
  return (
    <section className="hero">
      <div className="hero-main">
        <div className="eyebrow">
          {rangeLabel(v.range.id, v.range.since, v.range.until, v.range.today)}
        </div>
        {claims ? (
          <div className="hero-big">
            <div title={SPEEDUP_HINT}>
              <div className="n">
                {h.speedup.toFixed(1)}
                <small>×</small>
              </div>
              <div className="l">the work of one agent, while 2+ boxes ran</div>
            </div>
            <div title={`${nf(h.agentHours)} agent-hours in ${nf(h.wallHours)} hours on the clock`}>
              <div className="n">
                <CountUp value={saved} format={hrs} />
                <small>h</small>
              </div>
              <div className="l">saved vs. one agent at a time</div>
            </div>
          </div>
        ) : (
          <div className="hero-big quiet">
            <div title={AGENT_HOURS_HINT}>
              <div className="n">
                <CountUp value={h.agentHours} format={hrs} />
                <small>h</small>
              </div>
              <div className="l">of agent work</div>
            </div>
            <div>
              <div className="n">
                <CountUp value={h.peakAtOnce} format={nf} />
              </div>
              <div className="l">most boxes at once</div>
            </div>
          </div>
        )}
        <p className="hero-line">{line}</p>
      </div>
      <div className="hero-right">
        <div className="eyebrow">Shipped</div>
        <div className="hero-stats shipped">
          <div>
            <div className="n">
              <CountUp value={h.prsMerged} format={nf} />
            </div>
            <div className="l">pull requests merged</div>
            <span className="best">best day: {nf(h.bestDayPrs)}</span>
          </div>
          <div>
            <div className="n">
              <CountUp value={h.commits} format={nf} />
            </div>
            <div className="l">commits</div>
            <span className="best">best day: {nf(h.bestDayCommits)}</span>
          </div>
          <div>
            <div className="n">
              <span className="add">+{fmtLines(h.additions)}</span>{' '}
              <span className="del">−{fmtLines(h.deletions)}</span>
            </div>
            <div className="l">lines added and removed</div>
            <span className="best">biggest PR: +{nf(h.biggestPrAdditions)}</span>
          </div>
          <div>
            <div className="n">
              <CountUp value={h.files} format={nf} />
            </div>
            <div className="l">files changed</div>
            <span className="best">across {nf(h.boxes)} boxes</span>
          </div>
        </div>
      </div>
      <div className="hero-plot">
        <div className="legend">
          <span className="lt">Boxes at once, by agent</span>
          {series.map((s) => (
            <span key={s.key}>
              <i style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
          {series.length > 0 && (
            <span>
              <i className="tick" />
              Most at once
            </span>
          )}
        </div>
        <HeroChart rows={rows} series={series} />
      </div>
    </section>
  );
}

function Kpis({ v }: { v: View }): ReactElement {
  const k = v.kpis;
  // A share: the value from the hero, no delta.
  const saved = k.hoursSaved ?? { value: hoursSaved(v.hero), delta: null };
  const days = v.daily;
  const prev = previousLabel(v.range.id, v.range.since);
  return (
    <div className="kpis">
      <div className="card kpi">
        <div className="top">
          <span className="eyebrow">Boxes at once</span>
          <span className="ico" style={{ background: 'var(--green-soft)', color: 'var(--green)' }}>
            {Icons.lanes}
          </span>
        </div>
        <div className="v">
          {k.peak.value}
          <small>peak</small>
        </div>
        <div className="meta">
          <Delta value={k.peak.delta} />
          {k.peak.delta !== null ? `vs ${prev}` : null}
          {!v.share && k.peak.runningNow > 0
            ? `${k.peak.delta !== null ? ' · ' : ''}${k.peak.runningNow} running now`
            : null}
        </div>
        <Spark values={days.map((d) => d.peak)} color="var(--green)" />
      </div>
      <div className="card kpi">
        <div className="top">
          <span className="eyebrow">Parallel speed-up</span>
          <span className="ico" style={{ background: 'var(--blue-soft)', color: 'var(--blue)' }}>
            {Icons.bolt}
          </span>
        </div>
        <div className="v">
          {k.speedup.value > 0 ? k.speedup.value.toFixed(1) : '–'}
          {k.speedup.value > 0 && <small>×</small>}
        </div>
        <div
          className="meta"
          title={`${SPEEDUP_HINT} ${hrs(v.hero.parallelHours)} h with 2+ boxes in this window.`}
        >
          <Delta value={k.speedup.delta} suffix="×" />
          {v.hero.parallelHours > 0 ? 'while 2+ boxes ran' : 'no time with 2+ boxes yet'}
        </div>
        <Spark values={days.map((d) => d.avgAtOnce)} color="var(--blue)" />
      </div>
      <div className="card kpi">
        <div className="top">
          <span className="eyebrow">Hours saved</span>
          <span className="ico" style={{ background: 'var(--green-soft)', color: 'var(--green)' }}>
            {Icons.clock}
          </span>
        </div>
        <div className="v">
          {hrs(saved.value)}
          <small>h</small>
        </div>
        <div className="meta">
          <Delta value={saved.delta} suffix=" h" />
          vs. one agent at a time
        </div>
        <Spark values={days.map((d) => hoursSaved(d))} color="var(--green)" />
      </div>
      <div className="card kpi">
        <div className="top">
          <span className="eyebrow">Pull requests merged</span>
          <span
            className="ico"
            style={{ background: 'var(--violet-soft)', color: 'var(--violet)' }}
          >
            {Icons.pr}
          </span>
        </div>
        <div className="v">{nf(k.prs.value)}</div>
        <div className="meta">
          <Delta value={k.prs.delta} />
          {!v.share && k.prs.waitingReview > 0
            ? `${k.prs.waitingReview} waiting for review`
            : k.prs.delta !== null
              ? `vs ${prev}`
              : null}
        </div>
        <Spark values={days.map((d) => d.prsMerged)} color="var(--violet)" />
      </div>
      <div className="card kpi">
        <div className="top">
          <span className="eyebrow">Box-hours</span>
          <span className="ico" style={{ background: 'var(--amber-soft)', color: 'var(--amber)' }}>
            {Icons.box}
          </span>
        </div>
        <div className="v">
          {nf(k.boxHours.value)}
          <small>h</small>
        </div>
        <div className="meta">
          <Delta value={k.boxHours.deltaPct} suffix="%" />
          {nf(k.boxHours.boxes)} boxes · {fmt(k.boxHours.tokens)} tokens
          {v.cost && v.cost.total > 0 ? ` · ${usd(v.cost.total)} at API prices` : ''}
        </div>
        <Spark values={days.map((d) => d.boxHours)} color="var(--amber)" />
      </div>
    </div>
  );
}

function SectionTitle({ title, sub }: { title: string; sub: string }): ReactElement {
  return (
    <div className="section-title">
      <h3>{title}</h3>
      <span>{sub}</span>
    </div>
  );
}

function Parallel({
  v,
  onDayChange,
  boxHref,
}: {
  v: View;
  onDayChange?: (date: string) => void;
  boxHref?: (boxId: string) => string;
}): ReactElement {
  // '' until the user picks a day: the busiest, even as a refresh changes which that is.
  // A picked day stays picked across refreshes while the window still has it.
  const [day, setDay] = useState('');
  const days = v.ganttDays;
  const busiest = days.reduce<(typeof days)[number] | null>(
    (a, d) => (!a || d.peak > a.peak || (d.peak === a.peak && d.agentHours > a.agentHours) ? d : a),
    null,
  );
  const shown = days.some((d) => d.date === day) ? day : (busiest?.date ?? '');
  const current = v.gantt.find((g) => g.date === shown);
  const loading = !current && shown !== '';
  const sum = current ? ganttSummary(current.lanes) : null;
  const peakShown = sum?.peak ?? days.find((d) => d.date === shown)?.peak ?? 0;
  const pick = (d: string): void => {
    setDay(d);
    onDayChange?.(d);
  };
  const agents = AGENT_IDS.filter((a) => current?.lanes.some((l) => l.agent === a));
  const rows = v.daily;
  return (
    <>
      <SectionTitle
        title="Running in parallel"
        sub="Many boxes at the same time is where the hours come from."
      />
      {shown !== '' && (
        <div className="card">
          <div className="card-h">
            <div>
              <h2>
                {dayMonth(shown)}: {peakShown} {peakShown === 1 ? 'box' : 'boxes'} at once
              </h2>
              <div className="sub">
                {current && sum ? (
                  <>
                    {current.lanes.length} boxes · {sum.prs} PRs merged · {Math.round(sum.hours)}{' '}
                    agent-hours in {sum.busy.toFixed(1)} h on the clock
                    {sum.speedup > 0 && (
                      <span title={SPEEDUP_HINT}> ({sum.speedup.toFixed(1)}× while 2+ ran)</span>
                    )}
                  </>
                ) : (
                  'Loading this day…'
                )}
              </div>
            </div>
            {days.length > 1 && (
              <div className="tools">
                <DayPicker
                  days={days}
                  value={shown}
                  busiest={busiest?.date ?? null}
                  onChange={pick}
                />
              </div>
            )}
          </div>
          {current ? (
            <>
              <div className="legend">
                {agents.map((a) => (
                  <span key={a}>
                    <i style={{ background: AGENT_COLOR[a] }} />
                    {AGENT_LABEL[a]}
                  </span>
                ))}
                <span>
                  <i style={{ background: 'var(--violet)', borderRadius: '50%' }} />
                  PR merged
                </span>
                <span>
                  <i
                    style={{
                      background: 'var(--green-soft)',
                      border: '1px solid var(--green-line)',
                    }}
                  />
                  Most at once
                </span>
              </div>
              <Gantt
                key={current.date}
                lanes={current.lanes}
                now={nowHour(v, current.date)}
                {...(boxHref ? { boxHref } : {})}
              />
            </>
          ) : (
            <div className="gantt-loading" aria-busy={loading} />
          )}
        </div>
      )}
      <div className="grid2" style={{ marginTop: 14 }}>
        <div className="card">
          <div className="card-h">
            <div>
              <h2>Boxes at once, every day</h2>
              <div className="sub">
                The most running together, and the average while any box ran
              </div>
            </div>
          </div>
          <div className="legend">
            <span>
              <i style={{ background: 'var(--w3)' }} />
              Peak
            </span>
            <span>
              <i style={{ background: 'var(--s6)', height: 3, borderRadius: 2 }} />
              Average
            </span>
          </div>
          <ConcChart rows={rows} />
        </div>
        <div className="card">
          <div className="card-h">
            <div>
              <h2>Biggest sessions</h2>
              <div className="sub">
                {v.share ? 'Sessions' : 'Manager sessions'} that fanned out the most boxes. Filled:
                running at the same time.
              </div>
            </div>
          </div>
          <div className="table-scroll">
            <table className="lb sessions">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Boxes</th>
                  <th className="n">PRs</th>
                  <th className="n">Time</th>
                </tr>
              </thead>
              <tbody>
                {v.sessions.map((s, i) => (
                  <tr key={i}>
                    <td>
                      {s.title !== null ? (
                        <div className="nm">
                          {s.title}
                          {s.project && <small>{s.project}</small>}
                        </div>
                      ) : (
                        <div className="who">
                          <AgentIcon agent={s.agent} />
                          <div className="nm">
                            {AGENT_LABEL[s.agent]}
                            <small>on {PROVIDER_LABEL[s.provider]}</small>
                          </div>
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="fan" title={`${s.boxes} boxes, ${s.peak} at once`}>
                        {Array.from({ length: Math.min(s.boxes, 16) }, (_, j) => (
                          <i key={j} className={j < s.peak ? 'on' : undefined} />
                        ))}
                      </div>
                      <div className="fan-n">
                        {s.boxes} boxes · <b>{s.peak} at once</b>
                      </div>
                    </td>
                    <td className="n">{s.prsMerged}</td>
                    <td className="n">{duration(s.minutes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </>
  );
}

/**
 * Where "now" falls on `date`'s Gantt, in local clock hours, when that day is the
 * window's today and the stats say when they were read. A share has no clock.
 */
function nowHour(v: View, date: string): number | null {
  if (!v.generatedAt || date !== v.range.today) return null;
  const t = Date.parse(v.generatedAt);
  const d0 = dayStart(date, v.range.tz);
  const h = (t + zoneOffset(t, v.range.tz) - (d0 + zoneOffset(d0, v.range.tz))) / 3_600_000;
  return h >= 0 && h <= 48 ? h : null;
}

/** Previous / next day with work, and a select of every one of them. */
function DayPicker({
  days,
  value,
  busiest,
  onChange,
}: {
  days: readonly { date: string; peak: number }[];
  value: string;
  busiest: string | null;
  onChange: (d: string) => void;
}): ReactElement {
  const i = days.findIndex((d) => d.date === value);
  const prev = i > 0 ? days[i - 1] : undefined;
  const next = i >= 0 && i < days.length - 1 ? days[i + 1] : undefined;
  return (
    <div className="day-picker" role="group" aria-label="Day">
      <button
        type="button"
        aria-label={prev ? `Previous day with work, ${dayMonth(prev.date)}` : 'No earlier day'}
        disabled={!prev}
        onClick={() => prev && onChange(prev.date)}
      >
        ‹
      </button>
      <select value={value} aria-label="Day with work" onChange={(e) => onChange(e.target.value)}>
        {days.map((d) => (
          <option key={d.date} value={d.date}>
            {dayMonth(d.date)} · {d.peak} at once{d.date === busiest ? ' (busiest)' : ''}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={next ? `Next day with work, ${dayMonth(next.date)}` : 'No later day'}
        disabled={!next}
        onClick={() => next && onChange(next.date)}
      >
        ›
      </button>
    </div>
  );
}

type Metric = 'tokens' | 'agentHours' | 'commits';
type Split = 'agent' | 'provider' | 'project';

const METRIC_FMT: Record<Metric, (n: number) => string> = {
  tokens: fmt,
  agentHours: (n) => `${hrs(n)} h`,
  commits: nf,
};
const METRIC_TITLE: Record<Metric, string> = {
  tokens: 'Tokens per day',
  agentHours: 'Agent-hours per day',
  commits: 'Commits per day',
};

const COST_KINDS = [
  ['output', 'Output', 'var(--s2)'],
  ['input', 'Input', 'var(--s1)'],
  ['cacheWrite', 'Cache writes', 'var(--s4)'],
  ['cacheRead', 'Cache reads', 'var(--s3)'],
] as const;
const REPORTED_COLOR = 'var(--s6)';

const modelLabel = (id: string): string =>
  id === 'other' ? 'Other models' : (MODEL_PRICES.find((p) => p.id === id)?.label ?? id);

/** One horizontal bar split by token kind, plus the agents' own reported figure. */
function KindBar({
  byKind,
  reported,
  max,
}: {
  byKind: CostStats['byKind'];
  reported: number;
  max: number;
}): ReactElement {
  const parts = [
    ...COST_KINDS.map(([k, label, color]) => ({ label, color, v: byKind[k] })),
    { label: 'Reported by the agent', color: REPORTED_COLOR, v: reported },
  ].filter((p) => p.v > 0);
  return (
    <div
      className="cost-bar"
      role="img"
      aria-label={parts.map((p) => `${p.label} ${usd(p.v)}`).join(', ')}
    >
      {parts.map((p) => (
        <i
          key={p.label}
          title={`${p.label}: ${usd(p.v)}`}
          style={{ width: `${max > 0 ? (p.v / max) * 100 : 0}%`, background: p.color }}
        />
      ))}
    </div>
  );
}

/**
 * What the window's tokens would cost at the vendors' API list prices: an estimate, with
 * the agents' own reported figures taking precedence, by kind, by model and per day. On
 * the hub, each subscription's plan price beside it.
 */
function Cost({ v, cost }: { v: View; cost: CostStats }): ReactElement {
  const days = v.daily.filter((d) => d.date <= v.range.today);
  const rows: StackRow[] = days.map((d, i) => ({
    date: d.date,
    forecast: false,
    total: cost.daily[cost.daily.length - days.length + i] ?? 0,
    parts: { cost: cost.daily[cost.daily.length - days.length + i] ?? 0 },
    prsMerged: d.prsMerged,
    commits: d.commits,
  }));
  const lastDay = v.range.today < v.range.until ? v.range.today : v.range.until;
  const windowDays = daysInclusive(v.range.since, lastDay);
  const subs = (v.subscriptions ?? []).filter((s) => s.apiCost !== null || s.planMonthlyUsd);
  const maxModel = maxOf(
    cost.byModel.map((m) => m.usd),
    0,
  );
  const tokensTotal = cost.pricedTokens + cost.unpricedTokens;
  if (cost.total <= 0) {
    // Nothing priced: no chart of zeros, one line saying why.
    return (
      <>
        <SectionTitle
          title="What the tokens would cost"
          sub="An estimate at the vendors' API list prices."
        />
        <div className="card">
          <div className="cost-note cost-empty">
            {tokensTotal > 0
              ? `None of the window's ${fmt(tokensTotal)} tokens could be priced: their model has no list price here, or another PC sent only their total${
                  cost.unpricedModels.length ? ` (${cost.unpricedModels.join(', ')})` : ''
                }.`
              : 'No tokens recorded in this window.'}
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      <SectionTitle
        title="What the tokens would cost"
        sub={`An estimate at the vendors' API list prices as of ${dayMonth(cost.asOf)} ${cost.asOf.slice(0, 4)}. On a subscription you pay the plan, not this.`}
      />
      <div className="grid2">
        <div className="card">
          <div className="card-h">
            <div>
              <div className="cost-big">
                {usd(cost.total)}
                <small>at API prices</small>
              </div>
              <div className="sub">
                {fmt(cost.pricedTokens)} of {fmt(tokensTotal)} tokens priced
                {cost.reported > 0
                  ? ` · ${usd(cost.reported)} reported by the agents, ${usd(cost.estimated)} estimated`
                  : ''}
              </div>
            </div>
          </div>
          <div className="cost-kinds">
            <KindBar byKind={cost.byKind} reported={cost.reported} max={cost.total} />
            <div className="legend">
              {COST_KINDS.map(([k, label, color]) =>
                cost.byKind[k] > 0 ? (
                  <span key={k}>
                    <i style={{ background: color }} />
                    {label} <b>{usd(cost.byKind[k])}</b>
                  </span>
                ) : null,
              )}
              {cost.reported > 0 && (
                <span>
                  <i style={{ background: REPORTED_COLOR }} />
                  Reported by the agent <b>{usd(cost.reported)}</b>
                </span>
              )}
            </div>
          </div>
          {rows.length > 1 && (
            <DailyChart
              rows={rows}
              series={[{ key: 'cost', label: 'At API prices', color: 'var(--s2)' }]}
              format={usd}
              showToday={false}
            />
          )}
          {cost.unpricedTokens > 0 && (
            <div className="cost-note">
              {fmt(cost.unpricedTokens)} tokens are not in the total: their model has no list price
              here, or another PC sent only their total
              {cost.unpricedModels.length ? ` (${cost.unpricedModels.join(', ')})` : ''}.
            </div>
          )}
        </div>
        <div className="card">
          <div className="card-h">
            <div>
              <h2>By model</h2>
              <div className="sub">
                Each bar split by token kind; cache reads are cheap, output is not.
              </div>
            </div>
          </div>
          <div className="table-scroll">
            <table className="lb cost-models">
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="n">Tokens</th>
                  <th>Split</th>
                  <th className="n">Cost</th>
                </tr>
              </thead>
              <tbody>
                {cost.byModel.map((m) => (
                  <tr key={m.model}>
                    <td>
                      <div className="nm">
                        {modelLabel(m.model)}
                        {m.reported > 0 && (
                          <small>{m.reported >= m.usd ? 'reported' : 'partly reported'}</small>
                        )}
                      </div>
                    </td>
                    <td className="n">{fmt(m.tokens)}</td>
                    <td className="bar-cell">
                      <KindBar byKind={m.byKind} reported={m.reported} max={maxModel} />
                    </td>
                    <td className="n">
                      <b>{usd(m.usd)}</b>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      {subs.length > 0 && (
        <div className="card" style={{ marginTop: 14 }}>
          <div className="card-h">
            <div>
              <h2>Your plan vs. the API</h2>
              <div className="sub">
                What each subscription&apos;s tokens would have cost on the API, beside its plan for
                these {windowDays} {windowDays === 1 ? 'day' : 'days'}.
              </div>
            </div>
          </div>
          <div className="table-scroll">
            <table className="lb">
              <thead>
                <tr>
                  <th>Subscription</th>
                  <th className="n">Tokens</th>
                  <th className="n">At API prices</th>
                  <th className="n">Plan</th>
                </tr>
              </thead>
              <tbody>
                {subs.map((s, i) => {
                  const planShare = s.planMonthlyUsd
                    ? (s.planMonthlyUsd * windowDays) / 30.44
                    : null;
                  return (
                    <tr key={`${s.agent}:${s.label}:${i}`}>
                      <td>
                        <div className="who">
                          <AgentIcon agent={s.agent} />
                          <div className="nm">
                            {s.label}
                            {s.plan && <small>{s.plan} plan</small>}
                          </div>
                        </div>
                      </td>
                      <td className="n">{fmt(s.tokens)}</td>
                      <td className="n">
                        <b>{s.apiCost !== null ? usd(s.apiCost) : '–'}</b>
                      </td>
                      <td className="n">
                        {planShare !== null ? (
                          <>
                            {usd(planShare)}
                            <small className="plan-rate">
                              ${Math.round(s.planMonthlyUsd!).toLocaleString('en-US')}/mo
                            </small>
                            {s.apiCost !== null && planShare > 0 && s.apiCost > planShare && (
                              <small className="plan-x">
                                {(s.apiCost / planShare).toFixed(1)}× the plan
                              </small>
                            )}
                          </>
                        ) : (
                          <span className="muted">{s.plan ? 'price unknown' : '–'}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

function Daily({ v }: { v: View }): ReactElement {
  const [metric, setMetric] = useState<Metric>('tokens');
  const hasProjects = v.daily.some((d) => d.byProject && Object.keys(d.byProject).length > 0);
  const [split, setSplit] = useState<Split>('agent');
  const splitNow: Split = split === 'project' && !hasProjects ? 'agent' : split;
  const format = METRIC_FMT[metric];

  const series: StackSeries[] = useMemo(() => {
    const totals = new Map<string, number>();
    for (const d of v.daily) {
      const rec: Record<string, SplitValues | undefined> =
        splitNow === 'agent'
          ? d.byAgent
          : splitNow === 'provider'
            ? d.byProvider
            : (d.byProject ?? {});
      for (const [k, s] of Object.entries(rec))
        if (s) totals.set(k, (totals.get(k) ?? 0) + s[metric]);
    }
    const keys = [...totals.entries()]
      .filter(([, t]) => t > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k);
    if (splitNow === 'agent') {
      return AGENT_IDS.filter((a) => keys.includes(a)).map((a) => ({
        key: a,
        label: AGENT_LABEL[a],
        color: AGENT_COLOR[a],
      }));
    }
    if (splitNow === 'provider') {
      return PROVIDER_IDS.filter((p) => keys.includes(p)).map((p) => ({
        key: p,
        label: PROVIDER_LABEL[p],
        color: PROVIDER_COLOR[p],
      }));
    }
    return keys
      .slice(0, SERIES_COLORS.length)
      .map((k, i) => ({ key: k, label: k, color: SERIES_COLORS[i]! }));
  }, [v.daily, splitNow, metric]);

  const real = v.daily.filter((d) => d.date <= v.range.today);
  const lastDay = v.range.today < v.range.until ? v.range.today : v.range.until;
  const soFar = real.reduce((a, d) => a + d[metric], 0);
  const pace = real.length ? soFar / real.length : 0;
  const remaining =
    v.range.today < v.range.until ? daysInclusive(v.range.today, v.range.until) - 1 : 0;
  const forecast = soFar + pace * remaining;
  const rows: StackRow[] = real.map((d) => {
    const rec: Record<string, SplitValues | undefined> =
      splitNow === 'agent'
        ? d.byAgent
        : splitNow === 'provider'
          ? d.byProvider
          : (d.byProject ?? {});
    return {
      date: d.date,
      forecast: false,
      total: d[metric],
      parts: Object.fromEntries(series.map((s) => [s.key, rec[s.key]?.[metric] ?? 0])),
      prsMerged: d.prsMerged,
      commits: d.commits,
    };
  });
  for (let i = 1; i <= remaining; i++) {
    rows.push({
      date: addDays(v.range.today, i),
      forecast: true,
      total: pace,
      parts: {},
      prsMerged: 0,
      commits: 0,
    });
  }
  const splitOptions: (readonly [Split, string])[] = [
    ['agent', 'By agent'],
    ['provider', 'By provider'],
    ...(hasProjects ? [['project', 'By project'] as const] : []),
  ];
  return (
    <>
      <SectionTitle
        title={
          real.length < daysInclusive(v.range.since, lastDay)
            ? `Every day, the last ${real.length} days`
            : `Every day ${rangeNoun(v.range.id)}`
        }
        sub={`Stacked by who did the work.${remaining ? ' Hatched bars are the forecast to the end of the window.' : ''}`}
      />
      <div className="card">
        <div className="card-h">
          <div>
            <h2>{METRIC_TITLE[metric]}</h2>
            <div className="sub">
              {remaining
                ? `Forecast ${format(forecast)} by ${dm(v.range.until)} at this pace`
                : `${format(soFar)} in ${real.length} days`}
            </div>
          </div>
          <div className="tools">
            <Seg small label="Split" options={splitOptions} value={splitNow} onChange={setSplit} />
            <Seg
              small
              label="Metric"
              options={[
                ['tokens', 'Tokens'],
                ['agentHours', 'Agent-hours'],
                ['commits', 'Commits'],
              ]}
              value={metric}
              onChange={setMetric}
            />
          </div>
        </div>
        <div className="legend">
          {series.map((s) => (
            <span key={s.key}>
              <i style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
          {remaining > 0 && (
            <span>
              <i className="hatch" />
              Forecast
            </span>
          )}
          <span className="tot">{format(soFar)} so far</span>
        </div>
        <DailyChart rows={rows} series={series} format={format} showToday={remaining > 0} />
      </div>
    </>
  );
}

type WallMetric = 'all' | 'peak' | 'commits' | 'prs' | 'agentHours' | 'tokens';
const WALL_LABEL: Record<WallMetric, string> = {
  all: 'contributions',
  peak: '',
  commits: 'commits',
  prs: 'pull requests merged',
  agentHours: 'agent-hours',
  tokens: 'tokens',
};

/** The activity grid shows a sprint, not the whole year the wall data covers. */
const SPRINT_DAYS = 30;

function Activity({ v }: { v: View }): ReactElement {
  const [metric, setMetric] = useState<WallMetric>('all');
  const days = v.wall.slice(-SPRINT_DAYS);
  const total = days.reduce((a, d) => a + d[metric], 0);
  const title =
    metric === 'peak'
      ? `Up to ${maxOf(
          days.map((d) => d.peak),
          0,
        )} boxes at once, ${days.filter((d) => d.peak >= 3).length} days with 3 or more`
      : `${metric === 'tokens' ? fmt(total) : nf(total)} ${WALL_LABEL[metric]} in the last ${days.length} days`;
  const cells: WallCell[] = days.map((d) => ({
    date: d.date,
    value: d[metric],
    detail:
      d.all === 0 && d.agentHours === 0 ? null : (
        <>
          <TipRow color="var(--w5)" label="Boxes at once" value={d.peak} />
          <TipRow color="var(--w4)" label="Commits" value={nf(d.commits)} />
          <TipRow color="var(--violet)" label="PRs merged" value={d.prs} />
          <div className="hr" />
          <div className="r">
            Agent-hours<b>{hrs(d.agentHours)} h</b>
          </div>
          <div className="r">
            Tokens<b>{fmt(d.tokens)}</b>
          </div>
        </>
      ),
  }));
  const s = v.streaks;
  return (
    <>
      <SectionTitle
        title="Activity"
        sub={`The last ${SPRINT_DAYS} days, one square per day. Darker means more work.`}
      />
      <div className="card wall-card">
        <div style={{ minWidth: 0 }}>
          <div className="card-h">
            <div>
              <h2>{title}</h2>
              <div className="sub">Commits and merged pull requests from every box</div>
            </div>
            <div className="tools">
              <Seg
                small
                label="Wall metric"
                options={[
                  ['all', 'All work'],
                  ['peak', 'Boxes at once'],
                  ['commits', 'Commits'],
                  ['prs', 'PRs'],
                  ['agentHours', 'Agent-hours'],
                  ['tokens', 'Tokens'],
                ]}
                value={metric}
                onChange={setMetric}
              />
            </div>
          </div>
          <div className="wall-body">
            <Wall cells={cells} firstDate={s.firstDate} />
            <div className="wall-legend">
              Less <i style={{ background: 'var(--w0)' }} />
              <i style={{ background: 'var(--w1)' }} />
              <i style={{ background: 'var(--w2)' }} />
              <i style={{ background: 'var(--w3)' }} />
              <i style={{ background: 'var(--w4)' }} />
              <i style={{ background: 'var(--w5)' }} /> More
            </div>
          </div>
        </div>
        <div className="wall-side">
          <div>
            <div className="big">
              {s.current}
              <small> {s.current === 1 ? 'day' : 'days'}</small>
            </div>
            <div className="lbl">Current streak</div>
            {s.best > s.current ? (
              <span className="flame">personal best is {s.best}</span>
            ) : (
              s.current > 0 && <span className="flame">personal best</span>
            )}
          </div>
          <div>
            <div className="big">
              {s.activeDays}
              <small> / {s.daysSinceFirst}</small>
            </div>
            <div className="lbl">Active days{s.firstDate ? ` since ${dm(s.firstDate)}` : ''}</div>
          </div>
          {s.busiestWeekday !== null && (
            <div>
              <div className="big">{DOW[s.busiestWeekday]}</div>
              <div className="lbl" title={DOW_LONG[s.busiestWeekday]}>
                Busiest weekday, {Math.round(s.busiestWeekdayShare * 100)}% of commits
              </div>
            </div>
          )}
          {s.bestDay && (
            <div>
              <div className="big">{nf(s.bestDay.commits)}</div>
              <div className="lbl">Most commits in one day, {dm(s.bestDay.date)}</div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function Boxes({ v }: { v: View }): ReactElement {
  const [metric, setMetric] = useState<'hours' | 'boxes'>('hours');
  const night = v.punchcard.reduce((a, row) => a + row.slice(0, 7).reduce((x, y) => x + y, 0), 0);
  const total = v.providers.reduce((a, p) => a + p[metric], 0) || 1;
  const max = maxOf(
    v.providers.map((p) => p[metric]),
    1,
  );
  const hoursTotal = v.providers.reduce((a, p) => a + p.hours, 0);
  return (
    <>
      <SectionTitle title="Boxes" sub="Where the agents ran, and when." />
      <div className="grid2">
        <div className="card">
          <div className="card-h">
            <div>
              <h2>When your agents work</h2>
              <div className="sub">
                Agent-hours by hour of day, {rangeNoun(v.range.id)}. {nf(night)} h ran between
                midnight and 7 am.
              </div>
            </div>
          </div>
          <Punchcard grid={v.punchcard} />
        </div>
        <div className="card">
          <div className="card-h">
            <div>
              <h2>Providers</h2>
              <div className="sub">
                {nf(hoursTotal)} agent-hours on {v.providers.length}{' '}
                {v.providers.length === 1 ? 'provider' : 'providers'}
              </div>
            </div>
            <div className="tools">
              <Seg
                small
                label="Provider metric"
                options={[
                  ['hours', 'Hours'],
                  ['boxes', 'Boxes'],
                ]}
                value={metric}
                onChange={setMetric}
              />
            </div>
          </div>
          <div className="prov">
            <div className="prov-stack">
              {v.providers.map((p) => (
                <div
                  key={p.id}
                  style={{ flex: p[metric], background: PROVIDER_COLOR[p.id] }}
                  title={PROVIDER_LABEL[p.id]}
                />
              ))}
            </div>
            {v.providers.map((p) => (
              <div key={p.id} className="prov-row">
                <ProviderLogo id={p.id} size={22} />
                <span className="name">
                  {PROVIDER_LABEL[p.id]}
                  {p.note && <small>{p.note}</small>}
                </span>
                <span className="h">
                  {nf(p[metric])}
                  {metric === 'hours' ? ' h' : ''}
                </span>
                <span className="pct">{Math.round((p[metric] / total) * 100)}%</span>
                <div className="bar">
                  <div
                    style={{
                      width: `${(p[metric] / max) * 100}%`,
                      background: PROVIDER_COLOR[p.id],
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function ago(iso: string, now: string | null): string {
  const ms = Date.parse(now ?? new Date().toISOString()) - Date.parse(iso);
  const h = Math.floor(ms / 3600e3);
  if (h < 1) return 'just now';
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

function Code({ v }: { v: View }): ReactElement {
  const rows = v.daily.filter((d) => d.date <= v.range.today);
  const net = v.hero.additions - v.hero.deletions;
  const diffCard = (
    <div className="card">
      <div className="card-h">
        <div>
          <h2>Lines changed per day</h2>
          <div className="sub">
            <span className="add">+{nf(v.hero.additions)}</span>
            {'  '}
            <span className="del">−{nf(v.hero.deletions)}</span>
            {'  '}net {net >= 0 ? '+' : '−'}
            {nf(Math.abs(net))}
          </div>
        </div>
      </div>
      <div className="legend">
        <span>
          <i style={{ background: 'var(--add)' }} />
          Added
        </span>
        <span>
          <i style={{ background: 'var(--del)' }} />
          Removed
        </span>
      </div>
      <DiffChart rows={rows} />
    </div>
  );
  return (
    <>
      <SectionTitle title="Code shipped" sub="Lines added and removed by the agents' pushes." />
      {v.feed ? (
        <div className="grid2">
          {diffCard}
          <div className="card">
            <div className="card-h">
              <div>
                <h2>Recently merged</h2>
                <div className="sub">
                  {v.feed.length > 0 && v.feedTotal > v.feed.length
                    ? `The last ${v.feed.length} of ${nf(v.feedTotal)} pull requests your agents landed`
                    : 'The last pull requests your agents landed'}
                </div>
              </div>
            </div>
            {v.feed.length === 0 && (
              <div className="feed-empty">
                {v.feedTotal > 0
                  ? `${nf(v.feedTotal)} merged ${rangeNoun(v.range.id)}, none with a pull request this hub can name.`
                  : `Nothing merged ${rangeNoun(v.range.id)}.`}
              </div>
            )}
            <div className="feed">
              {v.feed.map((f, fi) => {
                const tot = f.additions + f.deletions || 1;
                const ac = Math.round((f.additions / tot) * 5);
                return (
                  <div key={`${fi}-${f.repo}#${f.number}`} className="feed-row">
                    <div className="merged">{Icons.pr}</div>
                    <div style={{ minWidth: 0 }}>
                      <div className="t">{f.title}</div>
                      <div className="m">
                        <AgentIcon agent={f.agent} size={14} />
                        <span>{f.box}</span>
                        <span>·</span>
                        <span>
                          {f.repo}#{f.number}
                        </span>
                        <span>·</span>
                        <span>{PROVIDER_LABEL[f.provider]}</span>
                        <span>·</span>
                        <span>{ago(f.mergedAt, v.generatedAt)}</span>
                      </div>
                    </div>
                    <div>
                      <div className="lines">
                        <span className="add">+{nf(f.additions)}</span>{' '}
                        <span className="del">−{nf(f.deletions)}</span>
                      </div>
                      <div className="diffbar">
                        {Array.from({ length: 5 }, (_, i) => (
                          <i key={i} className={i < ac ? 'a' : 'd'} />
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        diffCard
      )}
    </>
  );
}

function Leaderboard({ v }: { v: View }): ReactElement {
  const [metric, setMetric] = useState<'lines' | 'hours' | 'tokens'>('lines');
  const val = (b: BoxRow): number =>
    metric === 'lines' ? b.additions + b.deletions : metric === 'hours' ? b.hours : b.tokens;
  const boxes = [...(v.boxes ?? [])].sort((a, b) => val(b) - val(a)).slice(0, 6);
  const max = boxes[0] ? val(boxes[0]) || 1 : 1;
  return (
    <>
      <SectionTitle title="Leaderboard" sub={`Who did the most ${rangeNoun(v.range.id)}.`} />
      <div className="grid2">
        <div className="card">
          <div className="card-h">
            <div>
              <h2>Top boxes</h2>
            </div>
            <div className="tools">
              <Seg
                small
                label="Box metric"
                options={[
                  ['lines', 'Lines'],
                  ['hours', 'Hours'],
                  ['tokens', 'Tokens'],
                ]}
                value={metric}
                onChange={setMetric}
              />
            </div>
          </div>
          <div className="table-scroll">
            <table className="lb">
              <thead>
                <tr>
                  <th />
                  <th>Box</th>
                  <th className="n">PRs</th>
                  <th className="n">
                    {metric === 'lines' ? 'Lines' : metric === 'hours' ? 'Hours' : 'Tokens'}
                  </th>
                </tr>
              </thead>
              <tbody>
                {boxes.map((b, i) => (
                  <tr key={`${i}-${b.name}`}>
                    <td className="rank" style={{ paddingRight: 0 }}>
                      {i + 1}
                    </td>
                    <td>
                      <div className="who">
                        <AgentIcon agent={b.agent} />
                        <div className="nm">
                          {b.name}
                          <small>
                            {b.project ? `${b.project} · ` : ''}
                            {PROVIDER_LABEL[b.provider]}
                          </small>
                        </div>
                      </div>
                      <div className="inbar">
                        <div style={{ width: `${(val(b) / max) * 100}%` }} />
                      </div>
                    </td>
                    <td className="n">{b.prs}</td>
                    <td className="n">
                      {metric === 'lines' ? (
                        <>
                          <span className="add">+{fmt(b.additions)}</span>{' '}
                          <span className="del">−{fmt(b.deletions)}</span>
                        </>
                      ) : metric === 'hours' ? (
                        `${hrs(b.hours)} h`
                      ) : (
                        fmt(b.tokens)
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card">
          <div className="card-h">
            <div>
              <h2>Projects</h2>
            </div>
          </div>
          <div className="table-scroll">
            <table className="lb">
              <thead>
                <tr>
                  <th>Project</th>
                  <th className="n">PRs</th>
                  <th className="n">Commits</th>
                  <th className="n">Added</th>
                </tr>
              </thead>
              <tbody>
                {(v.projects ?? []).map((p, i) => (
                  <tr key={`${i}-${p.name}`}>
                    <td>
                      <div className="who">
                        <span
                          className="sw"
                          style={{ background: SERIES_COLORS[i % SERIES_COLORS.length] }}
                        />
                        <span className="nm">{p.name}</span>
                      </div>
                    </td>
                    <td className="n">{p.prs}</td>
                    <td className="n">{nf(p.commits)}</td>
                    <td className="n add">+{fmt(p.additions)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(v.subscriptions ?? []).length > 0 && (
            <>
              <div className="card-h" style={{ paddingTop: 10 }}>
                <div>
                  <h2>Subscriptions</h2>
                </div>
              </div>
              <div className="table-scroll">
                <table className="lb">
                  <thead>
                    <tr>
                      <th>Subscription</th>
                      <th className="n">Tokens</th>
                      <th className="n">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(v.subscriptions ?? []).map((s, i) => (
                      <tr key={i}>
                        <td>
                          <div className="who">
                            <AgentIcon agent={s.agent} />
                            <span className="nm">
                              {AGENT_LABEL[s.agent]} <span className="muted">{s.label}</span>
                            </span>
                          </div>
                        </td>
                        <td className="n">{fmt(s.tokens)}</td>
                        <td className="n">
                          {s.cost === null ? (
                            <span className="pill plan">plan</span>
                          ) : (
                            `$${s.cost.toFixed(2)}`
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
