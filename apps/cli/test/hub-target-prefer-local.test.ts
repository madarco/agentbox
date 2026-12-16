import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mutable IO the mocks read. Hoisted so the vi.mock factories can close over it.
const state = {
  controlPlaneUrl: '' as string,
  loopback: null as string | null,
  hubPort: 8787,
  hubToken: 'LOCAL_TOKEN',
  apiKey: 'API_KEY',
  deployPath: '/nonexistent/deploy.json',
};

// Override ONLY the IO resolveHubTarget touches; spread the real modules so every
// other transitive importer keeps working (no wholesale module replacement).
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

import { hubCommand, resolveHubTarget } from '../src/commands/hub.js';

describe('resolveHubTarget preferLocal', () => {
  beforeEach(() => {
    state.controlPlaneUrl = '';
    state.loopback = null;
    delete process.env.AGENTBOX_HUB_API_KEY;
  });
  afterEach(() => {
    delete process.env.AGENTBOX_HUB_API_KEY;
  });

  it('on a `hub expose`-d machine, preferLocal keeps the LOOPBACK target + API key (not the plain token)', async () => {
    // The bug: an exposed machine runs the password profile, so the plain local
    // hub token would 401. preferLocal must reuse the loopback branch.
    state.loopback = 'http://127.0.0.1:8787';
    state.controlPlaneUrl = 'https://cp.example';
    const t = await resolveHubTarget(undefined, { preferLocal: true });
    expect(t).toEqual({
      mode: 'remote',
      url: 'http://127.0.0.1:8787',
      token: 'API_KEY',
      onThisMachine: true,
    });
  });

  it('not exposed + a control box configured: preferLocal falls back to the plain local hub', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    const t = await resolveHubTarget(undefined, { preferLocal: true });
    expect(t).toEqual({
      mode: 'local',
      url: 'http://127.0.0.1:8787',
      token: 'LOCAL_TOKEN',
      onThisMachine: true,
    });
  });

  it('without preferLocal, a configured control box wins (the default remote target)', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    const t = await resolveHubTarget(undefined);
    expect(t).toEqual({
      mode: 'remote',
      url: 'https://cp.example',
      token: 'API_KEY',
      onThisMachine: false,
    });
  });

  it('no control box and not exposed: the plain local hub regardless of preferLocal', async () => {
    const t = await resolveHubTarget(undefined, { preferLocal: true });
    expect(t).toEqual({
      mode: 'local',
      url: 'http://127.0.0.1:8787',
      token: 'LOCAL_TOKEN',
      onThisMachine: true,
    });
  });
});

describe('onThisMachine (what `agentbox hub` branches on)', () => {
  beforeEach(() => {
    state.controlPlaneUrl = '';
    state.loopback = null;
    delete process.env.AGENTBOX_HUB_API_KEY;
  });

  it('is false only for a control box that is somewhere else', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    expect((await resolveHubTarget()).onThisMachine).toBe(false);
  });

  it('is true for a `hub expose`-d machine, though the target is remote-shaped', async () => {
    // The distinction `mode` cannot make: this hub IS the control box AND is a
    // process here, so `agentbox hub` must start it rather than open it.
    state.loopback = 'http://127.0.0.1:8787';
    state.controlPlaneUrl = 'https://cp.example';
    const t = await resolveHubTarget();
    expect(t.mode).toBe('remote');
    expect(t.onThisMachine).toBe(true);
  });

  it('is true for the plain local hub', async () => {
    expect((await resolveHubTarget()).onThisMachine).toBe(true);
  });
});

describe('`agentbox hub target --local`', () => {
  beforeEach(() => {
    state.controlPlaneUrl = '';
    state.loopback = null;
    delete process.env.AGENTBOX_HUB_API_KEY;
  });

  /** Run the subcommand and capture what it printed. */
  async function target(argv: string[]): Promise<string> {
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

  // One test, in this order: commander keeps an option's value on the command
  // instance, so a second parse without `--local` would still see the first.
  it('answers the control box by default and this machine with --local', async () => {
    state.controlPlaneUrl = 'https://cp.example';
    expect(JSON.parse(await target(['--json']))).toMatchObject({
      mode: 'remote',
      url: 'https://cp.example',
      onThisMachine: false,
    });
    // The tray reads this to retry a `wrong_host` refusal naming its own host.
    expect(JSON.parse(await target(['--json', '--local']))).toEqual({
      mode: 'local',
      url: 'http://127.0.0.1:8787',
      token: 'LOCAL_TOKEN',
      onThisMachine: true,
    });
  });
});

describe('a CLI child of a deployed control box hub', () => {
  beforeEach(() => {
    state.controlPlaneUrl = '';
    state.loopback = null;
    process.env.AGENTBOX_HUB_WORKER = 'on';
    process.env.AGENTBOX_HUB_PORT = '8787';
    process.env.AGENTBOX_HUB_API_KEY = 'DEPLOYED_KEY';
  });
  afterEach(() => {
    delete process.env.AGENTBOX_HUB_WORKER;
    delete process.env.AGENTBOX_HUB_PORT;
    delete process.env.AGENTBOX_HUB_EXPOSED;
    delete process.env.AGENTBOX_HUB_API_KEY;
  });

  // Regression: the child resolved the plain local hub, found no hub token and
  // restarted the deployed hub as a localhost one to mint one.
  it('reaches its own hub on loopback with the inherited API key, with or without preferLocal', async () => {
    const want = {
      mode: 'remote',
      url: 'http://127.0.0.1:8787',
      token: 'DEPLOYED_KEY',
      onThisMachine: true,
    };
    expect(await resolveHubTarget(undefined, { preferLocal: true })).toEqual(want);
    state.controlPlaneUrl = 'https://elsewhere.example';
    expect(await resolveHubTarget(undefined)).toEqual(want);
  });

  it('an exposed hub keeps its own loopback branch', async () => {
    process.env.AGENTBOX_HUB_EXPOSED = '1';
    state.loopback = 'http://127.0.0.1:8790';
    const t = await resolveHubTarget(undefined, { preferLocal: true });
    expect(t.url).toBe('http://127.0.0.1:8790');
  });
});
