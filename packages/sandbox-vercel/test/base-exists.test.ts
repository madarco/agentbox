import { describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const creds = { ok: true };
vi.mock('../src/sdk.js', () => ({
  hasUsableCredentials: () => creds.ok,
  resolveCredentials: () => ({ token: 't', teamId: 'team', projectId: 'p' }),
  Snapshot: { get: (...a: unknown[]) => get(...a) },
}));
const { vercelPreparedBaseExists } = await import('../src/base-exists.js');

const record = {
  schema: 2,
  base: { snapshotId: 'snap_base' },
  variants: { '': { snapshotId: 'snap_base' }, claude: { snapshotId: 'snap_claude' } },
};

describe('vercelPreparedBaseExists', () => {
  it('only a created snapshot exists (a deleted one still resolves, with its status)', async () => {
    get.mockResolvedValueOnce({ status: 'created' });
    expect(await vercelPreparedBaseExists(record)).toBe(true);
    get.mockResolvedValueOnce({ status: 'deleted' });
    expect(await vercelPreparedBaseExists(record, 'claude')).toBe(false);
    expect(get).toHaveBeenLastCalledWith(expect.objectContaining({ snapshotId: 'snap_claude' }));
  });
  it('cannot tell without credentials or on an error', async () => {
    creds.ok = false;
    expect(await vercelPreparedBaseExists(record)).toBeUndefined();
    creds.ok = true;
    get.mockRejectedValueOnce(new Error('network'));
    expect(await vercelPreparedBaseExists(record)).toBeUndefined();
  });
});
