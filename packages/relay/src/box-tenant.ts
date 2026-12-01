import { DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { readState } from '@agentbox/sandbox-core';
import type { Store } from './store/store.js';

// A box never moves between organizations, so an answer is kept: every box
// status heartbeat asks.
const known = new WeakMap<object, Map<string, TenantScope>>();

/**
 * The organization and team a box's rows (status, events, prompts) are stamped
 * with: those its registration was stored under. A box the store does not know,
 * or a store without the method, is the default organization's. A store that
 * fails fails the write: a row filed under the wrong organization never moves.
 */
export async function tenantOfBox(
  store: Pick<Store, 'boxTenant'>,
  boxId: string,
): Promise<TenantScope> {
  let cache = known.get(store);
  const hit = cache?.get(boxId);
  if (hit) return hit;
  const scope = await store.boxTenant?.(boxId);
  if (!scope) return DEFAULT_TENANT_SCOPE;
  if (!cache) known.set(store, (cache = new Map()));
  // A bound, not an eviction policy: a resident hub sees boxes come and go.
  if (cache.size >= 5_000) cache.clear();
  cache.set(boxId, scope);
  return scope;
}

/**
 * Whose box `boxId` is already, for a caller about to register it: its
 * registration's organization, else its record's on this machine (the default
 * one when the record names none). Undefined: nobody's yet.
 */
export async function boxOwner(
  store: Pick<Store, 'boxTenant'>,
  boxId: string,
): Promise<TenantScope | undefined> {
  const registered = await store.boxTenant?.(boxId);
  if (registered) return registered;
  const record = (await readState()).boxes.find((b) => b.id === boxId);
  return record ? (record.tenant ?? DEFAULT_TENANT_SCOPE) : undefined;
}

/** A registration by a caller whose organization is not the box's. */
export class BoxOfAnotherOrganizationError extends Error {
  constructor() {
    super('the box is registered by another organization');
    this.name = 'BoxOfAnotherOrganizationError';
  }
}

/** The `tenant` of a registration body, or undefined for an absent or malformed one. */
export function parseTenant(v: unknown): TenantScope | undefined {
  const t = v as { organizationId?: unknown; teamId?: unknown } | null | undefined;
  if (typeof t?.organizationId !== 'string' || t.organizationId.length === 0) return undefined;
  return {
    organizationId: t.organizationId,
    teamId: typeof t.teamId === 'string' && t.teamId.length > 0 ? t.teamId : null,
  };
}
