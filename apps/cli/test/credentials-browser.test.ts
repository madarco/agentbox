import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// apps/cli tests have no HOME isolation of their own.
process.env.HOME = mkdtempSync(join(tmpdir(), 'credentials-browser-'));
process.env.AGENTBOX_HOME = join(process.env.HOME, '.agentbox');

import { beforeEach, describe, expect, it, vi } from 'vitest';

// `credentials --local add|renew codex <name> --browser`: what reaches the
// login, and what is refused before it.
const logins: Array<{ agent: string; opts: Record<string, unknown> }> = [];
const fanOuts: unknown[] = [];
let accounts: Array<Record<string, unknown>> = [];

vi.mock('../src/commands/hub.js', () => ({
  resolveHubTarget: async () => ({ mode: 'local' }),
}));
vi.mock('../src/control-plane/with-hub.js', () => ({
  withHubClient: async (_o: unknown, fn: (c: unknown) => Promise<unknown>) =>
    fn({
      listAccounts: async () => ({
        accounts,
        agents: [
          { id: 'codex', kinds: ['login', 'api-key'] },
          { id: 'claude', kinds: ['login', 'setup-token', 'api-key'] },
        ],
      }),
    }),
}));
vi.mock('../src/agents/command/login.js', async (orig) => {
  const real = await orig<typeof import('../src/agents/command/login.js')>();
  const spec = (id: string, browserLogin: boolean): unknown => ({
    id,
    shortName: id === 'codex' ? 'Codex' : 'Claude',
    runtime: { browserLogin },
  });
  return {
    ...real,
    agentLoginSpec: (id: string) =>
      id === 'codex' ? spec('codex', true) : id === 'claude' ? spec('claude', false) : undefined,
    runAgentLogin: async (s: { id: string }, _args: string[], opts: Record<string, unknown>) => {
      logins.push({ agent: s.id, opts });
      return false;
    },
  };
});
vi.mock('../src/lib/login-fanout.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/login-fanout.js')>()),
  fanOutLoginTo: async (_agent: string, targets: unknown) => {
    fanOuts.push(targets);
  },
  fanOutLogin: async (...a: unknown[]) => {
    fanOuts.push(a);
  },
}));

const { addCommand, browserFlagProblem, renewCommand, setCredentialsLocal } =
  await import('../src/commands/credentials-manage.js');

beforeEach(() => {
  logins.length = 0;
  fanOuts.length = 0;
  accounts = [];
  setCredentialsLocal(true);
});

describe('browserFlagProblem', () => {
  it('a login on its own: none', () => {
    expect(browserFlagProblem({})).toBeNull();
  });
  it('not with a pasted kind', () => {
    expect(browserFlagProblem({ apiKey: true })).toMatch(/--api-key/);
    expect(browserFlagProblem({ setupToken: true })).toMatch(/--setup-token/);
    expect(browserFlagProblem({ replace: true })).toMatch(/--replace/);
  });
  it("not with claude's headless pair", () => {
    expect(browserFlagProblem({ headless: true })).toMatch(/--headless/);
    expect(browserFlagProblem({ code: 'abc' })).toMatch(/--code/);
  });
  it('not with --skip-sign-in', () => {
    expect(browserFlagProblem({ skipSignIn: true })).toMatch(/--skip-sign-in/);
  });
});

describe('credentials add --browser', () => {
  it('signs the named account in with the browser login (implies --login)', async () => {
    await addCommand('codex', 'work', { browser: true });
    expect(logins).toEqual([
      { agent: 'codex', opts: expect.objectContaining({ account: { id: 'work' }, browser: true }) },
    ]);
  });

  it('with --login too', async () => {
    await addCommand('codex/work', undefined, { login: true, browser: true });
    expect(logins[0]?.opts).toMatchObject({ account: { id: 'work' }, browser: true });
  });

  it('refuses it with an API key, before the hub or a login', async () => {
    await expect(addCommand('codex', 'work', { browser: true, apiKey: true })).rejects.toThrow(
      /--browser signs a login in/,
    );
    expect(logins).toEqual([]);
  });

  it('refuses it for an agent with no browser login', async () => {
    await expect(addCommand('claude', 'work', { browser: true })).rejects.toThrow(
      /--browser is not available for Claude/,
    );
    expect(logins).toEqual([]);
  });

  it('an existing login points at renew --browser', async () => {
    accounts = [{ agent: 'codex', id: 'work', kind: 'login', boxes: [] }];
    await expect(addCommand('codex', 'work', { browser: true })).rejects.toThrow(
      /credentials renew codex work --browser/,
    );
    expect(logins).toEqual([]);
  });

  it('never the default account', async () => {
    await expect(addCommand('codex', 'default', { browser: true })).rejects.toThrow(
      /agentbox codex login/,
    );
    expect(logins).toEqual([]);
  });
});

describe('credentials renew --browser', () => {
  it('signs the named account in again, then pushes that account, never the default', async () => {
    accounts = [
      { agent: 'codex', id: 'default', kind: 'login', boxes: [] },
      { agent: 'codex', id: 'work', kind: 'login', boxes: [] },
    ];
    await renewCommand('codex', 'work', { browser: true });
    expect(logins).toEqual([
      { agent: 'codex', opts: expect.objectContaining({ account: { id: 'work' }, browser: true }) },
    ]);
    expect(fanOuts).toEqual([[{ preferLocal: true, id: 'work' }]]);
  });

  it('refuses it for a pasted kind', async () => {
    accounts = [{ agent: 'codex', id: 'key', kind: 'api-key', boxes: [] }];
    await expect(renewCommand('codex', 'key', { browser: true })).rejects.toThrow(/not a login/);
    expect(logins).toEqual([]);
    expect(fanOuts).toEqual([]);
  });

  it('refuses it with --skip-sign-in before anything', async () => {
    accounts = [{ agent: 'codex', id: 'work', kind: 'login', boxes: [] }];
    await expect(
      renewCommand('codex', 'work', { browser: true, skipSignIn: true }),
    ).rejects.toThrow(/--skip-sign-in/);
    expect(logins).toEqual([]);
    expect(fanOuts).toEqual([]);
  });

  it('a failed browser sign-in pushes nothing', async () => {
    accounts = [{ agent: 'codex', id: 'work', kind: 'login', boxes: [] }];
    const login = await import('../src/agents/command/login.js');
    const spy = vi
      .spyOn(login, 'runAgentLogin')
      .mockRejectedValueOnce(new Error('port 1455 is already in use on this computer'));
    await expect(renewCommand('codex', 'work', { browser: true })).rejects.toThrow(/port 1455/);
    expect(fanOuts).toEqual([]);
    spy.mockRestore();
  });
});
