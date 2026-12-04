// Whether a Hetzner bake may delete the snapshot it supersedes: the shared
// rule (`mayReapSuperseded`: only a snapshot this machine baked), plus the
// image's own label, which a record copied with its `bakedBy` cannot fake.
import {
  bakerLabel,
  mayReapSuperseded,
  type BakedByFields,
  type ReapDecision,
} from '@agentbox/sandbox-core';

/** The image label naming the machine that baked it (a hash, not the id). */
export const BAKED_BY_LABEL = 'agentbox.baked-by';

/** Pure: the record entry, the image as Hetzner reports it (null: gone), and this machine. */
export function planHetznerReap(
  entry: BakedByFields | undefined,
  image: { labels?: Record<string, string> } | null,
  me: string | undefined,
): ReapDecision {
  const byRecord = mayReapSuperseded(entry, me ?? null);
  if (!byRecord.reap) return byRecord;
  const label = image?.labels?.[BAKED_BY_LABEL];
  if (label && me && label !== bakerLabel(me)) return { reap: false, reason: 'baked-elsewhere' };
  return byRecord;
}
