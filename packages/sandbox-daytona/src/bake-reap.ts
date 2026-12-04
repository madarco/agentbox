// The reap step of a Daytona bake: the shared rule (`mayReapSuperseded`).
import { reapSuperseded, type BakedByFields } from '@agentbox/sandbox-core';

export function reapDaytonaSuperseded(args: {
  /** Delete one snapshot by name, in the region it was baked in. */
  deleteSnapshot: (name: string) => Promise<void>;
  entry: BakedByFields | undefined;
  superseded: string | undefined;
  replacement: string;
  log: (line: string) => void;
  me?: string | null;
}): Promise<'none' | 'kept' | 'reaped' | 'failed'> {
  return reapSuperseded({
    provider: 'daytona',
    superseded: args.superseded,
    replacement: args.replacement,
    entry: args.entry,
    log: args.log,
    ...(args.me !== undefined ? { me: args.me } : {}),
    remove: () => args.deleteSnapshot(args.superseded!),
  });
}
