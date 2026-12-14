// Who may do what to a box, an approval or a device: one function every route
// asks, so the rules live in one place. Pure: no runtime imports.
//
// The rules (the organization's people trust each other):
// - every member of the box's organization views, manages, pushes from,
//   destroys and reassigns any box, and answers any approval;
// - only the box's owner attaches to it (a box with no owner: anyone), and
//   nobody while a reassign is moving it. A reassign that failed part-way
//   leaves the box refusing every person (the operator keys still attach, to
//   repair it) until one finishes. Members share the hub's keys, so this keeps
//   two people out of one session; it is not a security boundary;
// - the hub-wide subscriptions stay with admins, devices with their owners.
// A caller that is not a person (the API key, the hub token, a hub without
// users) passes every rule; an unknown action is refused.
import { isRoleHigherOrEqual, type MemberRole } from './permissions';
import type { RequestActor } from './request-actor';

export const AUTHZ_ACTIONS = [
  'box.view',
  'box.manage',
  'box.push',
  'box.destroy',
  'box.reassign',
  'box.attach',
  'approval.answer',
  'account.use',
  'device.manage',
] as const;

export type AuthzAction = (typeof AUTHZ_ACTIONS)[number];

export interface AuthzCaller {
  actor: RequestActor;
  role: MemberRole;
  /** The person, or null for a caller that is none. */
  userId: string | null;
  organizationId: string;
}

export interface AuthzObject {
  /** The object's organization; absent: the caller's. */
  organizationId?: string;
  /** A box's owner (absent: nobody's). For `device.manage`, the device's owner. */
  ownerUserId?: string;
  /** A reassign is moving the box right now. */
  reassigning?: boolean;
  /** A reassign of the box failed part-way: it still runs in the previous owner's context. */
  assignIncomplete?: boolean;
}

const OPERATOR_ACTORS = new Set<RequestActor['kind']>(['api-key', 'hub-token', 'open']);

function isOperator(caller: AuthzCaller): boolean {
  return OPERATOR_ACTORS.has(caller.actor.kind);
}

export function can(caller: AuthzCaller, action: string, object: AuthzObject = {}): boolean {
  if (!(AUTHZ_ACTIONS as readonly string[]).includes(action)) return false;
  const a = action as AuthzAction;
  if (a === 'box.attach' && object.reassigning) return false;
  if (isOperator(caller)) return true;
  if (a === 'box.attach' && object.assignIncomplete) return false;
  if (object.organizationId !== undefined && object.organizationId !== caller.organizationId) {
    return false;
  }
  switch (a) {
    case 'box.view':
    case 'box.manage':
    case 'box.push':
    case 'box.destroy':
    case 'box.reassign':
    case 'approval.answer':
      return isRoleHigherOrEqual(caller.role, 'member');
    case 'box.attach':
      return !object.ownerUserId || caller.userId === null || caller.userId === object.ownerUserId;
    case 'account.use':
      return isRoleHigherOrEqual(caller.role, 'admin');
    case 'device.manage':
      return (
        isRoleHigherOrEqual(caller.role, 'owner') ||
        (caller.userId !== null && caller.userId === object.ownerUserId)
      );
  }
}
