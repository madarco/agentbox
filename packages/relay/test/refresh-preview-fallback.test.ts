import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudBackend, CloudHandle } from '@agentbox/core';
import { refreshCloudPreviewUrl, setCloudBackendLoader } from '../src/host-actions.js';

/**
 * A box a PC created and registered on a control box is in that hub's store,
 * not its `~/.agentbox/state.json`. Its expiring Daytona preview token must
 * still be re-mintable, from the registration's own sandbox id.
 */
describe('refreshCloudPreviewUrl for a box known only from its registration', () => {
  const seen: CloudHandle[] = [];
  const fake = {
    name: 'fake-preview',
    refreshPreviewUrl: vi.fn(async (h: CloudHandle) => {
      seen.push(h);
      return { url: 'https://8788-x.example', token: 'fresh' };
    }),
  } as unknown as CloudBackend;

  afterEach(() => {
    setCloudBackendLoader(undefined);
    seen.length = 0;
  });

  function inject(): void {
    setCloudBackendLoader({
      id: 'test',
      resolveBackend: async (name) => (name === 'fake-preview' ? fake : null),
      loadCloudCp: () => Promise.reject(new Error('not used')),
    });
  }

  it('re-mints from the registered sandbox id when state.json has no record', async () => {
    inject();
    const r = await refreshCloudPreviewUrl('fake-preview', 'box-not-in-state', 8788, {
      sandboxId: 'sbx_9',
      sandboxClass: 'linux-v2',
    });
    expect(r).toEqual({ url: 'https://8788-x.example', token: 'fresh' });
    expect(seen).toEqual([{ sandboxId: 'sbx_9', sandboxClass: 'linux-v2' }]);
  });

  it('gives up (null) with neither a record nor a registered id', async () => {
    inject();
    expect(await refreshCloudPreviewUrl('fake-preview', 'box-not-in-state', 8788)).toBeNull();
    expect(seen).toEqual([]);
  });
});
