// Whose custody slots a request reads and writes, and the one-time upgrade
// that gives the old shared agent logins to the hub's first owner.
//
// The path rules live in @agentbox/core (`custody-slots.ts`); this file only
// decides the scope from the request the gate let through.
import {
  custodyAddressProblem,
  custodyStoredPathProblem,
  isUnslottedAgentLogin,
  slotCustody,
  accountOwnedBy,
  findAccount,
  UNSLOTTED_CUSTODY_SCOPE,
  DEFAULT_ORGANIZATION_ID,
  type CustodySlotScope,
  type SlotCustodyStore,
} from '@agentbox/core';
import { authMode } from '../../../lib/auth-config';
import type { RequestActor } from '../../../lib/request-actor';
import { requireOrg } from '../../../lib/request-scope';
import { fail } from '../../../lib/envelope';
import { isRoleHigherOrEqual } from '../../../lib/permissions';
import { authMarker, firstOwnerId } from '../../(iam)/lib/people';
import { custodyReadLevel, custodyWriteLevel, namedAccountOf } from './custody-path';
import { tryGetMachineId } from '@agentbox/config';
import { readAccounts } from '@agentbox/sandbox-core';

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

/** Where the upgrade keeps an old shared login whose slot already holds other bytes. */
export const UNSLOTTED_SUFFIX = '.unslotted';

/**
 * Move every agent's default login stored before person slots
 * (`agents/<agent>/<file>`) into the first owner's slot. Once per database.
 * Copy, check, then delete, so an interrupted run repeats safely. A slot that
 * already holds other bytes keeps them, and the old login goes beside it as
 * `<file>.unslotted` (logged by hash, never by content), so nothing is left
 * where no request can reach it. An entry that fails is logged and left for
 * the next run: the marker is written only when every entry moved. Named
 * accounts are not moved: they stay shared until subscriptions have owners.
 *
 * Returns whether the upgrade is done (now or before).
 */
