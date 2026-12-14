import { beforeEach, describe, expect, it, vi } from 'vitest';

const removeDir = vi.fn(async () => {});
vi.mock('@agentbox/sandbox-cloud', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-cloud')>()),
  resolveCloudCheckpoint: async () => ({ manifest: { snapshotName: 'agentbox-ckpt-x-1' } }),
  removeCloudCheckpointDir: removeDir,
}));
const deleteSnapshot = vi.fn();
vi.mock('../src/backend.js', () => ({ daytonaBackend: { deleteSnapshot } }));
const { makeDaytonaCheckpoint } = await import('../src/checkpoint.js');

beforeEach(() => {
  removeDir.mockClear();
  deleteSnapshot.mockReset();
});

describe('daytona checkpoint rm', () => {
  // Dropping the manifest would orphan an image that bills for storage.
  it('keeps the manifest and says why when a box still uses the image', async () => {
    deleteSnapshot.mockRejectedValue(Object.assign(new Error('in use'), { statusCode: 409 }));
    await expect(makeDaytonaCheckpoint().remove('/proj', 'setup')).rejects.toThrow(
      /still used by a box created from it/,
    );
    expect(removeDir).not.toHaveBeenCalled();
  });

  it('drops the manifest once the image is deleted', async () => {
    deleteSnapshot.mockResolvedValue(undefined);
    await makeDaytonaCheckpoint().remove('/proj', 'setup');
    expect(removeDir).toHaveBeenCalledOnce();
  });
});
