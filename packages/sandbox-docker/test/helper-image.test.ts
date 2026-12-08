import { describe, expect, it } from 'vitest';
import { localDockerImages, localHelperImage } from '../src/index.js';

describe('localDockerImages', () => {
  it('keeps a local docker box image', () => {
    expect(localDockerImages([{ provider: 'docker', image: 'agentbox/box:dev-claude' }])).toEqual([
      'agentbox/box:dev-claude',
    ]);
    // A record from before `provider` was written is a docker box.
    expect(localDockerImages([{ image: 'agentbox/box:dev-codex' }])).toEqual([
      'agentbox/box:dev-codex',
    ]);
  });

  it.each([
    ['hetzner', 'agentbox-base-0123abcd'],
    ['digitalocean', '123456789'],
    ['daytona', 'agentbox-base-0123abcd'],
    ['vercel', 'snap_abc'],
    ['e2b', 'tpl-abc'],
    ['remote-docker', 'agentbox/box:0123456789abcdef'],
    ['vz', 'agentbox-base-vz-0123'],
    ['vz-omarchy', 'agentbox-base-vz-omarchy-0123'],
    ['some-plugin', 'plugin-snapshot'],
  ])('never keeps a %s box image', (provider, image) => {
    expect(localDockerImages([{ provider, image }])).toEqual([]);
  });

  it('skips a docker box a control box built (its engine is not this one)', () => {
    const cloud = { controlPlaneUrl: 'https://hub.example' } as never;
    expect(localDockerImages([{ provider: 'docker', image: 'agentbox-ckpt-x', cloud }])).toEqual(
      [],
    );
  });

  it('keeps order, drops empties and repeats', () => {
    expect(
      localDockerImages([
        { provider: 'hetzner', image: 'agentbox-base-0123abcd' },
        undefined,
        { provider: 'docker', image: '' },
        { provider: 'docker', image: 'a' },
        { provider: 'docker', image: 'b' },
        { provider: 'docker', image: 'a' },
      ]),
    ).toEqual(['a', 'b']);
  });
});

describe('localHelperImage', () => {
  const fallback = async (): Promise<string> => 'configured/box:dev';

  it('uses the first local docker image that exists here', async () => {
    const present = new Set(['b']);
    const image = await localHelperImage(
      [
        { provider: 'docker', image: 'a' },
        { provider: 'docker', image: 'b' },
      ],
      { exists: async (r) => present.has(r), fallback },
    );
    expect(image).toBe('b');
  });

  it('falls back to the configured docker image for a cloud-only set', async () => {
    const checked: string[] = [];
    const image = await localHelperImage(
      [
        { provider: 'hetzner', image: 'agentbox-base-0123abcd' },
        { provider: 'remote-docker', image: 'agentbox/box:0123456789abcdef' },
      ],
      { exists: async (r) => (checked.push(r), true), fallback },
    );
    expect(image).toBe('configured/box:dev');
    expect(checked).toEqual([]);
  });
});
