// Whose a box is, as the API takes and shows it.
//
// A box runs in one person's context, its owner's. Any member may create a box
// for another member (`ownerUserId` on the create), and the person who asked is
// recorded beside it (`createdByUserId`), always from the caller's own identity.
// Rows carry the two ids internally; a payload names the people instead and says
// what the caller may do (`access`), so clients do not repeat the rules.
import { apiError } from '@agentbox/hub-api';
import type { BoxOwnerStamp } from '@agentbox/core';
import { can, type AuthzCaller } from '../../../lib/authz';
import { hasUsers, isMember, memberIdByEmail, userNames } from '../../(iam)/lib/people';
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
  /** The same member by email (`--owner a@example.com`). */
  requestedEmail?: string;
  inherited?: string;
}): Promise<BoxOwnerStamp> {
  const { caller } = input;
  const createdBy = caller.userId ? { createdByUserId: caller.userId } : {};
  const email = input.requestedEmail?.trim();
  if (email) {
    if (!hasUsers()) {
      throw apiError(
        'invalid_request',
        'this hub has no user accounts, so its boxes have no owner: leave out ownerEmail',
      );
    }
    const id = await memberIdByEmail(email, caller.organizationId);
    if (!id) {
      throw apiError(
        'invalid_request',
        `${email} is not a member of this organization: a box can only be created for a member`,
      );
    }
    return { ownerUserId: id, ...createdBy };
  }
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

/**
 * Who asks, for `access`: the person, and when known the actor and role
 * `can()` decides with. Without them only `attach` and `reassign` are said.
 */
export type AccessCaller = Pick<OwnerCaller, 'userId'> &
  Partial<Pick<AuthzCaller, 'actor' | 'role' | 'organizationId'>>;

/** What the caller may do with a row owned by `ownerUserId`, by `can()` (lib/authz.ts). */
export function accessFor(caller: AccessCaller, ownerUserId?: string): BoxAccess {
  const base: BoxAccess = {
    attach: !ownerUserId || caller.userId === null || caller.userId === ownerUserId,
    // Any person may move it: the owner to hand it over, anyone else to take it.
    reassign: caller.userId !== null,
  };
  if (!caller.actor || !caller.role) return base;
  const who: AuthzCaller = {
    actor: caller.actor,
    role: caller.role,
    userId: caller.userId,
    organizationId: caller.organizationId ?? '',
  };
  const object = ownerUserId ? { ownerUserId } : {};
  return {
    attach: can(who, 'box.attach', object),
    reassign: base.reassign && can(who, 'box.reassign', object),
    manage: can(who, 'box.manage', object),
    push: can(who, 'box.push', object),
    destroy: can(who, 'box.destroy', object),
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
  caller: AccessCaller,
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
