import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { usageFixture } from '../src/fixture.js';
import { toShare } from '../src/share.js';
import { UsageView } from '../src/react.js';
import type { RangeId, UsageStats } from '../src/schema.js';
import '../src/usage.css';

// ?variant=share renders the public subset; ?theme=dark the dark palette;
// ?case=single one box at a time (no overlap), ?case=empty a window with no work.
function withCase(stats: UsageStats, c: string | null): UsageStats {
  if (c === 'single') {
    stats.hero = {
      ...stats.hero,
      speedup: 0,
      parallelHours: 0,
      agentHours: 41.3,
      wallHours: 41.3,
      peakAtOnce: 1,
    };
    stats.kpis = {
      ...stats.kpis,
      speedup: { value: 0, delta: null },
      hoursSaved: { value: 0, delta: null },
    };
    stats.daily = stats.daily.map((d) => ({
      ...d,
      peak: Math.min(d.peak, 1),
      wallHours: d.agentHours,
    }));
    stats.gantt = stats.gantt.map((g) => ({ ...g, lanes: g.lanes.slice(0, 1) }));
  }
  if (c === 'empty') {
    stats.hero = {
      ...stats.hero,
      speedup: 0,
      parallelHours: 0,
      agentHours: 0,
      wallHours: 0,
      peakAtOnce: 0,
      peakDate: null,
    };
    stats.kpis = {
      ...stats.kpis,
      speedup: { value: 0, delta: null },
      hoursSaved: { value: 0, delta: null },
    };
    stats.daily = stats.daily.map((d) => ({
      ...d,
      peak: 0,
      agentHours: 0,
      wallHours: 0,
      avgAtOnce: 0,
      byAgent: {},
      byProvider: {},
    }));
    stats.gantt = [];
    stats.ganttDays = [];
  }
  return stats;
}

function Preview(): React.ReactElement {
  const params = new URLSearchParams(window.location.search);
  const [variant, setVariant] = useState(params.get('variant') === 'share' ? 'share' : 'stats');
  const [dark, setDark] = useState(params.get('theme') === 'dark');
  const [range, setRange] = useState<RangeId>('month');
  // As the hub: a picked day's lanes arrive with the next answer, a moment later.
  const [ganttDay, setGanttDay] = useState<string | undefined>(undefined);
  const pickDay = (d: string): void => {
    setTimeout(() => setGanttDay(d), 400);
  };
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);
  const stats = withCase(usageFixture({ ganttDay }), params.get('case'));
  stats.range.id = range;
  const data = variant === 'share' ? toShare(stats, 'madarco') : stats;
  return (
    <>
      {params.get('chrome') !== '0' && (
        <div className="preview-bar">
          <button onClick={() => setVariant(variant === 'share' ? 'stats' : 'share')}>
            variant: {variant}
          </button>
          <button onClick={() => setDark(!dark)}>theme: {dark ? 'dark' : 'light'}</button>
        </div>
      )}
      <UsageView
        data={data}
        onRangeChange={variant === 'stats' ? setRange : undefined}
        onGanttDayChange={variant === 'stats' ? pickDay : undefined}
        boxHref={variant === 'stats' ? (id) => `#box-${id}` : undefined}
      />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Preview />
  </StrictMode>,
);
