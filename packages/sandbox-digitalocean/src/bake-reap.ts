// The reap step of a DigitalOcean bake: the shared rule (`mayReapSuperseded`).
import { reapSuperseded, type BakedByFields } from '@agentbox/sandbox-core';
import type { DigitalOceanClient } from './client.js';

export function reapDigitalOceanSuperseded(args: {
  client: Pick<DigitalOceanClient, 'deleteSnapshot'>;
  entry: BakedByFields | undefined;
  superseded: string | number | undefined;
  replacement: string | number;
  log: (line: string) => void;
  me?: string | null;
}): Promise<'none' | 'kept' | 'reaped' | 'failed'> {
  return reapSuperseded({
    provider: 'digitalocean',
    superseded: args.superseded,
    replacement: args.replacement,
    entry: args.entry,
    log: args.log,
    ...(args.me !== undefined ? { me: args.me } : {}),
    remove: async () => {
      await args.client.deleteSnapshot(String(args.superseded));
    },
  });
}
