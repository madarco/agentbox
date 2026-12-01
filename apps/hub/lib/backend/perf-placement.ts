// Where a box ran, for its sessions' perf rows (docs/sandbox-benchmark-plan.md,
// Phase 3). Server-only: it loads `@agentbox/relay`, which the Next routes must
// not bundle (it lazy-imports every provider package).
import {
  activityPlacement,
  canonicalActivityProvider,
  type ActivityEvent,
  type ActivityStore,
} from '@agentbox/relay';
import type { BoxPlacement } from '../../app/(history)/lib/history';

/** A box record's placement, as the activity ledger records it (docker: `local`). */
export function placementOfBox(box: {
  provider?: string;
  cloud?: { size?: string; location?: string; landedLocation?: string; landedSize?: string };
}): BoxPlacement {
  const provider = canonicalActivityProvider(box.provider);
  const p = activityPlacement(provider, {}, box);
  const location = p.landedLocation ?? p.location;
  return { provider, ...(p.size ? { size: p.size } : {}), ...(location ? { location } : {}) };
}

/** A destroyed box's placement, from its newest create row in the ledger. */
export async function placementFromLedger(
  ledger: Pick<ActivityStore, 'list'>,
  boxId: string,
): Promise<BoxPlacement | null> {
  const rows: ActivityEvent[] = await ledger.list({
    boxId,
    types: ['box.ready', 'box.created', 'box.failed'],
    order: 'desc',
    limit: 10,
  });
  // `desc` takes the newest rows but still returns them oldest first.
  const row = [...rows].reverse().find((r) => r.provider);
  if (!row?.provider) return null;
  const location = row.landedLocation ?? row.location;
  return {
    provider: canonicalActivityProvider(row.provider),
    ...(row.size ? { size: row.size } : {}),
    ...(location ? { location } : {}),
  };
}
