// The reap step of a Vercel bake: the shared rule (`mayReapSuperseded`).
import { reapSuperseded, type BakedByFields } from '@agentbox/sandbox-core';

export function reapVercelSuperseded(args: {
  /** Delete one snapshot by id (`Snapshot.get(...).delete()` in a real bake). */
  deleteSnapshot: (snapshotId: string) => Promise<void>;
  entry: BakedByFields | undefined;
  superseded: string | undefined;
  replacement: string;
  log: (line: string) => void;
  me?: string | null;
}): Promise<'none' | 'kept' | 'reaped' | 'failed'> {
  return reapSuperseded({
    provider: 'vercel',
    superseded: args.superseded,
    replacement: args.replacement,
    entry: args.entry,
    log: args.log,
    ...(args.me !== undefined ? { me: args.me } : {}),
    remove: () => args.deleteSnapshot(args.superseded!),
  });
}
