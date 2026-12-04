// The gate of the box exec/file routes: the box is in the caller's
// organization, and the caller may attach to it (its owner, or anyone for a
// box with no owner). Running a command or moving a file into a box is what an
// attach does, so it asks the same question.
import { readState, backendOrNull } from '@/lib/api-state';
import type { HubBackend } from '@/lib/boxes/backend-types';
import { can } from '@/lib/authz';
import { fail } from '@/lib/envelope';
import { contextFromRequest } from '@/lib/orpc';
import { isRoleHigherOrEqual } from '@/lib/permissions';

export async function boxShellGate(
  req: Request,
  id: string,
): Promise<{ backend: HubBackend } | Response> {
  const backend = backendOrNull();
  if (!backend) return fail('backend_unavailable', 'this hub has no box backend');
  const context = contextFromRequest(req);
  if (!isRoleHigherOrEqual(context.role, 'member')) {
    return fail('forbidden', 'this needs the Member role in the organization');
  }
  if (!(await backend.boxInOrganization(id, context.tenant))) {
    return fail('not_found', `box ${id} not found`);
  }
  if (backend.boxReassigning(id)) {
    return fail('reassigning', `box ${id} is being reassigned; try again in a moment`);
  }
  const box = (await readState({ tenant: context.tenant })).boxes.find((b) => b.id === id);
  if (!box) return fail('not_found', `box ${id} not found`);
  // A reassign that did not finish keeps the box closed, as attach does: the
  // previous owner's login may still be in it.
  if (
    (await backend.assignIncomplete(id)) &&
    !can(context, 'box.attach', { assignIncomplete: true })
  ) {
    const ref = box.name ?? id;
    return fail(
      'reassigning',
      `box ${ref}: its reassign did not finish; run \`agentbox assign ${ref}\` to finish it`,
    );
  }
  if (!can(context, 'box.attach', { ownerUserId: box.ownerUserId })) {
    const ref = box.name ?? id;
    return fail(
      'not_box_owner',
      `box ${ref} is assigned to someone else; run \`agentbox assign ${ref}\` to take it`,
    );
  }
  return { backend };
}

/** A path inside the box: absolute, no NUL. */
export function boxPathParam(req: Request): string | Response {
  const p = new URL(req.url).searchParams.get('path') ?? '';
  if (!p.startsWith('/') || p.includes('\0')) {
    return fail('invalid_request', 'path must be an absolute path inside the box');
  }
  return p;
}
