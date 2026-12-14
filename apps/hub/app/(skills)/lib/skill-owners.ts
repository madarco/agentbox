// Whose a library skill is, as requests and payloads see it. A skill a member
// adds is their own: only their boxes get it, until an admin moves it into the
// team library that every box gets (an admin's own adds go there directly). A hub without users has no person on
// any request, so every skill stays a team skill, as before owners.
import { userNames } from '../../(iam)/lib/people';
import { isRoleHigherOrEqual, type MemberRole } from '../../../lib/permissions';
import type { SkillSummary, SkillWriter } from './skills';

/** The writer a request acts as: its person (signed in, or the device's) and their role. */
export function skillWriterOf(ctx: { userId: string | null; role: MemberRole }): SkillWriter {
  return { userId: ctx.userId, admin: isRoleHigherOrEqual(ctx.role, 'admin') };
}

/** `rows` with each owner's display name filled in (the summary carries the id). */
export async function withSkillOwnerNames<T extends Pick<SkillSummary, 'owner'>>(
  rows: readonly T[],
): Promise<T[]> {
  const ids = new Set<string>();
  for (const r of rows) if (r.owner) ids.add(r.owner.id);
  if (ids.size === 0) return [...rows];
  const names = await userNames(ids).catch(() => new Map<string, string>());
  return rows.map((r) =>
    r.owner ? { ...r, owner: { id: r.owner.id, name: names.get(r.owner.id) ?? r.owner.id } } : r,
  );
}
