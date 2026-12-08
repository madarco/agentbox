import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A CLI child of a deployed control box's hub (a box's `checkpoint create` RPC,
 * the create worker, `docker exec`) must never stop, restart or replace that
 * hub. Regression: the child saw a `hetzner`-profile hub where it expected a
 * `localhost` one, SIGTERMed it and spawned a plain localhost hub with a fresh
 * token gate, which locked every enrolled device out.
 */
const health = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }));
const calls = vi.hoisted(() => ({ killed: [] as number[] }));

vi.mock('../src/hub-process.js', async (orig) => {
  const actual = await orig<typeof import('../src/hub-process.js')>();
  return {
    ...actual,
    fetchHealthz: vi.fn(async () => health.value),
    pingHealthz: vi.fn(async () => health.value !== null),
    processAlive: vi.fn(async () => true),
    killPid: vi.fn(async (pid: number) => {
      calls.killed.push(pid);
    }),
  };
});

const { ensureHub, stopHub } = await import('../src/hub-lifecycle.js');
const { DeployedHubLifecycleError, deployedHubApiTarget, refuseOnDeployedHub } =
  await import('../src/deployed-hub.js');
const { relayPort, resetRelayPort } = await import('../src/relay-port.js');

const DEPLOYED_KEYS = [
  'AGENTBOX_HUB_WORKER',
  'AGENTBOX_HUB_EXPOSED',
  'AGENTBOX_HUB_PORT',
  'AGENTBOX_HUB_API_KEY',
  'AGENTBOX_CLI_VERSION',
] as const;

beforeEach(() => {
  calls.killed = [];
  health.value = null;
  for (const k of DEPLOYED_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of DEPLOYED_KEYS) delete process.env[k];
  resetRelayPort();
});

function deployed(): void {
  process.env.AGENTBOX_HUB_WORKER = 'on';
  process.env.AGENTBOX_HUB_PORT = '8790';
  process.env.AGENTBOX_HUB_API_KEY = 'API_KEY';
}

describe('ensureHub in a deployed control box', () => {
  it('reuses the running hetzner hub instead of reclaiming it for the localhost profile', async () => {
    deployed();
    process.env.AGENTBOX_CLI_VERSION = '2.0.0';
    // Profile AND version differ from what a plain CLI would want: both used to
    // trigger a reclaim.
    health.value = { ok: true, ui: true, profile: 'hetzner', version: '1.0.0', pid: 1 };
    const ep = await ensureHub();
    expect(calls.killed).toEqual([]);
    expect(ep.port).toBe(8790);
    expect(relayPort()).toBe(8790);
    // A deployed hub has no token gate; never hand out a stale token file.
    expect(ep.token).toBeNull();
    expect(ep.openUrl).toBe('http://127.0.0.1:8790');
  });

  it('refuses to spawn a replacement when the hub is not answering', async () => {
    deployed();
    health.value = null;
    await expect(ensureHub()).rejects.toBeInstanceOf(DeployedHubLifecycleError);
    expect(calls.killed).toEqual([]);
  }, 10_000);
});

describe('stopHub in a deployed control box', () => {
  it('refuses, without signalling anything', async () => {
    deployed();
    await expect(stopHub()).rejects.toBeInstanceOf(DeployedHubLifecycleError);
    expect(calls.killed).toEqual([]);
  });
});

describe('refuseOnDeployedHub', () => {
  it('lets a PC and an exposed hub through', () => {
    expect(() => refuseOnDeployedHub('stop the hub', {})).not.toThrow();
    expect(() =>
      refuseOnDeployedHub('stop the hub', {
        AGENTBOX_HUB_WORKER: 'on',
        AGENTBOX_HUB_EXPOSED: '1',
      }),
    ).not.toThrow();
  });

  it('throws on a deployed hub', () => {
    expect(() => refuseOnDeployedHub('stop the hub', { AGENTBOX_HUB_WORKER: 'on' })).toThrow(
      DeployedHubLifecycleError,
    );
  });
});

describe('deployedHubApiTarget', () => {
  it('is the hub on loopback, on its own port, with the key it was started with', () => {
    expect(
      deployedHubApiTarget({
        AGENTBOX_HUB_WORKER: 'on',
        AGENTBOX_HUB_PORT: '8790',
        AGENTBOX_HUB_API_KEY: 'K',
      }),
    ).toEqual({ url: 'http://127.0.0.1:8790', apiKey: 'K' });
  });

  it('is null on a PC and on an exposed hub (which has its own loopback branch)', () => {
    expect(deployedHubApiTarget({})).toBeNull();
    expect(
      deployedHubApiTarget({ AGENTBOX_HUB_WORKER: 'on', AGENTBOX_HUB_EXPOSED: '1' }),
    ).toBeNull();
  });
});
