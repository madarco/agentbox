import { isRoleHigherOrEqual, type MemberRole } from '../../../lib/permissions';
import type { JobLoginView } from './backend-types';

/** A login in progress without its sign-in page below admin: opening it is an admin's. */
export function loginForRole(login: JobLoginView, role: MemberRole): JobLoginView {
  if (isRoleHigherOrEqual(role, 'admin')) return login;
  const rest = { ...login };
  delete rest.url;
  return rest;
}
