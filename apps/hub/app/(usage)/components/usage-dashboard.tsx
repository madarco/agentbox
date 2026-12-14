'use client';

// Usage page, overview (usage dashboard Phase 3): the shared `UsageView` over
// GET /api/v1/usage/stats. PURE REST CLIENT. The range (`?range=`) and the
// subscription (`?subscription=`) live in the URL, so a Subscriptions card and
// the tray's header pill link straight here. Days are the browser's zone.

import '@agentbox/usage-view/usage.css';
import type { RangeId, UsageStats } from '@agentbox/usage-view';
import { UsageView } from '@agentbox/usage-view/react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Icons } from '@/components/icons';
import {
  USAGE_RANGES,
  localDay,
  parseUsageRange,
  usageCsv,
  usageIsEmpty,
  usageStatsQuery,
} from '@/app/(usage)/lib/usage-page';
import { ShareDialog } from './share-dialog';
import { useSubscriptionFilter } from './subscription-filter';
import { UsageHeader } from './usage-header';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

const REFRESH_MS = 60_000;

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

async function fetchStats(q: URLSearchParams): Promise<UsageStats> {
  // The contract's copy of the shape is looser than usage-view's strict one.
  return (await hubRpc.usage.stats(Object.fromEntries(q))) as unknown as UsageStats;
}

function downloadCsv(stats: UsageStats): void {
  const blob = new Blob([usageCsv(stats)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `agentbox-usage-${stats.range.since}-to-${stats.range.today}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

const svg = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  viewBox: '0 0 24 24',
  'aria-hidden': true,
} as const;

export function UsageDashboard() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const range = parseUsageRange(params.get('range'));
  const { subscription, setSubscription, options, unknown } = useSubscriptionFilter();
  const [stats, setStats] = useState<UsageStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shareDenied = useDenied('shareUsage');
  const [sharing, setSharing] = useState(false);
  // The answer to an older query must not replace a newer one.
  const seq = useRef(0);
  // The Gantt day picked in the view: its lanes ride along on every refresh of this window.
  const ganttDay = useRef<string | undefined>(undefined);

  const load = useCallback(async () => {
    // A subscription this hub has never heard of has nothing to show.
    if (unknown) return;
    const n = ++seq.current;
    try {
      const s = await fetchStats(
        usageStatsQuery(range, localDay(), browserZone(), subscription, ganttDay.current),
      );
      if (n !== seq.current) return;
      setStats(s);
      setError(null);
    } catch (e) {
      if (n !== seq.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [range, subscription, unknown]);

  useEffect(() => {
    setStats(null);
    setError(null);
    ganttDay.current = undefined;
    void load();
    const t = setInterval(() => void load(), REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const pickGanttDay = (day: string): void => {
    ganttDay.current = day;
    // The busiest days come with every answer; any other day is fetched now.
    if (!stats?.gantt.some((g) => g.date === day)) void load();
  };

  const setRange = (id: RangeId): void => {
    const q = new URLSearchParams(params.toString());
    q.set('range', id);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  };

  const actions = (
    <>
      {/* The shared Select in the view's 34px pill look, with its leading icon. */}
      <span className="relative inline-flex">
        <svg
          {...svg}
          className="pointer-events-none absolute left-3 top-1/2 z-10 size-3.5 -translate-y-1/2 text-[var(--muted)]"
        >
          <rect x="4" y="7" width="16" height="12" rx="2" />
          <path d="M9 7V5h6v2" />
        </svg>
        <Select
          aria-label="Subscription"
          value={subscription ?? ''}
          onChange={(ev) => setSubscription(ev.target.value || undefined)}
          wrapperClassName="max-w-[260px] max-sm:max-w-[190px]"
          className="h-[34px] rounded-lg border-[var(--line)] bg-[var(--card)] pl-[33px] text-[13px] font-medium text-[var(--ink-2)] shadow-none focus-visible:border-[var(--green)] focus-visible:ring-[var(--green)]/30 dark:bg-[var(--card)]"
        >
          <option value="">All subscriptions</option>
          {options.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </Select>
      </span>
      <button
        type="button"
        className="btn"
        disabled={!stats}
        onClick={() => stats && downloadCsv(stats)}
      >
        <svg {...svg}>
          <path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" />
        </svg>
        Export CSV
      </button>
    </>
  );
  const header = (
    <div className="mx-auto w-full max-w-[1240px] px-6 pt-7 max-sm:px-4 max-sm:pt-5">
      <UsageHeader
        view="work"
        actions={
          shareDenied ? (
            <span className="text-[12px] text-muted-foreground">{shareDenied} to share</span>
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={!stats || usageIsEmpty(stats)}
              onClick={() => setSharing(true)}
            >
              <Icons.share />
              Share
            </Button>
          )
        }
      />
    </div>
  );

  const message = unknown
    ? {
        title: 'Unknown subscription.',
        body: `${subscription ?? ''} is not an account on this hub and has no recorded usage.`,
      }
    : error && !stats
      ? { title: 'Couldn’t load usage.', body: error }
      : stats && usageIsEmpty(stats)
        ? {
            title: 'No recorded work in this window yet.',
            body: 'Agent hours, pushes and merged pull requests appear here once a box’s agent has run a turn.',
          }
        : null;

  if (!stats || message) {
    return (
      <>
        {header}
        <div className="usage untitled">
          <StateHead range={range} onRangeChange={setRange} actions={actions} />
          {message ? (
            <div className="state" role={error ? 'alert' : undefined}>
              <b>{message.title}</b>
              <span className={error && !unknown ? 'err' : undefined}>{message.body}</span>
            </div>
          ) : (
            <div className="state" aria-busy="true">
              <span>Loading usage…</span>
            </div>
          )}
        </div>
      </>
    );
  }
  // A failed refresh keeps the numbers already on screen and says so.
  const footer = error
    ? `Couldn’t refresh (${error}). Showing the numbers from ${new Date(stats.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : undefined;
  return (
    <>
      {header}
      <UsageView
        data={stats}
        onRangeChange={setRange}
        onGanttDayChange={pickGanttDay}
        boxHref={(id) => `/boxes/${encodeURIComponent(id)}`}
        actions={actions}
        footer={footer}
        title={false}
      />
      {sharing && (
        <ShareDialog
          range={range}
          tz={browserZone()}
          subscription={subscription}
          onClose={() => setSharing(false)}
        />
      )}
    </>
  );
}

/** The view's controls row, for the loading, empty and error states. */
const RANGE_LABELS: Record<RangeId, string> = {
  '1d': 'Today',
  '7d': '7 days',
  '30d': '30 days',
  month: 'This month',
  '90d': '90 days',
  year: 'Year',
};

function StateHead({
  range,
  onRangeChange,
  actions,
}: {
  range: RangeId;
  onRangeChange: (id: RangeId) => void;
  actions: ReactNode;
}) {
  return (
    <div className="head">
      <div className="controls">
        <div className="seg" role="group" aria-label="Range">
          {USAGE_RANGES.map((id) => (
            <button
              key={id}
              type="button"
              className={id === range ? 'on' : undefined}
              aria-pressed={id === range}
              onClick={() => onRangeChange(id)}
            >
              {RANGE_LABELS[id]}
            </button>
          ))}
        </div>
        {actions}
      </div>
    </div>
  );
}
