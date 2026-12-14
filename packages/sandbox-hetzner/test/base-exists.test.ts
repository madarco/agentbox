// Whether the base a hetzner-prepared.json record names is still on Hetzner.
import { describe, expect, it, vi } from 'vitest';

const getImage = vi.fn();
vi.mock('../src/client.js', () => ({ makeHetznerClient: () => ({ getImage }) }));
const token = { value: 'tok' as string | undefined };
vi.mock('../src/credentials.js', () => ({ readHetznerCredStatus: () => ({ token: token.value }) }));
const { hetznerPreparedBaseExists } = await import('../src/base-exists.js');

const record = { schema: 3, base: { imageId: 7, description: 'agentbox-base-x', createdAt: 'x' } };

describe('hetznerPreparedBaseExists', () => {
  it('true while the image is there, false once Hetzner says it is gone', async () => {
    getImage.mockResolvedValueOnce({ id: 7 });
    expect(await hetznerPreparedBaseExists(record)).toBe(true);
    getImage.mockResolvedValueOnce(null);
    expect(await hetznerPreparedBaseExists(record)).toBe(false);
    expect(getImage).toHaveBeenLastCalledWith(7);
  });

  it('cannot tell without a token, on an API error, or with no base recorded', async () => {
    token.value = undefined;
    expect(await hetznerPreparedBaseExists(record)).toBeUndefined();
    token.value = 'tok';
    getImage.mockRejectedValueOnce(new Error('503'));
    expect(await hetznerPreparedBaseExists(record)).toBeUndefined();
    expect(await hetznerPreparedBaseExists({ schema: 3 })).toBeUndefined();
  });
});
