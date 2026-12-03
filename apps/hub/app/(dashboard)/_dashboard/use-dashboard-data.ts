'use client';

// The Dashboard's two reads beyond the store: the week (usage.stats) and the
// last two days of the activity ledger (activity.list). Refreshed every minute while the tab
// is visible. Either can fail on its own (an older hub, a hub with the ledger
// off) and the cards that need it say so instead of drawing zeros.

import type { UsageStats } from '@agentbox/usage-view';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { DashActivity } from '@/lib/dashboard-view';
import { hubRpc } from '@/lib/orpc-client';

const REFRESH_MS = 60_000;

export interface Loaded<T> {
  data: T | null;
  error: string | null;
}

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const fail = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function useDashboardData(): {
  stats: Loaded<UsageStats>;
  activity: Loaded<DashActivity[]>;
  /** When the activity was read: the lanes' "now". */
  readAt: number;
} {
  const [stats, setStats] = useState<Loaded<UsageStats>>({ data: null, error: null });
  const [activity, setActivity] = useState<Loaded<DashActivity[]>>({ data: null, error: null });
  const [readAt, setReadAt] = useState(() => Date.now());
  // Loads overlap (mount, the interval, a tab coming back); only the newest
  // one may land, and none after unmount.
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    const tz = browserZone();
    const [s, a] = await Promise.allSettled([
      hubRpc.usage.stats({ range: '7d', since: '7d', tz }),
      // 48 h back so the lanes know the state the 12 h window opens in.
      hubRpc.activity.list({ since: '48h', order: 'desc', limit: '2000' }),
    ]);
    if (mine !== seq.current) return;
    setStats(
      s.status === 'fulfilled'
        ? { data: s.value as unknown as UsageStats, error: null }
        : (prev) => ({ data: prev.data, error: fail(s.reason) }),
    );
    setActivity(
      a.status === 'fulfilled'
        ? { data: a.value.events, error: null }
        : (prev) => ({ data: prev.data, error: fail(a.reason) }),
    );
    setReadAt(Date.now());
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
      seq.current++;
    };
  }, [load]);

  return { stats, activity, readAt };
}
