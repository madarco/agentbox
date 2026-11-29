import { cache } from 'react';
import { db } from '@/lib/share/store';
import { loadRollup } from './store';
import { BENCH_WINDOW_DAYS, benchView, type BenchView } from './view';

/** The page's view of the last BENCH_WINDOW_DAYS complete days; null without a database. */
export const loadBench = cache(async (): Promise<BenchView | null> => {
  const sql = db();
  if (!sql) return null;
  const sinceDay = new Date(Date.now() - BENCH_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  return benchView(await loadRollup(sql, sinceDay), sinceDay);
});
