import { describe, expect, it } from 'vitest';
import type { DigitalOceanClient } from '../src/client.js';
import { deleteBakeSnapshot, snapshotRef } from '../src/prepare.js';

describe('deleteBakeSnapshot (cleanup of an interrupted DigitalOcean bake)', () => {
  it('waits out a pending snapshot action, then deletes only the snapshot taken from the bake droplet', async () => {
    const statuses = ['in-progress', 'in-progress', 'completed'];
    const deleted: string[] = [];
    const client = {
      getAction: async () => ({ id: 9, status: statuses.shift() ?? 'completed' }),
      listSnapshots: async () => [
        // The recorded base from an earlier bake under the same --name.
        { id: '100', name: 'base', resource_id: '1' },
        { id: '200', name: 'base', resource_id: '2' },
        { id: '300', name: 'other', resource_id: '2' },
      ],
      deleteSnapshot: async (id: string) => {
        deleted.push(id);
      },
    } as unknown as DigitalOceanClient;
    const n = await deleteBakeSnapshot(client, snapshotRef(2, 9, 'base'), { intervalMs: 1 });
    expect(statuses).toEqual([]);
    expect(n).toBe(1);
    expect(deleted).toEqual(['200']);
  });

  it('gives up on an action still running past the deadline, so the ledger keeps it', async () => {
    const client = {
      getAction: async () => ({ id: 9, status: 'in-progress' }),
      listSnapshots: async () => [],
      deleteSnapshot: async () => {},
    } as unknown as DigitalOceanClient;
    await expect(
      deleteBakeSnapshot(client, snapshotRef(2, 9, 'base'), { settleMs: 0, intervalMs: 1 }),
    ).rejects.toThrow(/still in progress/);
  });
});
