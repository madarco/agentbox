import { cache } from 'react';
import { db } from '@/lib/share/store';
import { loadLabRuns, loadRollup } from './store';
import { benchView, benchWindow, labWindow, type BenchSource, type BenchView } from './view';

/**
 * One page's view: user data from the last closed days (none on /bench/lab),
 * lab runs from the 30 days ending yesterday (none on /bench/users). Null
 * without a database.
 */
export const loadBench = cache(async (source: BenchSource = 'all'): Promise<BenchView | null> => {
  const sql = db();
  if (!sql) return null;
  const now = Date.now();
  const w = benchWindow(now);
  const lw = labWindow(now);
  const [rows, lab] = await Promise.all([
    source === 'lab' ? [] : loadRollup(sql, w.sinceDay, w.untilDay),
    source === 'users' ? [] : loadLabRuns(sql, lw.sinceDay, lw.untilDay),
  ]);
  return benchView(rows, w, { source, lab, labWindow: lw });
});
