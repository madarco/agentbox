// Whose custody slots a request reads and writes, and the one-time upgrade
// that gives the old shared agent logins to the hub's first owner.
//
// The path rules live in @agentbox/core (`custody-slots.ts`); this file only
// decides the scope from the request the gate let through.
import {
  custodyAddressProblem,
  isUnslottedAgentLogin,
  UNSLOTTED_CUSTODY_SCOPE,
  type CustodySlotScope,
} from '@agentbox/core';
import { authMode } from '../../../lib/auth-config';
import type { RequestActor } from '../../../lib/request-actor';
import { requireOrg } from '../../../lib/request-scope';
import { isRoleHigherOrEqual } from '../../../lib/permissions';
import { authMarker, firstOwnerId } from '../../(iam)/lib/people';
import { custodyWriteLevel } from './custody-path';

export const CUSTODY_SLOTS_MARKER = 'custody-slots-v1';

type MigrationStore = {
  list(prefix?: string): Promise<{ path: string; sha256: string }[]>;
  get(path: string): Promise<{ entry: { sha256: string }; data: Buffer } | null>;
  put(path: string, data: Buffer): Promise<{ sha256: string }>;
  delete(path: string): Promise<boolean>;
};

export interface CustodySlotMigrationDeps {
  store: MigrationStore;
  firstOwner(): Promise<string | null>;
  marker: { done(): Promise<boolean>; mark(): Promise<void> };
  log(line: string): void;
}

/**
 * Move every agent's default login stored before person slots
 * (`agents/<agent>/<file>`) into the first owner's slot. Once per database.
 * Copy, check, then delete, so an interrupted run repeats safely. A slot entry
 * that already holds other bytes is kept and the old one left in place, named
 * in the log by hash (never by content). Named accounts are not moved: they
 * stay shared until subscriptions have owners.
 */
export async function migrateCustodySlots(deps: CustodySlotMigrationDeps): Promise<string | null> {
  if (await deps.marker.done()) return null;
  const owner = await deps.firstOwner();
  if (!owner) return null;
  let moved = 0;
  for (const entry of await deps.store.list('agents')) {
    if (!isUnslottedAgentLogin(entry.path)) continue;
    const dest = `users/${owner}/${entry.path}`;
    const found = await deps.store.get(entry.path);
    if (!found) continue;
    const existing = (await deps.store.list(dest)).find((e) => e.path === dest);
    if (existing && existing.sha256 !== found.entry.sha256) {
      deps.log(
        `custody: kept ${dest} (sha256 ${existing.sha256.slice(0, 12)}); ${entry.path} ` +
          `(sha256 ${found.entry.sha256.slice(0, 12)}) was left where it was`,
      );
      continue;
    }
    if (!existing) {
      const put = await deps.store.put(dest, found.data);
      if (put.sha256 !== found.entry.sha256) {
        throw new Error(`custody: copy of ${entry.path} did not verify`);
      }
    }
    await deps.store.delete(entry.path);
    moved++;
  }
  await deps.marker.mark();
  deps.log(
    `custody: ${String(moved)} agent login(s) from before person slots now belong to user ${owner}`,
  );
  return owner;
}

let migration: Promise<unknown> | null = null;

/** Runs {@link migrateCustodySlots} at most once per process (again after a failure). */
export function ensureCustodySlotsMigrated(log: (line: string) => void = () => {}): Promise<void> {
  const store = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store || authMode() !== 'password') return Promise.resolve();
  migration ??= migrateCustodySlots({
    store,
    firstOwner: () => firstOwnerId(),
    marker: authMarker(CUSTODY_SLOTS_MARKER),
    log,
  }).catch((err: unknown) => {
    migration = null;
    throw err;
  });
  return migration.then(() => undefined);
}

/**
 * The hub's first owner, once the old shared logins are theirs: the slot a
 * request with no person behind it reads and writes.
 */
export async function custodyFirstOwner(): Promise<string | null> {
  await ensureCustodySlotsMigrated((l) => void process.stdout.write(`agentbox-hub: ${l}\n`));
  return firstOwnerId();
}

/** The scope of a request: who it acts for, as the gate stamped it. */
export function custodySlotOf(req: Request): Promise<CustodySlotScope> {
  return custodySlotFor(requireOrg(req));
}

/** {@link custodySlotOf} from an already-resolved request scope (an oRPC context). */
export async function custodySlotFor(scope: {
  userId: string | null;
  organizationId: string;
  actor: RequestActor;
}): Promise<CustodySlotScope> {
  if (authMode() !== 'password') return UNSLOTTED_CUSTODY_SCOPE;
  if (scope.userId) return { userId: scope.userId, organizationId: scope.organizationId };
  // The API key and the hub token are the operator's; a device with no owner
  // acts as it did before devices had owners, on the first owner's slot.
  const operator = scope.actor.kind === 'api-key' || scope.actor.kind === 'hub-token';
  return {
    userId: await custodyFirstOwner(),
    organizationId: scope.organizationId,
    ...(operator ? { operator: true } : {}),
  };
}

/**
 * Why `req` may not touch the custody path `path` (as the client named it), or
 * null. A person's own login is theirs; anyone else's slot is refused even to
 * an admin, and a write outside the person scopes needs an admin.
 */
export function custodyAccessProblem(
  req: Request,
  path: string,
  slot: CustodySlotScope,
  write: boolean,
): string | null {
  const refused = custodyAddressProblem(path, slot);
  if (refused) return refused;
  if (write && custodyWriteLevel(path) === 'admin') {
    const { role } = requireOrg(req);
    if (!isRoleHigherOrEqual(role, 'admin')) {
      return 'writing this custody path needs an admin (members write their own agent logins and box keys)';
    }
  }
  return null;
}
