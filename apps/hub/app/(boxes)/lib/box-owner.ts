// Whose a box is, as the API takes and shows it.
//
// A box runs in one person's context, its owner's. Any member may create a box
// for another member (`ownerUserId` on the create), and the person who asked is
// recorded beside it (`createdByUserId`), always from the caller's own identity.
// Rows carry the two ids internally; a payload names the people instead and says
// what the caller may do (`access`), so clients do not repeat the rules.
import { apiError } from '@agentbox/hub-api';
import type { BoxOwnerStamp } from '@agentbox/core';
import { hasUsers, isMember, userNames } from '../../(iam)/lib/people';
import type { BoxAccess, UserRef } from '../../../lib/boxes/types';

/** Who is asking, as far as ownership goes. */
export interface OwnerCaller {
  /** The signed-in person or their device's; null for an operator key or a hub without users. */
  userId: string | null;
  organizationId: string;
}

/**
 * The owner stamp of a new box. `requested` is the body's `ownerUserId`;
 * `inherited` the owner of what the box is made from (a clone's source, the
 * manager that asked). Explicit wins, then inherited, then the caller.
 *
 * The one refusal: an owner who is not a member of the caller's organization.
 */
export async function resolveCreateOwner(input: {
  caller: OwnerCaller;
  requested?: string;
  inherited?: string;
}): Promise<BoxOwnerStamp> {
  const { caller } = input;
  const createdBy = caller.userId ? { createdByUserId: caller.userId } : {};
  const requested = input.requested?.trim();
  if (requested) {
    if (!hasUsers()) {
      throw apiError(
        'invalid_request',
        'this hub has no user accounts, so its boxes have no owner: leave out ownerUserId',
      );
    }
    if (requested !== caller.userId && !(await isMember(requested, caller.organizationId))) {
      throw apiError(
        'invalid_request',
        `ownerUserId ${requested} is not a member of this organization: a box can only be created for a member`,
      );
    }
    return { ownerUserId: requested, ...createdBy };
  }
  // What a box is made from may name someone outside the caller's organization
  // now (a manager record is not scoped, a source's owner may have left): the
  // box is then the caller's.
  const inherited =
    input.inherited &&
    (input.inherited === caller.userId || (await isMember(input.inherited, caller.organizationId)))
      ? input.inherited
      : undefined;
  const owner = inherited ?? caller.userId ?? undefined;
  return { ...(owner ? { ownerUserId: owner } : {}), ...createdBy };
}

/** What a payload row carries in place of the raw ids. */
export interface OwnerView {
  owner?: UserRef;
  createdBy?: UserRef;
  triggeredBy?: UserRef;
  access?: BoxAccess;
}

interface Owned {
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
}

/** `attach`/`reassign` for the caller on a row owned by `ownerUserId`. */
export function accessFor(caller: Pick<OwnerCaller, 'userId'>, ownerUserId?: string): BoxAccess {
  return {
    attach: !ownerUserId || caller.userId === null || caller.userId === ownerUserId,
    reassign: caller.userId !== null && caller.userId !== ownerUserId,
  };
}

/**
 * `rows` with `ownerUserId`/`createdByUserId` replaced by `owner`, `createdBy`
 * and (with `access`) the caller's `access`. A row and a caller that both have
 * no user come back without any of the three, so a hub without users answers
 * exactly what it did before owners.
 */
export async function withOwnerViews<T extends Owned>(
  rows: readonly T[],
  caller: Pick<OwnerCaller, 'userId'>,
  opts: { access?: boolean } = {},
): Promise<Array<Omit<T, keyof Owned> & OwnerView>> {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.ownerUserId) ids.add(r.ownerUserId);
    if (r.createdByUserId) ids.add(r.createdByUserId);
    if (r.triggeredByUserId) ids.add(r.triggeredByUserId);
  }
  const names = ids.size > 0 ? await userNames(ids).catch(() => new Map<string, string>()) : null;
  const ref = (id: string): UserRef => ({ id, name: names?.get(id) ?? id });
  return rows.map((r) => {
    const { ownerUserId, createdByUserId, triggeredByUserId, ...rest } = r;
    const view: OwnerView = {
      ...(ownerUserId ? { owner: ref(ownerUserId) } : {}),
      ...(createdByUserId ? { createdBy: ref(createdByUserId) } : {}),
      ...(triggeredByUserId ? { triggeredBy: ref(triggeredByUserId) } : {}),
      ...(opts.access && (ownerUserId || caller.userId !== null)
        ? { access: accessFor(caller, ownerUserId) }
        : {}),
    };
    return { ...rest, ...view };
  });
}
