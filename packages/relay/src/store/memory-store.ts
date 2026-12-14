import {
  DEFAULT_TENANT_SCOPE,
  explicitTenant,
  organizationOf,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { BoxRegistry, EventBuffer } from '../registry.js';
import { BoxStatusStore } from '../status-store.js';
import type { BoxStatusSnapshot } from '../status-store.js';
import type { BoxRegistration, GitRpcResult, RelayEvent } from '../types.js';
import { RELAY_EVENT_RING_SIZE } from '../types.js';
import type { CreateJobResult, CreateJobRow, PromptRow, Store, UnownedAssigned } from './store.js';

export interface MemoryStoreParts {
  registry?: BoxRegistry;
  events?: EventBuffer;
  statusStore?: BoxStatusStore;
}

/**
 * In-memory {@link Store} — the laptop loopback relay default and the test
 * default. It wraps the original `BoxRegistry` / `EventBuffer` /
 * `BoxStatusStore` instances verbatim, so it is behaviorally identical to the
 * pre-seam relay (status still persists to `~/.agentbox/boxes/<id>/status.json`
 * via `BoxStatusStore.set`). The wrapped instances are exposed so the relay
 * handle can keep handing them to the autopause / queue loops and the unit
 * tests, which read them synchronously.
 */
export class MemoryStore implements Store {
  readonly registry: BoxRegistry;
  readonly events: EventBuffer;
  readonly statusStore: BoxStatusStore;
  private readonly prompts = new Map<string, PromptRow>();
  private readonly createJobs = new Map<string, CreateJobRow>();
  /**
   * The organization and team of each row, keyed by table and row id. The wrapped
   * registry, ring and status store are shared with the relay's loops and stay
   * tenant-blind; a row with no entry belongs to the default organization
   * (it was written straight into one of them).
   */
  private readonly orgs = new Map<string, TenantScope>();
  /** Events of a non-default organization, by event id. */
  private readonly eventOrgs = new Map<number, string>();

  constructor(parts: MemoryStoreParts = {}) {
    this.registry = parts.registry ?? new BoxRegistry();
    this.events = parts.events ?? new EventBuffer();
    this.statusStore = parts.statusStore ?? new BoxStatusStore();
  }

  /**
   * Stamp a new row; an existing one keeps its organization, as the SQL
   * upserts do. Only a non-default organization takes an entry, so a laptop
   * relay (one organization) never grows the map.
   */
  private stamp(table: string, id: string | number, scope: TenantScope): void {
    const key = `${table}:${String(id)}`;
    if (this.orgs.has(key) || this.has(table, id)) return;
    if (explicitTenant(scope)) {
      this.orgs.set(key, scope);
    }
  }

  /** Whether the row exists already (then it keeps the default organization). */
  private has(table: string, id: string | number): boolean {
    const key = String(id);
    if (table === 'boxes') return this.registry.get(key) !== undefined;
    if (table === 'box_status') return this.statusStore.get(key) !== undefined;
    if (table === 'prompts') return this.prompts.has(key);
    if (table === 'create_jobs') return this.createJobs.has(key);
    return false;
  }

  private sees(table: string, id: string | number, filter: TenantFilter): boolean {
    const org = organizationOf(filter);
    if (org === null) return true;
    const scope = this.orgs.get(`${table}:${String(id)}`) ?? DEFAULT_TENANT_SCOPE;
    return scope.organizationId === org;
  }

  private unstamp(table: string, id: string | number): void {
    this.orgs.delete(`${table}:${String(id)}`);
  }

  registerBox(reg: BoxRegistration, scope: TenantScope = DEFAULT_TENANT_SCOPE): Promise<void> {
    this.stamp('boxes', reg.boxId, scope);
    this.registry.register(reg);
    return Promise.resolve();
  }

  getBox(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxRegistration | undefined> {
    return Promise.resolve(
      this.sees('boxes', boxId, filter) ? this.registry.get(boxId) : undefined,
    );
  }

  authenticateBox(
    token: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxRegistration | null> {
    const reg = this.registry.authenticate(token);
    return Promise.resolve(reg && this.sees('boxes', reg.boxId, filter) ? reg : null);
  }

  listBoxes(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<BoxRegistration[]> {
    return Promise.resolve(this.registry.list().filter((r) => this.sees('boxes', r.boxId, filter)));
  }

  forgetBox(boxId: string, filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<boolean> {
    if (!this.sees('boxes', boxId, filter)) return Promise.resolve(false);
    this.unstamp('boxes', boxId);
    return Promise.resolve(this.registry.forget(boxId));
  }

  boxTenant(boxId: string): Promise<TenantScope | undefined> {
    if (!this.registry.get(boxId)) return Promise.resolve(undefined);
    return Promise.resolve(this.orgs.get(`boxes:${boxId}`) ?? DEFAULT_TENANT_SCOPE);
  }

  assignUnowned(userId: string): Promise<UnownedAssigned> {
    let boxes = 0;
    for (const reg of this.registry.list()) {
      if (reg.ownerUserId) continue;
      this.registry.register({ ...reg, ownerUserId: userId });
      boxes++;
    }
    let jobs = 0;
    for (const [id, job] of this.createJobs) {
      if (job.ownerUserId) continue;
      this.createJobs.set(id, { ...job, ownerUserId: userId });
      jobs++;
    }
    let prompts = 0;
    for (const [id, row] of this.prompts) {
      if (row.ownerUserId) continue;
      this.prompts.set(id, { ...row, ownerUserId: userId });
      prompts++;
    }
    return Promise.resolve({ boxes, jobs, prompts });
  }

  countBoxes(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<number> {
    if (organizationOf(filter) === null) return Promise.resolve(this.registry.size());
    return this.listBoxes(filter).then((l) => l.length);
  }

  appendEvent(
    input: Omit<RelayEvent, 'id' | 'receivedAt'>,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<RelayEvent> {
    const ev = this.events.append(input);
    if (scope.organizationId !== DEFAULT_TENANT_SCOPE.organizationId) {
      this.eventOrgs.set(ev.id, scope.organizationId);
    }
    // The ring drops old events on its own; drop their stamps with them.
    if (this.eventOrgs.size > RELAY_EVENT_RING_SIZE) {
      for (const id of this.eventOrgs.keys()) {
        if (id <= ev.id - RELAY_EVENT_RING_SIZE) this.eventOrgs.delete(id);
      }
    }
    return Promise.resolve(ev);
  }

  listEvents(
    since: number,
    boxId?: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<RelayEvent[]> {
    return Promise.resolve(
      this.events.since(since, boxId).filter((e) => {
        const org = organizationOf(filter);
        return (
          org === null || (this.eventOrgs.get(e.id) ?? DEFAULT_TENANT_SCOPE.organizationId) === org
        );
      }),
    );
  }

  countEvents(filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<number> {
    if (organizationOf(filter) === null) return Promise.resolve(this.events.size());
    return this.listEvents(0, undefined, filter).then((l) => l.length);
  }

  setStatus(
    boxId: string,
    name: string,
    projectIndex: number | undefined,
    status: BoxStatusSnapshot,
    scope: TenantScope = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    this.stamp('box_status', boxId, scope);
    return this.statusStore.set(boxId, name, projectIndex, status);
  }

  getStatus(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<BoxStatusSnapshot | undefined> {
    return Promise.resolve(
      this.sees('box_status', boxId, filter) ? this.statusStore.get(boxId) : undefined,
    );
  }

  deleteStatus(boxId: string, filter: TenantFilter = DEFAULT_TENANT_SCOPE): Promise<void> {
    if (this.sees('box_status', boxId, filter)) {
      this.unstamp('box_status', boxId);
      this.statusStore.delete(boxId);
    }
    return Promise.resolve();
  }

  listStatuses(
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<Array<{ boxId: string; status: BoxStatusSnapshot }>> {
    return Promise.resolve(
      this.statusStore.list().filter((s) => this.sees('box_status', s.boxId, filter)),
    );
  }

  createPrompt(row: PromptRow, scope: TenantScope = DEFAULT_TENANT_SCOPE): Promise<void> {
    this.stamp('prompts', row.id, scope);
    this.prompts.set(row.id, { ...row });
    return Promise.resolve();
  }

  /** The stored prompt row when `filter` may see it. */
  private prompt(promptId: string, filter: TenantFilter): PromptRow | undefined {
    return this.sees('prompts', promptId, filter) ? this.prompts.get(promptId) : undefined;
  }

  getPrompt(
    promptId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<PromptRow | null> {
    const row = this.prompt(promptId, filter);
    return Promise.resolve(row ? { ...row } : null);
  }

  answerPrompt(
    promptId: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<boolean> {
    const row = this.prompt(promptId, filter);
    if (!row || row.status !== 'pending') return Promise.resolve(false);
    row.status = 'answered';
    row.answer = answer;
    row.cancelled = cancelled;
    return Promise.resolve(true);
  }

  listPendingPrompts(
    boxId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<PromptRow[]> {
    const out: PromptRow[] = [];
    for (const row of this.prompts.values()) {
      if (row.boxId === boxId && row.status === 'pending' && this.sees('prompts', row.id, filter)) {
        out.push({ ...row });
      }
    }
    return Promise.resolve(out);
  }

  setPromptResult(
    promptId: string,
    result: GitRpcResult,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const row = this.prompt(promptId, filter);
    if (row) row.result = result;
    return Promise.resolve();
  }

  enqueueCreateJob(job: CreateJobRow, scope: TenantScope = DEFAULT_TENANT_SCOPE): Promise<void> {
    this.stamp('create_jobs', job.id, scope);
    this.createJobs.set(job.id, { ...job, tenant: scope });
    return Promise.resolve();
  }

  private job(id: string, filter: TenantFilter): CreateJobRow | undefined {
    return this.sees('create_jobs', id, filter) ? this.createJobs.get(id) : undefined;
  }

  getCreateJob(
    id: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow | null> {
    const job = this.job(id, filter);
    return Promise.resolve(job ? { ...job } : null);
  }

  listCreateJobs(
    opts?: {
      limit?: number;
      status?: Array<CreateJobRow['status']>;
    },
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow[]> {
    const wanted = opts?.status;
    const rows = [...this.createJobs.values()]
      .filter((j) => !wanted || wanted.includes(j.status))
      .filter((j) => this.sees('create_jobs', j.id, filter))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((j) => ({ ...j }));
    return Promise.resolve(opts?.limit ? rows.slice(0, opts.limit) : rows);
  }

  claimNextCreateJob(
    workerId: string,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<CreateJobRow | null> {
    // Oldest queued first; single-process so no real concurrency to guard.
    const queued = [...this.createJobs.values()]
      .filter((j) => j.status === 'queued' && this.sees('create_jobs', j.id, filter))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const job = queued[0];
    if (!job) return Promise.resolve(null);
    job.status = 'running';
    job.claimedBy = workerId;
    job.startedAt = new Date().toISOString();
    return Promise.resolve({ ...job });
  }

  completeCreateJob(
    id: string,
    status: 'done' | 'failed',
    result: CreateJobResult,
    filter: TenantFilter = DEFAULT_TENANT_SCOPE,
  ): Promise<void> {
    const job = this.job(id, filter);
    if (job) {
      job.status = status;
      job.result = result;
      job.finishedAt = new Date().toISOString();
    }
    return Promise.resolve();
  }
}
