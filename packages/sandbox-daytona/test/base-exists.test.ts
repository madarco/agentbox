import { describe, expect, it, vi } from 'vitest';

const get = vi.fn();
const regions: string[] = [];
vi.mock('../src/backend.js', () => ({
  getClient: (region = '') => {
    regions.push(region);
    return { snapshot: { get } };
  },
}));
vi.mock('../src/credentials.js', () => ({ readDaytonaCredStatus: () => ({ source: 'env' }) }));
const { daytonaPreparedBaseExists } = await import('../src/base-exists.js');
const { DAYTONA_VM_REGION } = await import('@agentbox/config');

const record = {
  schema: 2,
  base: { imageRef: 'agentbox-base', contextSha256: 'x', cliVersion: '1', createdAt: 'x' },
  variants: {
    '': { imageRef: 'agentbox-base', extras: { class: 'container' } },
    claude: { imageRef: 'agentbox-claude', extras: { class: 'linux-vm' } },
  },
};

describe('daytonaPreparedBaseExists', () => {
  it('an active snapshot exists; a removing one, or a 404, is gone', async () => {
    get.mockResolvedValueOnce({ name: 'agentbox-base', state: 'active' });
    expect(await daytonaPreparedBaseExists(record)).toBe(true);
    get.mockResolvedValueOnce({ name: 'agentbox-base', state: 'removing' });
    expect(await daytonaPreparedBaseExists(record)).toBe(false);
    get.mockRejectedValueOnce(new Error('Snapshot not found'));
    expect(await daytonaPreparedBaseExists(record)).toBe(false);
  });
  it('asks a linux-vm snapshot in the VM region, a container one in the default one', async () => {
    regions.length = 0;
    get.mockResolvedValue({ name: 'x', state: 'active' });
    await daytonaPreparedBaseExists(record, 'claude');
    await daytonaPreparedBaseExists(record, '');
    expect(regions).toEqual([DAYTONA_VM_REGION, '']);
  });
  it('any other failure is "cannot tell"', async () => {
    get.mockRejectedValueOnce(new Error('503 Service Unavailable'));
    expect(await daytonaPreparedBaseExists(record)).toBeUndefined();
  });
});
