import { describe, expect, it, vi } from 'vitest';
import { probeDaytonaAuth } from '../src/credentials.js';

/**
 * The v2 client checks nothing at construction, so a revoked key surfaces only
 * on the first request. These pin that the probe makes one, and only one small one.
 */
describe('probeDaytonaAuth', () => {
  it('asks for a single one-item page', async () => {
    const list = vi.fn().mockResolvedValue({ items: [] });
    await probeDaytonaAuth({ list });
    expect(list).toHaveBeenCalledOnce();
    expect(list).toHaveBeenCalledWith({ limit: 1 });
  });

  it('propagates the auth error the request raises', async () => {
    const list = vi.fn().mockRejectedValue(new Error('unauthorized'));
    await expect(probeDaytonaAuth({ list })).rejects.toThrow('unauthorized');
  });
});
