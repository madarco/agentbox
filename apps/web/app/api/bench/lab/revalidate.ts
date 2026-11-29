import { revalidatePath } from 'next/cache';
import { BENCH_PROVIDER_IDS } from '@agentbox/usage-view';

/**
 * A lab run changed: rebuild the pages that read lab data, and their share
 * images. Never a `/users` page, and user posts never rebuild anything (their
 * pages change once a day).
 */
export function revalidateLab(): void {
  const pages = [
    '/bench',
    '/bench/lab',
    ...BENCH_PROVIDER_IDS.flatMap((id) => [`/bench/${id}`, `/bench/${id}/lab`]),
  ];
  for (const page of pages) revalidatePath(page);
  for (const page of ['/bench', '/bench/lab', ...BENCH_PROVIDER_IDS.map((id) => `/bench/${id}`)]) {
    revalidatePath(`${page}/opengraph-image`);
    revalidatePath(`${page}/twitter-image`);
  }
  for (const id of BENCH_PROVIDER_IDS) revalidatePath(`/bench-og/${id}/lab.png`);
}
