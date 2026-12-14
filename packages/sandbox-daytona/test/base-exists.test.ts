import { describe, expect, it, vi } from 'vitest';

const get = vi.fn();
vi.mock('../src/backend.js', () => ({
  getClient: () => ({ images: { get } }),
}));
vi.mock('../src/credentials.js', () => ({ readDaytonaCredStatus: () => ({ source: 'env' }) }));
const { daytonaPreparedBaseExists } = await import('../src/base-exists.js');

const record = {
  schema: 3,
  base: { imageRef: 'img_base', contextSha256: 'x', cliVersion: '1', createdAt: 'x' },
  variants: {
    '': { imageRef: 'img_base' },
    claude: { imageRef: 'img_claude' },
  },
};

const notFound = Object.assign(new Error('not found'), { code: 'NOT_FOUND', statusCode: 404 });

describe('daytonaPreparedBaseExists', () => {
  it('a ready image exists; a building or failed one, or a 404, does not boot', async () => {
    get.mockResolvedValueOnce({ id: 'img_base', status: 'ready' });
    expect(await daytonaPreparedBaseExists(record)).toBe(true);
    get.mockResolvedValueOnce({ id: 'img_base', status: 'building' });
    expect(await daytonaPreparedBaseExists(record)).toBe(false);
    get.mockResolvedValueOnce({ id: 'img_base', status: 'failed' });
    expect(await daytonaPreparedBaseExists(record)).toBe(false);
    get.mockRejectedValueOnce(notFound);
    expect(await daytonaPreparedBaseExists(record)).toBe(false);
  });

  it('looks up the variant the caller asks for', async () => {
    get.mockReset();
    get.mockResolvedValue({ status: 'ready' });
    await daytonaPreparedBaseExists(record, 'claude');
    expect(get).toHaveBeenCalledWith('img_claude');
  });

  it('any other failure is "cannot tell"', async () => {
    get.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { statusCode: 503 }));
    expect(await daytonaPreparedBaseExists(record)).toBeUndefined();
  });
});
