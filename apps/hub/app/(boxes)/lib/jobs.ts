// The create jobs: the local file queue's and, on a control box, the Store's.
import { ownsQueueJob } from './box-scope';
import { DEFAULT_TENANT_SCOPE, ownerStampOf } from '@agentbox/core';
import {
  cancelQueueJob,
  loadQueue,
  queueLogPath,
  readJob,
  writeQueueLoginCode,
} from '@agentbox/relay';
import type { HubBackend, JobListItem } from '../../../lib/boxes/backend-types';
import type { BoxBackendDeps } from './box-access';
import { createJobTiming, queueJobTiming } from './job-timing';

export function createJobsBackend({
  handle,
}: Pick<BoxBackendDeps, 'handle'>): Pick<
  HubBackend,
  'getJob' | 'listJobs' | 'submitLoginCode' | 'cancelJob'
> {
  return {
    async getJob(id, filter = DEFAULT_TENANT_SCOPE) {
      const job = await readJob(id);
      if (job && !ownsQueueJob(job, filter)) return null;
      if (!job) {
        // Not a local queue manifest — it may be a control-plane create job (the
        // path a control box takes, where there is no host checkout to build
        // from). Same shape, so the UI's poll + log stream work unchanged.
        const cp = await handle.store.getCreateJob?.(id, filter).catch(() => null);
        if (!cp) return null;
        return {
          id: cp.id,
          status: cp.status,
          logPath: queueLogPath(cp.id),
          boxId: cp.result?.boxId,
          // A failed control-plane create carries its reason in result.error —
          // surface it so the CLI create path reports the failure faithfully.
          error: cp.result?.error,
          // What it did differently from what was asked (a default checkpoint the
          // hub does not have, …), for the requester to print.
          ...(cp.result?.warnings?.length ? { warnings: cp.result.warnings } : {}),
          provider: cp.request.provider,
          name: cp.request.name,
          agent: cp.request.agent,
          createdAt: cp.createdAt,
          ...ownerStampOf(cp),
          ...createJobTiming(cp),
        };
      }
      // Surface the worker-written login sub-state (the inbound code rides a
      // separate file, never the manifest).
      const login = job.login
        ? {
            required: job.login.required,
            phase: job.login.phase,
            url: job.login.url,
            error: job.login.error,
            lastError: job.login.lastError,
          }
        : undefined;
      return {
        id: job.id,
        status: job.status,
        logPath: job.logPath,
        boxId: job.boxId,
        login,
        // `reason` is the failure message the worker writes on a failed job.
        error: job.status === 'failed' ? job.reason : undefined,
        provider: job.providerName,
        name: job.boxName || undefined,
        agent: job.noAgent ? 'none' : job.agent,
        createdAt: job.createdAt,
        ...ownerStampOf(job.createOpts),
        ...queueJobTiming(job),
      };
    },
    async listJobs(filter = DEFAULT_TENANT_SCOPE) {
      // The unified job view: local file-queue create jobs + (on a control box)
      // the control-plane create queue. Prepare (bake) jobs are excluded — they
      // produce an artifact, not a box. Newest first.
      const [local, cp] = await Promise.all([
        loadQueue(),
        handle.store.listCreateJobs?.({ limit: 100 }, filter).catch(() => []) ??
          Promise.resolve([]),
      ]);
      const items: JobListItem[] = [];
      for (const j of local) {
        if (j.kind === 'prepare' || !ownsQueueJob(j, filter)) continue;
        items.push({
          id: j.id,
          status: j.status,
          boxId: j.boxId,
          error: j.status === 'failed' ? j.reason : undefined,
          provider: j.providerName,
          name: j.boxName || undefined,
          agent: j.noAgent ? 'none' : j.agent,
          createdAt: j.createdAt,
          ...ownerStampOf(j.createOpts),
          ...queueJobTiming(j),
        });
      }
      for (const j of cp) {
        items.push({
          id: j.id,
          status: j.status,
          boxId: j.result?.boxId,
          error: j.result?.error,
          ...(j.result?.warnings?.length ? { warnings: j.result.warnings } : {}),
          provider: j.request.provider,
          name: j.request.name,
          agent: j.request.agent,
          createdAt: j.createdAt,
          ...ownerStampOf(j),
          ...createJobTiming(j),
        });
      }
      items.sort((a, b) => ((a.createdAt ?? '') < (b.createdAt ?? '') ? 1 : -1));
      return items;
    },
    async cancelJob(id, filter = DEFAULT_TENANT_SCOPE) {
      const found = await readJob(id);
      if (!found || !ownsQueueJob(found, filter) || found.kind === 'prepare') {
        const cp = await handle.store.getCreateJob?.(id, filter).catch(() => null);
        if (cp) {
          return {
            ok: false,
            code: 'conflict',
            error: `job ${id} is a control-plane create; it cannot be cancelled yet`,
          };
        }
        return null;
      }
      const after = await cancelQueueJob(id);
      if (!after) return null;
      return { ok: true, status: after.status, ...(after.boxId ? { boxId: after.boxId } : {}) };
    },
    async submitLoginCode(id, code, filter = DEFAULT_TENANT_SCOPE) {
      const found = await readJob(id);
      const job = found && ownsQueueJob(found, filter) ? found : null;
      if (!job) {
        // A control-plane create job (visible to getJob via the Store) has no
        // in-box login-code channel — the clone-side worker seeds creds from
        // custody rather than driving an interactive browser re-login. Say that
        // distinctly from a genuinely-missing job rather than a bare "not found".
        const cp = await handle.store.getCreateJob?.(id, filter).catch(() => null);
        if (cp) {
          return {
            ok: false,
            error: `job ${id} is a control-plane create — it has no in-box login-code channel`,
          };
        }
        return { ok: false, error: `job not found: ${id}` };
      }
      // Deliver via the dedicated code file (worker reads+consumes it) — never a
      // manifest write, so it can't race the worker's `login` phase/url updates.
      await writeQueueLoginCode(id, code);
      return { ok: true };
    },
  };
}
