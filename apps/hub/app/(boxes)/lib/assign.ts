// Reassigning a box: making it another member's. It runs as a job of steps so a
// later phase adds what moves with the owner (their subscription, git identity,
// skills) as one more step: `registerAssignStep({ name, check?, run })` plus a
// test. Every step's `check` runs before any step does.
//
// While a reassign runs, nobody attaches (`boxReassigning`), so the new owner
// never types into a box still set up for the old one. Jobs live in memory: a
// hub restart forgets the record of a finished one, never the new owner, which
// the first step has already written.
import { randomUUID } from 'node:crypto';
import type { BoxRecord, TenantScope } from '@agentbox/core';
import type { BoxRegistration } from '@agentbox/relay';
import type { AssignBoxInput, AssignBoxResult, AssignCaller, AssignJobView } from './backend-types';

/** What a step knows about the reassign it is part of. */
export interface AssignStepContext {
  boxId: string;
  tenant: TenantScope;
  /** This hub's record of the box, when it has one (it may only know its registration). */
  record?: BoxRecord;
  registration?: BoxRegistration;
  /** The previous owner; absent when the box had none. */
  from?: string;
  to: string;
  /** Who reassigned it; null for an operator key. */
  by: string | null;
  jobId: string;
}

/** What the steps reach the hub through. */
export interface AssignDeps {
  getRegistration(boxId: string): Promise<BoxRegistration | undefined>;
  putRegistration(reg: BoxRegistration): Promise<void>;
  getRecord(boxId: string): Promise<BoxRecord | undefined>;
  setRecordOwner(boxId: string, userId: string): Promise<void>;
  recordAssigned(ctx: AssignStepContext): Promise<void>;
  notify(): void;
  /**
   * Detach every terminal client of the box's tmux server; how many it
   * detached, or null when the box is not running (nothing to detach).
   */
  detachClients(record: BoxRecord): Promise<number | null>;
  /**
   * Run `argv` in the box as its user; null when the box is not running.
   * Optional: a step that needs it says so when it is missing.
   */
  execInBox?(
    record: BoxRecord,
    argv: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string } | null>;
  isMember(userId: string, organizationId: string): Promise<boolean>;
  now?(): number;
}

export interface AssignStep {
  name: string;
  /**
   * Whether the reassign may go ahead, asked of every step before any step
   * runs (so before the owner changes). A string, or a throw, stops the
   * reassign with that message and nothing changed.
   */
  check?(ctx: AssignStepContext, deps: AssignDeps): Promise<string | null | void>;
  /** A note for the job's step row (what it did, or why it did nothing). */
  run(ctx: AssignStepContext, deps: AssignDeps): Promise<string | void>;
}

const STEPS: AssignStep[] = [];

/** Add a step to every reassign from now on, after the ones already there. */
export function registerAssignStep(step: AssignStep): void {
  if (STEPS.some((s) => s.name === step.name)) throw new Error(`assign step ${step.name} twice`);
  STEPS.push(step);
}

export function assignSteps(): readonly AssignStep[] {
  return STEPS;
}

// ── the built-in steps, in order ──

registerAssignStep({
  name: 'owner',
  async run(ctx, deps) {
    // Both copies: the registration is what payloads and re-registrations read,
    // the record is what this hub rebuilds a registration from.
    if (ctx.registration) {
      await deps.putRegistration({ ...ctx.registration, ownerUserId: ctx.to });
    }
    if (ctx.record) await deps.setRecordOwner(ctx.boxId, ctx.to);
    if (!ctx.registration && !ctx.record) throw new Error(`box ${ctx.boxId} has no record here`);
  },
});

registerAssignStep({
  name: 'activity',
  async run(ctx, deps) {
    await deps.recordAssigned(ctx);
  },
});

registerAssignStep({
  name: 'notify',
  run(_ctx, deps) {
    deps.notify();
    return Promise.resolve();
  },
});

