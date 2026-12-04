/**
 * `--owner <user-id|email>` on the commands that create a box (`create`,
 * `agentbox <agent>`): the member the box is for, on a hub with users. An email
 * or a user id, like `tasks add --for`; the hub checks it is a member.
 */
export const OWNER_FLAG = '--owner <user>';
export const OWNER_HELP =
  "create the box for another member of a hub with users (email or user id): it runs in that person's context (default: you)";

/** The create body's owner fields for a typed `--owner`, or nothing. */
export function ownerFields(
  owner: string | undefined,
): { ownerEmail: string } | { ownerUserId: string } | Record<string, never> {
  const v = owner?.trim();
  if (!v) return {};
  return v.includes('@') ? { ownerEmail: v } : { ownerUserId: v };
}

/**
 * Why `--owner` cannot apply to an agent create that runs on this machine, or
 * null. Only a hub with users stamps an owner, so a create the CLI builds itself
 * (docker inline, a cloud create with no control box, a fallback) would silently
 * give the box to the caller.
 */
export function ownerRouteRefusal(
  owner: string | undefined,
  route: { where: 'hub' | 'local'; fellBackReason?: string },
  hubIncompatible = false,
): string | null {
  if (!owner?.trim()) return null;
  if (route.where === 'hub' && !hubIncompatible) return null;
  const why = hubIncompatible
    ? 'a run that carries host state (--resume, --continue, --plan) is built on this machine'
    : route.fellBackReason
      ? `this create runs on this machine (${route.fellBackReason})`
      : 'this create runs on this machine, not on a hub with users';
  return `--owner needs the box built by a hub with users, and ${why}. Create it with \`agentbox create --owner ${owner.trim()}\` (the owner then starts the agent with \`agentbox <agent> attach <box>\`), or point this CLI at the hub (\`agentbox hub login\`).`;
}
