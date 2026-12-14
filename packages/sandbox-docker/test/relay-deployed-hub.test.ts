import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * On a deployed control box the relay IS the container's hub. `ensureRelay`
 * (called by every create the hub worker runs) must reuse it whatever version
 * it reports, and `stopRelay` must refuse: neither may hand it to `ensureHub`
 * or signal it.
 */
const health = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }));
const calls = vi.hoisted(() => ({ ensureHub: 0, killed: [] as number[] }));

vi.mock('@agentbox/sandbox-core', async (orig) => {
  const actual = await orig<typeof import('@agentbox/sandbox-core')>();
  return {
    ...actual,
    fetchHealthz: vi.fn(async () => health.value),
    pingHealthz: vi.fn(async () => health.value !== null),
    portIsOccupied: vi.fn(async () => false),
    processAlive: vi.fn(async () => true),
    killPid: vi.fn(async (pid: number) => {
      calls.killed.push(pid);
    }),
    ensureHub: vi.fn(async () => {
      calls.ensureHub++;
      return { url: '', hostUrl: '', port: 8787 };
    }),
  };
});
vi.mock('../src/docker.js', () => ({
  containerExists: vi.fn(async () => false),
  removeContainer: vi.fn(async () => {}),
}));

const { ensureRelay, stopRelay } = await import('../src/relay.js');
const { DeployedHubLifecycleError, resetRelayPort } = await import('@agentbox/sandbox-core');

beforeEach(() => {
  calls.ensureHub = 0;
  calls.killed = [];
  process.env.AGENTBOX_HUB_WORKER = 'on';
  process.env.AGENTBOX_HUB_PORT = '8787';
  process.env.AGENTBOX_CLI_VERSION = '2.0.0';
});
afterEach(() => {
  delete process.env.AGENTBOX_HUB_WORKER;
  delete process.env.AGENTBOX_HUB_PORT;
  resetRelayPort();
});

describe('ensureRelay on a deployed control box', () => {
  it('reuses a version-mismatched hub instead of handing it to ensureHub', async () => {
    health.value = { ok: true, ui: true, cliEntry: true, version: '1.0.0', pid: 1 };
    const ep = await ensureRelay();
    expect(ep.hostUrl).toBe('http://127.0.0.1:8787');
    expect(calls.ensureHub).toBe(0);
    expect(calls.killed).toEqual([]);
  });

  it('does not spawn a relay when the hub is down', async () => {
    health.value = null;
    await ensureRelay();
    expect(calls.ensureHub).toBe(0);
    expect(calls.killed).toEqual([]);
  });
});

describe('stopRelay on a deployed control box', () => {
  it('refuses', async () => {
    await expect(stopRelay()).rejects.toBeInstanceOf(DeployedHubLifecycleError);
    expect(calls.killed).toEqual([]);
  });
});
