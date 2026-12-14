import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxRecord } from '@agentbox/core';

// `agentbox download <agent> --propagate` from a CLOUD box into local docker
// boxes: the helper container that writes each docker volume must run a local
// image, never the source box's recorded snapshot name.
let boxes: Partial<BoxRecord>[] = [];
const images: string[] = [];

vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  readState: async () => ({ boxes }),
  makeStagingDir: async () => '/tmp/never-written',
  removeStagingDir: async () => {},
  propagateStagedSettings: async () => ({ written: [], skipped: [], failed: [] }),
}));
vi.mock('@agentbox/sandbox-docker', async (orig) => {
  const real = await orig<typeof import('@agentbox/sandbox-docker')>();
  return {
    ...real,
    // Every recorded docker image is present; the config resolves the default.
    localHelperImage: (c: Parameters<typeof real.localHelperImage>[0]) =>
      real.localHelperImage(c, {
        exists: async () => true,
        fallback: async () => real.DEFAULT_BOX_IMAGE,
      }),
    volumeSettingsTarget: (_volume: string, image: string) => {
      images.push(image);
      return {};
    },
  };
});

const { runPropagateStep } = await import('../src/commands/_agent-propagate.js');
const { DEFAULT_BOX_IMAGE } = await import('@agentbox/sandbox-docker');

const source = {
  id: 'src',
  name: 'cloudy',
  provider: 'hetzner',
  image: 'agentbox-base-0123abcd',
  projectRoot: '/p',
} as BoxRecord;

async function run(): Promise<void> {
  await runPropagateStep({
    agent: 'claude',
    sourceBox: source,
    items: [{ rel: 'skills/s', label: 'skills/s', kind: 'dir' }],
    stage: async () => {},
    scopeFlag: 'all',
  });
}

beforeEach(() => {
  images.length = 0;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('settings propagate from a cloud box', () => {
  it("writes docker volumes with a target docker box's image", async () => {
    boxes = [
      source,
      { id: 'r1', name: 'remote', provider: 'remote-docker', image: 'agentbox/box:0123abcd' },
      { id: 'd1', name: 'local', provider: 'docker', image: 'agentbox/box:dev-claude' },
    ];
    await run();
    expect(images).toEqual(['agentbox/box:dev-claude']);
  });

  it('falls back to the docker base image, never the snapshot name', async () => {
    boxes = [source, { id: 'd1', name: 'local', provider: 'docker' }];
    await run();
    expect(images).toEqual([DEFAULT_BOX_IMAGE]);
  });
});
