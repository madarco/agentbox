// Whether a Hetzner bake may delete the snapshot it supersedes: the shared
// rule (`mayReapSuperseded`: only a snapshot this machine baked and never
// shared), AND the image's own label must name this machine. An unlabelled
// image was made by an older CLI that may have shared it: it is kept.
import {
  bakerLabel,
  mayReapSuperseded,
  reapSuperseded,
  type BakedByFields,
  type ReapDecision,
} from '@agentbox/sandbox-core';
import type { HetznerClient } from './client.js';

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
  if (!label) return { reap: false, reason: 'baker-unknown' };
  if (!me || label !== bakerLabel(me)) return { reap: false, reason: 'baked-elsewhere' };
  return byRecord;
}

/** The reap step of a Hetzner bake. A failed image read keeps the snapshot. */
export function reapHetznerSuperseded(args: {
  client: Pick<HetznerClient, 'getImage' | 'deleteImage'>;
  entry: BakedByFields | undefined;
  superseded: number | undefined;
  replacement: number;
  me: string | undefined;
  log: (line: string) => void;
}): Promise<'none' | 'kept' | 'reaped' | 'failed'> {
  const { client, superseded } = args;
  return reapSuperseded({
    provider: 'hetzner',
    superseded,
    replacement: args.replacement,
    entry: args.entry,
    log: args.log,
    decide: async () => planHetznerReap(args.entry, await client.getImage(superseded!), args.me),
    remove: async () => {
      await client.deleteImage(superseded!);
    },
  });
}
