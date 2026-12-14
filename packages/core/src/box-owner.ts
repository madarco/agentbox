/**
 * Whose a box (job, manager) is, on a hub with users. Both ids are better-auth
 * user ids. Absent on a hub without users, on rows older than owners, and from
 * a client that predates them: nothing treats an absent owner as a refusal.
 */
export interface BoxOwnerStamp {
  /** The person the box runs for: their logins, git identity and skills (later phases). */
  ownerUserId?: string;
  /** Who asked for it. Always the caller's own identity, never taken from a request body. */
  createdByUserId?: string;
  /**
   * Whose request it carries out, when that is someone else: the author of the
   * tasks a manager created it for. Set by the hub from the task records.
   */
  triggeredByUserId?: string;
}

const id = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 && v.length <= 128 ? v : undefined;

/** The stamp `v` carries, keeping only well-formed ids, as a spreadable object. */
export function ownerStampOf(
  v:
    | { ownerUserId?: unknown; createdByUserId?: unknown; triggeredByUserId?: unknown }
    | null
    | undefined,
): BoxOwnerStamp {
  const ownerUserId = id(v?.ownerUserId);
  const createdByUserId = id(v?.createdByUserId);
  const triggeredByUserId = id(v?.triggeredByUserId);
  return {
    ...(ownerUserId ? { ownerUserId } : {}),
    ...(createdByUserId ? { createdByUserId } : {}),
    ...(triggeredByUserId ? { triggeredByUserId } : {}),
  };
}

/**
 * The stamp a re-registration ends up with: the stored one, once it names an
 * owner. Only a reassign changes an owner, never a register. A row stored
 * without an owner (older than owners) takes the first one a registration names.
 */
export function mergeOwnerStamp(
  incoming:
    | { ownerUserId?: unknown; createdByUserId?: unknown; triggeredByUserId?: unknown }
    | null
    | undefined,
  existing: BoxOwnerStamp | null | undefined,
): BoxOwnerStamp {
  const kept = ownerStampOf(existing);
  const next = ownerStampOf(incoming);
  if (!kept.ownerUserId) return next;
  // A row the upgrade gave an owner has no creator (nor trigger): a stamp
  // naming the same owner may fill them in.
  if (next.ownerUserId !== kept.ownerUserId) return kept;
  return {
    ...kept,
    ...(!kept.createdByUserId && next.createdByUserId
      ? { createdByUserId: next.createdByUserId }
      : {}),
    ...(!kept.triggeredByUserId && next.triggeredByUserId
      ? { triggeredByUserId: next.triggeredByUserId }
      : {}),
  };
}
