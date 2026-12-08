import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxRecord } from '@agentbox/core';

// A docker box a control box built (it carries `cloud.controlPlaneUrl`) is a
// container on THAT machine's engine. Settings propagation and `download` must
// never read or write this machine's docker volume for it.
let boxes: Partial<BoxRecord>[] = [];
const volumeWrites: Array<{ volume: string; label: string }> = [];
const volumeReads: string[] = [];
let out = '';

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
    localHelperImage: async () => real.DEFAULT_BOX_IMAGE,
    volumeSettingsTarget: (volume: string, _image: string, label: string) => {
      volumeWrites.push({ volume, label });
      return {};
    },
    createDockerVolumeSyncTransport: (init: { volume: string }) => {
      volumeReads.push(init.volume);
      return {};
    },
  };
});

const { runPropagateStep } = await import('../src/commands/_agent-propagate.js');
const { pullTransportForBox } = await import('../src/commands/_agent-pull-transport.js');

const plane = { controlPlaneUrl: 'https://cp.example', backend: 'docker', sandboxId: 'h1' };
// A cloud source, so no volume is excluded as the source's own.
const source = { id: 'src', name: 'cloudy', provider: 'hetzner', projectRoot: '/p' } as BoxRecord;
const onHub = {
  id: 'h1',
  name: 'on-hub',
  provider: 'docker',
  container: 'cloud:h1',
  cloud: plane,
} as unknown as BoxRecord;

async function propagate(): Promise<void> {
  await runPropagateStep({
    agent: 'claude',
    sourceBox: source,
    items: [{ rel: 'skills/s', label: 'skills/s', kind: 'dir' }],
    stage: async () => {},
    scopeFlag: 'all',
  });
}

beforeEach(() => {
  volumeWrites.length = 0;
  volumeReads.length = 0;
  out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('settings propagate to a docker box a control box built', () => {
  it('writes no volume here for it, and says it was skipped and where it is', async () => {
    boxes = [source, onHub];
    await propagate();
    expect(volumeWrites).toEqual([]);
    expect(out).toContain('skipped: on-hub is a docker box on the control box cp.example');
  });

  it('still writes the local docker boxes, without counting it among them', async () => {
    boxes = [source, onHub, { id: 'l1', name: 'local', provider: 'docker', projectRoot: '/p' }];
    await propagate();
    expect(volumeWrites).toEqual([
      { volume: 'agentbox-claude-config', label: 'docker boxes (shared volume): local' },
    ]);
  });
});

describe('download from a docker box a control box built', () => {
  it("refuses, never reading this machine's same-named volume", async () => {
    await expect(pullTransportForBox(onHub, 'claude')).rejects.toThrow(
      /on-hub is a docker box on the control box cp\.example/,
    );
    expect(volumeReads).toEqual([]);
  });

  it("reads a local docker box's volume as before", async () => {
    const local = {
      id: 'l1',
      name: 'local',
      provider: 'docker',
      agentConfigVolumes: { claude: 'agentbox-claude-config-x' },
    } as unknown as BoxRecord;
    const r = await pullTransportForBox(local, 'claude');
    expect(r.volume).toBe('agentbox-claude-config-x');
    expect(volumeReads).toEqual(['agentbox-claude-config-x']);
  });
});
