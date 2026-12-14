import { beforeEach, describe, expect, it, vi } from 'vitest';

// `credentials use --global` against a remote hub: this PC's config, plus the
// person's own default on a hub with users (PUT /accounts/default is per person).
const calls: Array<Record<string, unknown>> = [];
let accounts: Array<Record<string, unknown>> = [];
const configWrites: unknown[][] = [];

vi.mock('../src/commands/hub.js', () => ({
  resolveHubTarget: async () => ({ mode: 'remote', onThisMachine: false }),
}));
vi.mock('../src/control-plane/with-hub.js', () => ({
  withHubClient: async (_o: unknown, fn: (c: unknown) => Promise<unknown>) =>
    fn({
      listAccounts: async () => ({ accounts, agents: [{ id: 'claude', kinds: ['login'] }] }),
      setAccountDefault: async (body: Record<string, unknown>) => {
        calls.push(body);
        return {};
      },
    }),
}));
vi.mock('@agentbox/config', async (orig) => ({
  ...(await orig<typeof import('@agentbox/config')>()),
  loadEffectiveConfig: async () => ({ layers: { project: { values: {} } } }),
  setConfigValue: async (...a: unknown[]) => void configWrites.push(['set', ...a]),
  unsetConfigValue: async (...a: unknown[]) => void configWrites.push(['unset', ...a]),
  tryGetMachineId: () => 'm-pc',
}));
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  accountDefaults: () => ({}),
}));

const { useCommand } = await import('../src/commands/credentials-manage.js');

beforeEach(() => {
  calls.length = 0;
  configWrites.length = 0;
});

describe('credentials use --global on a remote hub', () => {
  it("on a hub with users, also sets the person's own default there, by the hub's id", async () => {
    accounts = [
      {
        agent: 'claude',
        id: 'work_2',
        kind: 'login',
        owner: { id: 'u-b', name: 'Bo' },
        importedFrom: [{ machine: 'm-pc', id: 'work' }],
        boxes: [],
      },
    ];
    await useCommand('claude', 'work', { global: true });
    expect(configWrites[0]?.slice(0, 4)).toEqual(['set', 'global', 'claude.account', 'work']);
    expect(calls).toEqual([{ agent: 'claude', account: 'work_2', scope: 'global' }]);
  });

  it('clears it there too', async () => {
    await useCommand('claude', undefined, { global: true, clear: true });
    expect(calls).toEqual([{ agent: 'claude', account: null, scope: 'global' }]);
  });

  it('leaves a hub without users alone (its default is the hub config, not a person)', async () => {
    accounts = [{ agent: 'claude', id: 'work', kind: 'login', boxes: [] }];
    await useCommand('claude', 'work', { global: true });
    expect(calls).toEqual([]);
  });

  it('a project setting stays on this PC', async () => {
    accounts = [
      { agent: 'claude', id: 'work', kind: 'login', owner: { id: 'u-b', name: 'Bo' }, boxes: [] },
    ];
    await useCommand('claude', 'work', {});
    expect(calls).toEqual([]);
    expect(configWrites[0]?.[1]).toBe('project');
  });
});
