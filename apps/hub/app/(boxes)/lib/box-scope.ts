// Which organization a box belongs to. Box records are files on this machine
// (hub-wide), so ownership comes from the box's Store registration, which keeps
// the organization it was first registered under; a box the Store does not know
// falls back to what its record says, else to the default organization. The same
// rule holds for a create job.
import {
  ALL_ORGANIZATIONS,
  DEFAULT_ORGANIZATION_ID,
  organizationOf,
  type BoxRecord,
  type TenantFilter,
  type TenantScope,
} from '@agentbox/core';
import { readJob, type QueueJob, type RelayServerHandle } from '@agentbox/relay';
import { findBox, readState } from '@agentbox/sandbox-core';

export interface BoxScope {
  /** Of `boxes`, the ids of those that belong to `filter`'s organization. */
  visible(
    boxes: ReadonlyArray<{ id: string; tenant?: TenantScope }>,
    filter: TenantFilter,
    /** The registrations of `filter`, when the caller read them already. */
    own?: ReadonlyArray<{ boxId: string }>,
  ): Promise<Set<string>>;
  /** Whether the box (or the synthetic `job:` row) `id` belongs to `filter`'s organization. */
  owns(id: string, filter: TenantFilter): Promise<boolean>;
  /** The organization and team a box is registered under; undefined when nothing says. */
  tenantOf(id: string): Promise<TenantScope | undefined>;
}

const sameOrg = (tenant: TenantScope | undefined, org: string): boolean =>
  (tenant?.organizationId ?? DEFAULT_ORGANIZATION_ID) === org;

/** Whether a record's own organization is `scope`'s. */
export function sameOrganization(tenant: TenantScope | undefined, scope: TenantScope): boolean {
  return sameOrg(tenant, scope.organizationId);
}

/** Whether a file-queue job may be seen: a bake is the hub's, a create its requester's. */
export function ownsQueueJob(
  job: Pick<QueueJob, 'kind' | 'createOpts'>,
  filter: TenantFilter,
): boolean {
  const org = organizationOf(filter);
  return org === null || job.kind === 'prepare' || sameOrg(job.createOpts?.tenant, org);
}

export function createBoxScope(deps: {
  store: Pick<RelayServerHandle['store'], 'listBoxes' | 'boxTenant'>;
  /**
   * This machine's record of the box a ref (id, name or unique prefix, as the
   * CLI resolves it) names; defaults to the state file.
   */
  record?: (ref: string) => Promise<Pick<BoxRecord, 'id' | 'tenant'> | undefined>;
}): BoxScope {
  const { store } = deps;
  const record =
    deps.record ??
    (async (ref) => {
      const found = findBox(ref, await readState());
      return found.kind === 'ok' ? found.box : undefined;
    });
  const registered = async (id: string): Promise<TenantScope | undefined> => store.boxTenant?.(id);

  async function tenantOf(id: string): Promise<TenantScope | undefined> {
    const tenant = await registered(id);
    if (tenant) return tenant;
    const rec = await record(id).catch(() => undefined);
    if (!rec) return undefined;
    return (rec.id === id ? undefined : await registered(rec.id)) ?? rec.tenant;
  }

  return {
    tenantOf,

    async visible(boxes, filter, registrations) {
      const org = organizationOf(filter);
      if (org === null) return new Set(boxes.map((b) => b.id));
      const [own, all] = await Promise.all([
        registrations ?? store.listBoxes(filter).catch(() => []),
        store.listBoxes(ALL_ORGANIZATIONS).catch(() => []),
      ]);
      const ownIds = new Set(own.map((r) => r.boxId));
      const known = new Set(all.map((r) => r.boxId));
      return new Set(
        boxes
          .filter((b) => ownIds.has(b.id) || (!known.has(b.id) && sameOrg(b.tenant, org)))
          .map((b) => b.id),
      );
    },

    async owns(id, filter) {
      const org = organizationOf(filter);
      if (org === null) return true;
      if (id.startsWith('job:')) {
        const job = await readJob(id.slice('job:'.length)).catch(() => null);
        // Already dismissed: nothing is left to keep from anyone.
        return job ? ownsQueueJob(job, filter) : true;
      }
      try {
        return sameOrg(await tenantOf(id), org);
      } catch {
        // The store cannot answer. A record here names any other organization
        // it was created for; a box known only by its registration is nobody's.
        const rec = await record(id).catch(() => undefined);
        return rec ? sameOrg(rec.tenant, org) : false;
      }
    },
  };
}
