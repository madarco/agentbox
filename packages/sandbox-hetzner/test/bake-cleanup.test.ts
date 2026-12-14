import { describe, expect, it } from 'vitest';
import type { HetznerClient } from '../src/client.js';
import { HetznerApiError } from '../src/client.js';
import { cleanupHetznerBakeResources } from '../src/prepare.js';

function fakeClient(failServer?: Error): { client: HetznerClient; calls: string[] } {
  const calls: string[] = [];
  const client = {
    deleteImage: async (id: number) => {
      calls.push(`image:${String(id)}`);
    },
    deleteServer: async (id: number) => {
      calls.push(`server:${String(id)}`);
      if (failServer) throw failServer;
      return { action: { id: 1 } };
    },
    deleteFirewall: async (id: number) => {
      calls.push(`firewall:${String(id)}`);
    },
  } as unknown as HetznerClient;
  return { client, calls };
}

describe('cleanupHetznerBakeResources (an interrupted bake left these on Hetzner)', () => {
  it('deletes the snapshot, then the server, then the firewall it was attached to', async () => {
    const { client, calls } = fakeClient();
    const res = await cleanupHetznerBakeResources(
      [
        { kind: 'firewall', id: '3' },
        { kind: 'server', id: '2' },
        { kind: 'image', id: '1' },
      ],
      { client },
    );
    expect(calls).toEqual(['image:1', 'server:2', 'firewall:3']);
    expect(res.failed).toEqual([]);
    expect(res.deleted).toHaveLength(3);
  });

  it('keeps going past a failed delete and reports it', async () => {
    const { client, calls } = fakeClient(new Error('locked'));
    const res = await cleanupHetznerBakeResources(
      [
        { kind: 'server', id: '2' },
        { kind: 'firewall', id: '3' },
      ],
      { client },
    );
    expect(calls).toEqual(['server:2', 'firewall:3']);
    expect(res.failed).toEqual([{ resource: { kind: 'server', id: '2' }, error: 'locked' }]);
    expect(res.deleted).toEqual([{ kind: 'firewall', id: '3' }]);
  });

  it('counts a firewall already gone as deleted', async () => {
    const calls: string[] = [];
    const client = {
      deleteFirewall: async () => {
        calls.push('firewall');
        throw new HetznerApiError(404, 'not_found', 'firewall not found');
      },
    } as unknown as HetznerClient;
    const res = await cleanupHetznerBakeResources([{ kind: 'firewall', id: '9' }], { client });
    expect(res.deleted).toEqual([{ kind: 'firewall', id: '9' }]);
  });
});
