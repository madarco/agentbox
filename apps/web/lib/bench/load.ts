import { cache } from 'react';
import { db } from '@/lib/share/store';
import { loadRollup } from './store';
import { benchView, benchWindow, type BenchView } from './view';

/** The page's view of the last closed days; null without a database. */
export const loadBench = cache(async (): Promise<BenchView | null> => {
  const sql = db();
  if (!sql) return null;
  const w = benchWindow(Date.now());
  return benchView(await loadRollup(sql, w.sinceDay, w.untilDay), w);
});
