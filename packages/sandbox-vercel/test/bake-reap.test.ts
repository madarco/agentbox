// The Vercel reaper, with a fake delete.
import { describe, expect, it, vi } from 'vitest';
import { reapVercelSuperseded } from '../src/bake-reap.js';

const run = (entry: { bakedBy?: string; shared?: boolean } | undefined) => {
  const deleteSnapshot = vi.fn(async () => {});
  const r = reapVercelSuperseded({
    deleteSnapshot,
    entry,
    superseded: 'snap_old',
    replacement: 'snap_new',
    log: () => {},
    me: 'm1',
  });
  return { r, deleteSnapshot };
};

describe('reapVercelSuperseded', () => {
  it('deletes its own snapshot', async () => {
    const { r, deleteSnapshot } = run({ bakedBy: 'm1' });
    expect(await r).toBe('reaped');
    expect(deleteSnapshot).toHaveBeenCalledWith('snap_old');
  });
  it("keeps another machine's, a shared one, and one with no baker", async () => {
    for (const entry of [{ bakedBy: 'm2' }, { bakedBy: 'm1', shared: true }, {}]) {
      const { r, deleteSnapshot } = run(entry);
      expect(await r).toBe('kept');
      expect(deleteSnapshot).not.toHaveBeenCalled();
    }
  });
});
