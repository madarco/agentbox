'use client';

// /performance: boot time, agent throughput and per-box resources
// (docs/sandbox-benchmark-plan.md, Phase 4). `?box=<id>` picks the timeline's box.

import { Suspense } from 'react';
import { PerformanceView } from './performance-view';

// useSearchParams needs a Suspense boundary for the static build.
export default function PerformancePage() {
  return (
    <Suspense fallback={null}>
      <PerformanceView />
    </Suspense>
  );
}