registerAssignStep({
  name: 'detach',
  async run(ctx, deps) {
    if (!ctx.record) return 'this hub has no record of the box, so its terminals were left open';
    // The owner has changed already: a box that is not running, or a
    // terminal the hub cannot reach, is worth a note, not a failed reassign.
    try {
      const n = await deps.detachClients(ctx.record);
      if (n === null) return 'the box is not running, so nobody is attached';
      return n === 0 ? 'no terminal was attached' : `detached ${String(n)} terminal(s)`;
    } catch (err) {
      return `could not reach the box's terminals: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});

// ── the jobs ──

interface Job extends AssignJobView {
  done: Promise<void>;
}

const sameJob = (j: Job): AssignJobView => {
  const view: AssignJobView & { done?: Promise<void> } = {
    ...j,
    steps: j.steps.map((s) => ({ ...s })),
  };
  delete view.done;
  return view;
};

export function createAssignBackend(deps: AssignDeps) {
  const jobs = new Map<string, Job>();
  // Boxes a reassign is being set up for, before its job exists: claimed
  // before the first await, so two reassigns sent at once cannot both run.
  const claimed = new Set<string>();
  const now = (): number => (deps.now ? deps.now() : Date.now());
  const iso = (): string => new Date(now()).toISOString();

  async function runSteps(job: Job, ctx: AssignStepContext): Promise<void> {
    // Every check first: one that refuses stops the reassign before the owner
    // (the first step) changes.
    for (const step of STEPS) {
      if (!step.check) continue;
      const t0 = now();
      let refusal: string | null | void;
      try {
        refusal = await step.check(ctx, deps);
      } catch (err) {
        refusal = err instanceof Error ? err.message : String(err);
      }
      if (refusal) {
        job.steps.push({ name: `${step.name} (check)`, ok: false, ms: now() - t0, note: refusal });
        job.status = 'failed';
        job.error = `${step.name}: ${refusal}`;
        job.finishedAt = iso();
        return;
      }
    }
    for (const step of STEPS) {
      const t0 = now();
      try {
        const note = await step.run(ctx, deps);
        job.steps.push({ name: step.name, ok: true, ms: now() - t0, ...(note ? { note } : {}) });
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        job.steps.push({ name: step.name, ok: false, ms: now() - t0, note: error });
        job.status = 'failed';
        job.error = `${step.name}: ${error}`;
        job.finishedAt = iso();
        return;
      }
    }
    job.status = 'done';
    job.finishedAt = iso();
  }

  return {
    async assignBox(
      boxId: string,
      input: AssignBoxInput,
      caller: AssignCaller,
    ): Promise<AssignBoxResult> {
      const to = input.userId?.trim() || caller.userId;
      if (!to) {
        return {
          ok: false,
          code: 'invalid_request',
          error:
            'this caller is not a person (an API key or hub token): name the member to assign the box to',
        };
      }
      if (jobs.get(boxId)?.status === 'running' || claimed.has(boxId)) {
        return { ok: false, code: 'reassigning', error: `box ${boxId} is being reassigned` };
      }
      claimed.add(boxId);
      try {
        return await start(boxId, to, caller);
      } finally {
        claimed.delete(boxId);
      }
    },

    assignStatus(boxId: string): AssignJobView | null {
      const job = jobs.get(boxId);
      return job ? sameJob(job) : null;
    },

    boxReassigning(boxId: string): boolean {
      return claimed.has(boxId) || jobs.get(boxId)?.status === 'running';
    },

    /** Tests: wait for a box's reassign to finish. */
    async settled(boxId: string): Promise<void> {
      await jobs.get(boxId)?.done;
    },
  };

  async function start(boxId: string, to: string, caller: AssignCaller): Promise<AssignBoxResult> {
    if (to !== caller.userId && !(await deps.isMember(to, caller.tenant.organizationId))) {
      return {
        ok: false,
        code: 'invalid_request',
        error: `${to} is not a member of this organization: a box can only be assigned to a member`,
      };
    }
    const [registration, record] = await Promise.all([
      deps.getRegistration(boxId).catch(() => undefined),
      deps.getRecord(boxId).catch(() => undefined),
    ]);
    if (!registration && !record) {
      return { ok: false, code: 'not_found', error: `box ${boxId} not found` };
    }
    const from = registration?.ownerUserId ?? record?.ownerUserId;
    const jobId = `assign-${randomUUID()}`;
    const base = {
      jobId,
      boxId,
      to,
      ...(from ? { from } : {}),
      ...(caller.userId ? { by: caller.userId } : {}),
      startedAt: iso(),
      steps: [],
    };
    if (from === to) {
      const job: Job = {
        ...base,
        status: 'done',
        finishedAt: iso(),
        steps: [{ name: 'owner', ok: true, ms: 0, note: 'already the owner' }],
        done: Promise.resolve(),
      };
      jobs.set(boxId, job);
      return { ok: true, job: sameJob(job) };
    }
    const job: Job = { ...base, status: 'running', done: Promise.resolve() };
    const ctx: AssignStepContext = {
      boxId,
      tenant: caller.tenant,
      ...(record ? { record } : {}),
      ...(registration ? { registration } : {}),
      ...(from ? { from } : {}),
      to,
      by: caller.userId,
      jobId,
    };
    jobs.set(boxId, job);
    job.done = runSteps(job, ctx);
    return { ok: true, job: sameJob(job) };
  }
}
