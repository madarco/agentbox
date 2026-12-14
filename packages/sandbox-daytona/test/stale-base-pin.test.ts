import { describe, expect, it, vi } from 'vitest';
import { isStaleBasePin } from '../src/backend.js';

const prepared = { base: { imageRef: 'agentbox-base-newfingerpr' } };

describe('daytona isStaleBasePin', () => {
  it('flags a pinned own-base name that no longer exists', async () => {
    // A bake on the control box replaced the base without re-pinning this
    // machine's box.imageDaytona; the old name must not be pulled as a Docker image.
    const exists = vi.fn(async () => false);
    expect(await isStaleBasePin({ image: 'agentbox-base-oldfingerpr' }, prepared, exists)).toBe(
      true,
    );
    expect(exists).toHaveBeenCalledWith('agentbox-base-oldfingerpr');
  });

  it('leaves an older base that still exists alone (a real choice)', async () => {
    expect(
      await isStaleBasePin({ image: 'agentbox-base-oldfingerpr' }, prepared, async () => true),
    ).toBe(false);
  });

  it('never touches the current base, a non-base ref, or an explicit snapshot', async () => {
    const exists = vi.fn(async () => false);
    expect(await isStaleBasePin({ image: 'agentbox-base-newfingerpr' }, prepared, exists)).toBe(
      false,
    );
    expect(await isStaleBasePin({ image: 'ubuntu:22.04' }, prepared, exists)).toBe(false);
    expect(
      await isStaleBasePin(
        { snapshot: 'agentbox-ckpt-x', image: 'agentbox-base-oldfingerpr' },
        prepared,
        exists,
      ),
    ).toBe(false);
    expect(exists).not.toHaveBeenCalled();
  });

  it('is false with nothing prepared (nothing to fall back to)', async () => {
    expect(await isStaleBasePin({ image: 'agentbox-base-old' }, null, async () => false)).toBe(
      false,
    );
  });

  it('also flags a pinned v2 image id that no longer exists', async () => {
    expect(
      await isStaleBasePin(
        { image: 'img_oldbase' },
        { base: { imageRef: 'img_new' } },
        async () => false,
      ),
    ).toBe(true);
  });
});
