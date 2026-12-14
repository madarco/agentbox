// The DigitalOcean reaper, against a fake client.
import { describe, expect, it, vi } from 'vitest';
import { reapDigitalOceanSuperseded } from '../src/bake-reap.js';

const run = (entry: { bakedBy?: string; shared?: boolean } | undefined) => {
  const client = { deleteSnapshot: vi.fn(async () => {}) };
  const r = reapDigitalOceanSuperseded({
    client,
    entry,
    superseded: 7,
    replacement: 8,
    log: () => {},
    me: 'm1',
  });
  return { r, client };
};

describe('reapDigitalOceanSuperseded', () => {
  it('deletes its own snapshot', async () => {
    const { r, client } = run({ bakedBy: 'm1' });
    expect(await r).toBe('reaped');
    expect(client.deleteSnapshot).toHaveBeenCalledWith('7');
  });
  it("keeps another machine's, a shared one, and one with no baker", async () => {
    for (const entry of [{ bakedBy: 'm2' }, { bakedBy: 'm1', shared: true }, {}]) {
      const { r, client } = run(entry);
      expect(await r).toBe('kept');
      expect(client.deleteSnapshot).not.toHaveBeenCalled();
    }
  });
});