export async function migrateCustodySlots(deps: CustodySlotMigrationDeps): Promise<boolean> {
  if (await deps.marker.done()) return true;
  const owner = await deps.firstOwner();
  if (!owner) return false;
  let moved = 0;
  let failed = 0;
  for (const entry of await deps.store.list('agents')) {
    if (!isUnslottedAgentLogin(entry.path)) continue;
    try {
      const found = await deps.store.get(entry.path);
      if (!found) continue;
      let dest = `users/${owner}/${entry.path}`;
      const existing = (await deps.store.list(dest)).find((e) => e.path === dest);
      if (existing && existing.sha256 !== found.entry.sha256) {
        deps.log(
          `custody: kept ${dest} (sha256 ${existing.sha256.slice(0, 12)}); the older shared ` +
            `${entry.path} (sha256 ${found.entry.sha256.slice(0, 12)}) moves to ${dest}${UNSLOTTED_SUFFIX}`,
        );
        dest = `${dest}${UNSLOTTED_SUFFIX}`;
      }
      if (!existing || dest.endsWith(UNSLOTTED_SUFFIX)) {
        const put = await deps.store.put(dest, found.data);
        if (put.sha256 !== found.entry.sha256) {
          throw new Error(`the copy to ${dest} did not verify`);
        }
      }
      await deps.store.delete(entry.path);
      moved++;
    } catch (err) {
      failed++;
      deps.log(
        `custody: could not move ${entry.path}, retried on the next request: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (failed > 0) return false;
  await deps.marker.mark();
  deps.log(
    `custody: ${String(moved)} agent login(s) from before person slots now belong to user ${owner}`,
  );
  return true;
}

let migration: Promise<boolean> | null = null;

/**
 * Run {@link migrateCustodySlots} until it is done: once per process when it
 * succeeds, again on the next call while it is not (no owner yet, or an entry
 * failed). Never rejects: a failed upgrade must not close custody.
 */
export function ensureCustodySlotsMigrated(log: (line: string) => void = () => {}): Promise<void> {
  const store = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!store || authMode() !== 'password') return Promise.resolve();
  migration ??= migrateCustodySlots({
    store,
    firstOwner: () => firstOwnerId(),
    marker: authMarker(CUSTODY_SLOTS_MARKER),
    log,
  })
    .catch((err: unknown) => {
      log(`custody: the slot upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    })
    .then((done) => {
      if (!done) migration = null;
      return done;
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
 * an admin, and the rest needs the role its scope asks for.
 */
export function custodyAccessProblem(
  req: Request,
  path: string,
  slot: CustodySlotScope,
  write: boolean,
): string | null {
  const refused = custodyAddressProblem(path, slot);
  if (refused) return refused;
  const level = write ? custodyWriteLevel(path) : custodyReadLevel(path);
  if (level === 'admin' && !isRoleHigherOrEqual(requireOrg(req).role, 'admin')) {
    return write
      ? 'writing this custody path needs an admin (members write their own agent logins)'
      : 'reading this custody path needs an admin (project secrets and shared accounts)';
  }
  return null;
}

type HubCustody = NonNullable<typeof globalThis.__AGENTBOX_HUB_CUSTODY>;

/**
 * A named account's custody copy is its owner's: anyone else needs an admin
 * role (or an operator key). Null when allowed, or for any other path.
 */
async function namedAccountProblem(
  req: Request,
  path: string,
  slot: CustodySlotScope,
): Promise<string | null> {
  const named = namedAccountOf(path);
  if (!named || slot.operator || authMode() !== 'password') return null;
  if (isRoleHigherOrEqual(requireOrg(req).role, 'admin')) return null;
  // A copy filed under another machine (a PC's own account of that name) is
  // not this hub's row: nothing says whose it is, so it is an admin's.
  if (named.machine !== tryGetMachineId()) {
    return `${named.agent} account copies of another machine need an admin`;
  }
  const row = findAccount(await readAccounts(), named.agent, named.id);
  const firstOwner = await firstOwnerId();
  if (row && accountOwnedBy(row, slot.userId, firstOwner)) return null;
  return `${named.agent} ${named.id} is another person's account`;
}

/**
 * The store as `req`'s caller sees it, for the custody routes: `agents/...` is
 * the caller's own slot on a hub with users. Or the refusal to send back.
 */
export async function custodyForRequest(
  req: Request,
  path: string,
  write: boolean,
): Promise<HubCustody | Response> {
  const custody = globalThis.__AGENTBOX_HUB_CUSTODY;
  if (!custody) return fail('backend_unavailable', 'custody is not enabled on this hub');
  const slot = await custodySlotOf(req);
  const refused =
    custodyAccessProblem(req, path, slot, write) ?? (await namedAccountProblem(req, path, slot));
  if (refused) return fail('forbidden', refused);
  const tooLong = custodyStoredPathProblem(path, slot);
  if (tooLong) return fail('invalid_request', tooLong);
  return slotCustody(custody, slot);
}

/**
 * `store` as the hub's shared default login sees it: on a hub with users that
 * login is the first owner's (the host backup files are theirs), so its custody
 * copy is too. A hub without users stores paths as named.
 */
export function firstOwnerCustody<S extends SlotCustodyStore>(store: S): SlotCustodyStore {
  const view = async (): Promise<SlotCustodyStore> => {
    if (authMode() !== 'password') return store;
    const userId = await custodyFirstOwner();
    return slotCustody(store, { userId, organizationId: DEFAULT_ORGANIZATION_ID });
  };
  return {
    put: async (path, data) => (await view()).put(path, data),
    get: async (path) => (await view()).get(path),
    list: async (prefix) => (await view()).list(prefix),
    delete: async (path) => (await view()).delete(path),
    putStream: async (path, body, opts) => (await view()).putStream(path, body, opts),
    getStream: async (path) => (await view()).getStream(path),
  };
}
