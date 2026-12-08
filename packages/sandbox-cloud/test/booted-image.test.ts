import { describe, expect, it } from 'vitest';
import { bootedImageRef } from '../src/cloud-provider.js';

describe('bootedImageRef', () => {
  it('records the base image for a base boot', () => {
    expect(bootedImageRef({}, undefined, 'agentbox/box:dev')).toBe('agentbox/box:dev');
  });

  it('records the snapshot, not the base image, for a checkpoint boot', () => {
    expect(bootedImageRef({}, 'snap-1', 'agentbox/box:dev')).toBe('snap-1');
  });

  it('prefers the ref the backend says it booted', () => {
    expect(
      bootedImageRef(
        { image: 'agentbox-ckpt-abc_proj:base' },
        'host#agentbox-ckpt-abc_proj:base',
        'agentbox/box:dev',
      ),
    ).toBe('agentbox-ckpt-abc_proj:base');
  });

  it('falls back to the base image once an expired checkpoint is dropped', () => {
    expect(
      bootedImageRef({ image: 'agentbox/box:0123456789abcdef' }, undefined, 'agentbox/box:dev'),
    ).toBe('agentbox/box:0123456789abcdef');
  });
});
