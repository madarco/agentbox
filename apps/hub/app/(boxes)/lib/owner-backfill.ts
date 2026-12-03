// The one-time upgrade of a hub that has users: every box, create job, prompt,
// box record and manager record from before owners belongs to the hub's first
// owner. Run at boot on a password hub only; a hub without users keeps its rows
// unowned. Once per database: a row an owner reassigns later is never rewritten.
import type { UnownedAssigned } from '@agentbox/relay';

export const OWNER_BACKFILL_MARKER = 'owner-backfill-v1';

export interface OwnerBackfillDeps {
  /** The hub's first owner; null while nobody owns the hub yet (nothing is marked). */
  firstOwner(): Promise<string | null>;
  marker: { done(): Promise<boolean>; mark(): Promise<void> };
  /** Box records on this machine (`state.json`). */
  records(userId: string): Promise<number>;
  /**
   * The relay store's rows. Absent for a store this hub does not hold (a remote
   * one): its rows are the control box's, whose own hub runs this upgrade.
   */
  store?(userId: string): Promise<UnownedAssigned>;
  /** Manager records this hub keeps. */
  managers(userId: string): Promise<number>;
  log(line: string): void;
}

/** Returns the owner the rows went to, or null when nothing ran. */
export async function backfillOwners(deps: OwnerBackfillDeps): Promise<string | null> {
  if (await deps.marker.done()) return null;
  const owner = await deps.firstOwner();
  if (!owner) return null;
  // Records first: a registration rebuilt from a record then carries the owner.
  const records = await deps.records(owner);
  const rows = (await deps.store?.(owner)) ?? { boxes: 0, jobs: 0, prompts: 0 };
  const managers = await deps.managers(owner);
  await deps.marker.mark();
  deps.log(
    `owners: ${String(records)} box record(s), ${String(rows.boxes)} registration(s), ` +
      `${String(rows.jobs)} job(s), ${String(rows.prompts)} prompt(s) and ` +
      `${String(managers)} manager(s) from before owners now belong to user ${owner}`,
  );
  return owner;
}
