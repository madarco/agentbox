import { ALL_ORGANIZATIONS, type TenantFilter, type TenantScope } from '@agentbox/core';
import type { BoxRegistry, EventBuffer } from '../registry.js';
import type { BoxStatusSnapshot, BoxStatusStore } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, RelayEvent } from '../types.js';
import type { CreateJobResult, CreateJobRow, PromptRow, Store, UnownedAssigned } from './store.js';

export interface WriteThroughParts {
  registry: BoxRegistry;
  events: EventBuffer;
  statusStore: BoxStatusStore;
}

/** A durable store that also exposes the optional retention sweeps. */
interface StoreWithStatuses extends Store {
  prunePrompts?(beforeIso: string, filter?: TenantFilter): Promise<number>;
  pruneCreateJobs?(beforeIso: string, filter?: TenantFilter): Promise<number>;
}

/**
 * Wraps a durable {@link Store} (SQLite / Postgres) and mirrors every mutating
 * call into the in-process `BoxRegistry` / `EventBuffer` / `BoxStatusStore` the
 * relay handle exposes.
 *
 * Why this exists: the daemon's background loops (autopause, cloud-keepalive,
 * queue) and the hub backend read those concrete instances *synchronously*, not
 * the async `Store`. On the laptop that is fine — `MemoryStore` IS those
 * instances. But a control box injects a durable store, and without this wrapper
 * the handlers would write to SQLite while the instances stay empty, so
 * cloud-keepalive would never see a box and the hub UI would show no status.
 *
 * The durable store stays the source of truth (it survives restarts); the
 * in-memory instances are a within-process cache kept in lock-step by
 * write-through + a one-time {@link hydrate} on boot. The control box runs a
 * single hub process (SQLite single-writer, per phase 1), so no other writer can
 * make the mirror stale. Reads are pure delegation to the durable store.
 */
export class WriteThroughStore implements Store {
  private readonly inner: StoreWithStatuses;
  private readonly registry: BoxRegistry;
  private readonly events: EventBuffer;
  private readonly statusStore: BoxStatusStore;

  constructor(inner: Store, parts: WriteThroughParts) {
    this.inner = inner;
    this.registry = parts.registry;
    this.events = parts.events;
    this.statusStore = parts.statusStore;
  }

  /**
   * Load the durable store's boxes + statuses into the in-memory instances, once
   * at boot, so the loops start against a populated registry after a restart.
   * Events are a ring buffer (ephemeral) and are not hydrated. The mirror is the
   * relay's own and tenant-blind, so it holds every organization's boxes.
   */
  async hydrate(): Promise<void> {
    for (const reg of await this.inner.listBoxes(ALL_ORGANIZATIONS)) this.registry.register(reg);
    for (const { boxId, status } of await this.inner.listStatuses(ALL_ORGANIZATIONS)) {
      const reg = this.registry.get(boxId);
      await this.statusStore.set(boxId, reg?.name ?? boxId, reg?.projectIndex, status);
    }
  }

  migrate(): Promise<void> {
    return this.inner.migrate?.() ?? Promise.resolve();
  }

  // --- boxes ---

  async registerBox(reg: BoxRegistration, scope?: TenantScope): Promise<void> {
    await this.inner.registerBox(reg, scope);
    this.registry.register(reg);
  }

  getBox(boxId: string, filter?: TenantFilter): Promise<BoxRegistration | undefined> {
    return this.inner.getBox(boxId, filter);
  }

  authenticateBox(token: string, filter?: TenantFilter): Promise<BoxRegistration | null> {
    return this.inner.authenticateBox(token, filter);
  }

  listBoxes(filter?: TenantFilter): Promise<BoxRegistration[]> {
    return this.inner.listBoxes(filter);
  }

  async forgetBox(boxId: string, filter?: TenantFilter): Promise<boolean> {
    const existed = await this.inner.forgetBox(boxId, filter);
    // The mirror is tenant-blind and follows the durable store: it drops the
    // box once no organization holds it there, whether this call deleted it or
    // another process (the hub and the relay share the file) already had. A box
    // the filter could not see stays, or a hydrate would disagree with it.
    if ((await this.inner.getBox(boxId, ALL_ORGANIZATIONS)) === undefined) {
      this.registry.forget(boxId);
    }
    return existed;
  }

  async boxTenant(boxId: string): Promise<TenantScope | undefined> {
    return this.inner.boxTenant?.(boxId);
  }

  async assignUnowned(userId: string): Promise<UnownedAssigned> {
    if (!this.inner.assignUnowned) return { boxes: 0, jobs: 0, prompts: 0 };
    const done = await this.inner.assignUnowned(userId);
    // The mirror holds registrations too: refresh the ones that changed.
    for (const reg of await this.inner.listBoxes(ALL_ORGANIZATIONS)) {
      if (this.registry.get(reg.boxId)) this.registry.register(reg);
    }
    return done;
  }

