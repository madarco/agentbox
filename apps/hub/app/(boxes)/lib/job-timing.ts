// A create job's timing and failure category on the `/api/v1` job payloads
// (docs/sandbox-benchmark-plan.md, Phase 1): the steps the worker recorded and
// the category of its failure, for both create queues. Additive fields only.
import type { CreateJobRow, QueueJob } from '@agentbox/relay';
import type { JobTimingView } from '../../../lib/boxes/backend-types';

function view(
  startedAt: string | undefined,
  finishedAt: string | undefined,
  steps: JobTimingView['steps'],
  errorCategory: string | undefined,
): JobTimingView {
  return {
    ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}),
    ...(steps?.length ? { steps: steps.map((s) => ({ step: s.step, ms: s.ms, ok: s.ok })) } : {}),
    ...(errorCategory ? { errorCategory } : {}),
  };
}

/** A local file-queue job. */
export function queueJobTiming(job: QueueJob): JobTimingView {
  return view(
    job.startedAt,
    job.finishedAt,
    job.steps,
    job.status === 'failed' ? job.errorCategory : undefined,
  );
}

/** A control-plane create job. */
export function createJobTiming(job: CreateJobRow): JobTimingView {
  return view(
    job.startedAt,
    job.finishedAt,
    job.result?.steps,
    job.status === 'failed' ? job.result?.errorCategory : undefined,
  );
}
