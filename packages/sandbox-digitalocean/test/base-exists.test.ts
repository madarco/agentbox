import { describe, expect, it, vi } from 'vitest';

const getSnapshot = vi.fn();
vi.mock('../src/client.js', () => ({ makeDigitalOceanClient: () => ({ getSnapshot }) }));
const token = { value: 'tok' as string | undefined };
vi.mock('../src/credentials.js', () => ({
  readDigitalOceanCredStatus: () => ({ token: token.value }),
}));
const { digitalOceanPreparedBaseExists } = await import('../src/base-exists.js');

const record = {
  schema: 3,
  base: { imageId: 7, description: 'b', createdAt: 'x' },
  variants: { '': { imageId: 7 }, claude: { imageId: 9 } },
};

describe('digitalOceanPreparedBaseExists', () => {
  it('asks for the base or the named variant; null is gone', async () => {
    getSnapshot.mockResolvedValueOnce({ id: '7' });
    expect(await digitalOceanPreparedBaseExists(record)).toBe(true);
    getSnapshot.mockResolvedValueOnce(null);
    expect(await digitalOceanPreparedBaseExists(record, 'claude')).toBe(false);
    expect(getSnapshot).toHaveBeenLastCalledWith('9');
  });
  it('cannot tell without a token or on an error', async () => {
    token.value = undefined;
    expect(await digitalOceanPreparedBaseExists(record)).toBeUndefined();
    token.value = 'tok';
    getSnapshot.mockRejectedValueOnce(new Error('503'));
    expect(await digitalOceanPreparedBaseExists(record)).toBeUndefined();
  });
});
