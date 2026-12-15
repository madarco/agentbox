import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubOwned } from '@agentbox/core';

// Mutable IO the mocks read (same seams as hub-target-prefer-local.test.ts).
const state = {
  controlPlaneUrl: '' as string,
  loopback: null as string | null,
  hubPort: 8787,
  hubToken: 'LOCAL_TOKEN',
  apiKey: 'API_KEY',
  deployPath: '/nonexistent/deploy.json',
  records: [] as (HubOwned & { id: string })[],
};

vi.mock('@agentbox/config', async (orig) => ({
  ...(await orig<typeof import('@agentbox/config')>()),
  loadEffectiveConfig: async () => ({
    effective: {
      relay: { controlPlaneUrl: state.controlPlaneUrl },
      hub: { active: '', default: '' },
    },
    layers: { global: { values: { relay: { controlPlaneUrl: state.controlPlaneUrl } } } },
    sources: {},
  }),
  loadGlobalConfigValues: async () => ({ relay: { controlPlaneUrl: state.controlPlaneUrl } }),
}));
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  getHubStatus: async () => ({ port: state.hubPort, token: state.hubToken }),
  relayPort: () => state.hubPort,
  readHubToken: async () => state.hubToken,
  // No registry, and a deploy record only when the test exposes this machine.
  readHubRegistry: () => [],
  controlPlaneDeployPath: () => state.deployPath,
  readState: async () => ({ version: 1, boxes: state.records }),
}));
vi.mock('../src/commands/control-plane.js', async (orig) => ({
  ...(await orig<typeof import('../src/commands/control-plane.js')>()),
  localExposedLoopbackUrl: async () => state.loopback,
}));
vi.mock('../src/control-plane/env-file.js', async (orig) => ({
  ...(await orig<typeof import('../src/control-plane/env-file.js')>()),
  loadControlPlaneEnv: () => {
    process.env.AGENTBOX_HUB_API_KEY = state.apiKey;
  },
}));

/**
 * Run `hub target <argv>` on a fresh module graph (commander keeps an option's
 * value on the command instance between parses) and capture stdout verbatim.
 */
async function target(argv: string[]): Promise<string> {
  vi.resetModules();
  const { hubCommand } = await import('../src/commands/hub.js');
  let out = '';
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    await hubCommand.parseAsync(['node', 'agentbox', 'target', ...argv]);
  } finally {
    write.mockRestore();
  }
  return out;
}

const local = {
  mode: 'local',
  url: 'http://127.0.0.1:8787',
  token: 'LOCAL_TOKEN',
  onThisMachine: true,
};

beforeEach(() => {
  state.deployPath = '/nonexistent/deploy.json';
  state.controlPlaneUrl = '';
  state.loopback = null;
  state.records = [];
  delete process.env.AGENTBOX_HUB_API_KEY;
});

describe('`agentbox hub target --json --all`', () => {
  it('no control box: one active local entry', async () => {
    expect(await target(['--json', '--all'])).toBe(
      JSON.stringify([{ name: 'local', ...local, active: true, controlBox: false }]) + '\n',
    );
  });

  it('a control box elsewhere: remote active, then local with the boxes it owns', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    state.records = [
      { id: 'vz-1', provider: 'vz' },
      { id: 'd-1', provider: 'docker' },
      // An adopted docker:hub copy and a cloud box sit in state.json too: not counted.
      { id: 'rd-1', provider: 'remote-docker', cloud: { controlPlaneUrl: 'https://cp.example' } },
      { id: 'e-1', provider: 'e2b' },
    ];
    // Wire key order is part of the contract the tray decodes.
    expect(await target(['--json', '--all'])).toBe(
      JSON.stringify([
        {
          name: 'remote',
          mode: 'remote',
          url: 'https://cp.example',
          token: 'API_KEY',
          onThisMachine: false,
          active: true,
          controlBox: true,
        },
        { name: 'local', ...local, active: false, controlBox: false, localBoxes: 2 },
      ]) + '\n',
    );
  });

  it('the control box is this machine (`hub expose`): one entry', async () => {
    state.loopback = 'http://127.0.0.1:8787';
    state.controlPlaneUrl = 'https://cp.example';
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    // The exposed record names the control box's box-facing URL: it is `local`.
    const dir = mkdtempSync(join(tmpdir(), 'hub-target-all-'));
    state.deployPath = join(dir, 'deploy.json');
    writeFileSync(
      state.deployPath,
      JSON.stringify({ provider: 'local', publicUrl: 'https://cp.example' }),
    );
    expect(JSON.parse(await target(['--json', '--all']))).toEqual([
      {
        name: 'local',
        mode: 'remote',
        url: 'http://127.0.0.1:8787',
        token: 'API_KEY',
        onThisMachine: true,
        active: true,
        controlBox: false,
      },
    ]);
  });

  it('`--json` and `--json --local` are unchanged (older trays, the manager retry)', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    state.records = [{ id: 'vz-1', provider: 'vz' }];
    expect(await target(['--json'])).toBe(
      JSON.stringify({
        mode: 'remote',
        url: 'https://cp.example',
        token: 'API_KEY',
        onThisMachine: false,
      }) + '\n',
    );
    expect(await target(['--json', '--local'])).toBe(JSON.stringify(local) + '\n');
  });
});

describe('hubTargetsFrom', () => {
  it('collapses to one entry when both resolve to the same hub', async () => {
    const { hubTargetsFrom } = await import('../src/control-plane/hub-targets.js');
    const remoteShaped = { ...local, mode: 'remote' as const, onThisMachine: false };
    expect(hubTargetsFrom(remoteShaped, remoteShaped, 3)).toHaveLength(1);
    expect(hubTargetsFrom(remoteShaped, null, 3)).toEqual([
      { name: 'remote', ...remoteShaped, active: true, controlBox: false },
    ]);
  });
});
