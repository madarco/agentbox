'use client';

// /benchmarks: the provider ranking, boot time, agent throughput and per-box
// resources (docs/sandbox-benchmark-plan.md, Phases 4 and 6b). `?box=<id>` picks
// the timeline's box.

import { Suspense } from 'react';
import { BenchmarksView } from './benchmarks-view';

// useSearchParams needs a Suspense boundary for the static build.
export default function BenchmarksPage() {
  return (
    <Suspense fallback={null}>
      <BenchmarksView />
    </Suspense>
  );
}