  countBoxes(filter?: TenantFilter): Promise<number> {
    return this.inner.countBoxes(filter);
  }

  // --- events ---

  async appendEvent(
    input: Omit<RelayEvent, 'id' | 'receivedAt'>,
    scope?: TenantScope,
  ): Promise<RelayEvent> {
    const ev = await this.inner.appendEvent(input, scope);
    // The mirror ring keeps its own id sequence; the loops only read box/type/ts,
    // never cross-reference the durable id, so the divergence is harmless.
    this.events.append(input);
    return ev;
  }

  listEvents(since: number, boxId?: string, filter?: TenantFilter): Promise<RelayEvent[]> {
    return this.inner.listEvents(since, boxId, filter);
  }

  countEvents(filter?: TenantFilter): Promise<number> {
    return this.inner.countEvents(filter);
  }

  // --- status ---

  async setStatus(
    boxId: string,
    name: string,
    projectIndex: number | undefined,
    status: BoxStatusSnapshot,
    scope?: TenantScope,
  ): Promise<void> {
    await this.inner.setStatus(boxId, name, projectIndex, status, scope);
    await this.statusStore.set(boxId, name, projectIndex, status);
  }

  getStatus(boxId: string, filter?: TenantFilter): Promise<BoxStatusSnapshot | undefined> {
    return this.inner.getStatus(boxId, filter);
  }

  async deleteStatus(boxId: string, filter?: TenantFilter): Promise<void> {
    await this.inner.deleteStatus(boxId, filter);
    // Same rule as forgetBox: the mirror follows what the durable store holds.
    if ((await this.inner.getStatus(boxId, ALL_ORGANIZATIONS)) === undefined) {
      this.statusStore.delete(boxId);
    }
  }

  listStatuses(
    filter?: TenantFilter,
  ): Promise<Array<{ boxId: string; status: BoxStatusSnapshot }>> {
    return this.inner.listStatuses(filter);
  }

  // --- prompt mailbox (pure delegation; no in-memory mirror the loops read) ---

  createPrompt(row: PromptRow, scope?: TenantScope): Promise<void> {
    return this.inner.createPrompt(row, scope);
  }

  getPrompt(promptId: string, filter?: TenantFilter): Promise<PromptRow | null> {
    return this.inner.getPrompt(promptId, filter);
  }

  answerPrompt(
    promptId: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    filter?: TenantFilter,
  ): Promise<boolean> {
    return this.inner.answerPrompt(promptId, answer, cancelled, filter);
  }

  listPendingPrompts(boxId: string, filter?: TenantFilter): Promise<PromptRow[]> {
    return this.inner.listPendingPrompts(boxId, filter);
  }

  setPromptResult(promptId: string, result: GitRpcResult, filter?: TenantFilter): Promise<void> {
    return this.inner.setPromptResult(promptId, result, filter);
  }

  // --- box-create job queue (pure delegation) ---

  enqueueCreateJob(job: CreateJobRow, scope?: TenantScope): Promise<void> {
    if (!this.inner.enqueueCreateJob) return Promise.resolve();
    return this.inner.enqueueCreateJob(job, scope);
  }

  getCreateJob(id: string, filter?: TenantFilter): Promise<CreateJobRow | null> {
    return this.inner.getCreateJob?.(id, filter) ?? Promise.resolve(null);
  }

  listCreateJobs(
    opts?: {
      limit?: number;
      status?: Array<CreateJobRow['status']>;
    },
    filter?: TenantFilter,
  ): Promise<CreateJobRow[]> {
    return this.inner.listCreateJobs?.(opts, filter) ?? Promise.resolve([]);
  }

  claimNextCreateJob(workerId: string, filter?: TenantFilter): Promise<CreateJobRow | null> {
    return this.inner.claimNextCreateJob?.(workerId, filter) ?? Promise.resolve(null);
  }

  completeCreateJob(
    id: string,
    status: 'done' | 'failed',
    result: CreateJobResult,
    filter?: TenantFilter,
  ): Promise<void> {
    if (!this.inner.completeCreateJob) return Promise.resolve();
    return this.inner.completeCreateJob(id, status, result, filter);
  }

  // --- retention (forwarded; blocker B) ---

  prunePrompts(beforeIso: string, filter?: TenantFilter): Promise<number> {
    return this.inner.prunePrompts?.(beforeIso, filter) ?? Promise.resolve(0);
  }

  pruneCreateJobs(beforeIso: string, filter?: TenantFilter): Promise<number> {
    return this.inner.pruneCreateJobs?.(beforeIso, filter) ?? Promise.resolve(0);
  }
}
