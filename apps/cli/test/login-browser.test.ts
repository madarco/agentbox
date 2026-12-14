import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// apps/cli tests have no HOME isolation of their own.
process.env.HOME = mkdtempSync(join(tmpdir(), 'login-browser-'));
process.env.AGENTBOX_HOME = join(process.env.HOME, '.agentbox');

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountConfigVolume } from '@agentbox/core';
import type { AgentCliSpec, SignInResult } from '@agentbox/cli-kit';

// `runAgentLogin` with `--browser`: the named account's volume and nothing
// else, and every failure drops a first add's half-created volume. Docker is
// faked at the package seams.
const events: string[] = [];
const dropped: Array<[string, string, string]> = [];
const captured: Array<{ account: { id: string }; volume: string }> = [];
let captureFails = false;

vi.mock('@agentbox/config', async (orig) => ({
  ...(await orig<typeof import('@agentbox/config')>()),
  loadEffectiveConfig: async () => ({ effective: { box: { image: 'agentbox/box:dev' } } }),
}));
vi.mock('@agentbox/sandbox-docker', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-docker')>()),
  ensureImage: async () => {
    events.push('ensureImage');
    return { ref: 'agentbox/box:dev-codex' };
  },
  dropOrphanAccountVolume: async (agent: string, id: string, volume: string) => {
    dropped.push([agent, id, volume]);
    return true;
  },
}));
vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  readAccounts: async () => ({ version: 1, accounts: [] }),
}));
vi.mock('../src/lib/account-login.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/account-login.js')>()),
  captureAccountLogin: async (_a: unknown, o: { account: { id: string }; volume: string }) => {
    if (captureFails) throw new Error('capture failed');
    captured.push(o);
  },
}));
vi.mock('../src/lib/login-fanout.js', async (orig) => ({
  ...(await orig<typeof import('../src/lib/login-fanout.js')>()),
  readDefaultVolumeLogin: async () => {
    events.push('readDefault');
    return null;
  },
  captureDefaultLogin: async () => {
    events.push('captureDefault');
    return true;
  },
}));
vi.mock('../src/commands/control-plane.js', () => ({
  syncAgentCredentialsIfChanged: async () => undefined,
}));

const { browserLoginProblem, runAgentLogin } = await import('../src/agents/command/login.js');

const SHARED = 'agentbox-codex-config';
const WORK = accountConfigVolume(SHARED, 'work');

interface SignInCall {
  image: string;
  args: string[];
  o: { passthrough?: boolean; volume?: string; browser?: boolean };
}

function codexSpec(
  result: SignInResult,
  over: Record<string, unknown> = {},
): {
  spec: AgentCliSpec;
  signIns: SignInCall[];
  volumes: Array<{ volume: string; account?: string }>;
} {
  const signIns: SignInCall[] = [];
  const volumes: Array<{ volume: string; account?: string }> = [];
  const spec = {
    id: 'codex',
    shortName: 'Codex',
    runtime: {
      sharedVolume: SHARED,
      supportsAccountLogin: true,
      browserLogin: true,
      loginNeedsTty: 'interactive-only',
      ensureVolume: (t: { volume: string }, o: { account?: string }) => {
        volumes.push({ volume: t.volume, ...(o.account ? { account: o.account } : {}) });
        return Promise.resolve({ created: true });
      },
      signIn: (image: string, args: string[], o: SignInCall['o']) => {
        signIns.push({ image, args, o });
        return Promise.resolve(result);
      },
      ...over,
    },
  } as unknown as AgentCliSpec;
  return { spec, signIns, volumes };
}

beforeEach(() => {
  events.length = 0;
  dropped.length = 0;
  captured.length = 0;
  captureFails = false;
});

describe('browserLoginProblem', () => {
  const { spec } = codexSpec({ ok: true });
  it('codex with no args: none', () => {
    expect(browserLoginProblem(spec, {})).toBeNull();
  });
  it('an agent without a browser login refuses it', () => {
    const { spec: claude } = codexSpec({ ok: true }, { browserLogin: undefined });
    expect(browserLoginProblem({ ...claude, shortName: 'Claude' }, {})).toMatch(
      /--browser is not available for Claude/,
    );
  });
  it('--interactive and login args are refused with it', () => {
    expect(browserLoginProblem(spec, { interactive: true })).toMatch(/--interactive/);
    expect(browserLoginProblem(spec, { args: ['--api-key'] })).toMatch(/no extra login args/);
  });
});

describe('runAgentLogin --browser for a named account', () => {
  it("signs into the account's own volume and captures it there, never the default", async () => {
    const { spec, signIns, volumes } = codexSpec({ ok: true });
    await expect(runAgentLogin(spec, [], { account: { id: 'work' }, browser: true })).resolves.toBe(
      false,
    );
    expect(signIns).toEqual([
      {
        image: 'agentbox/box:dev-codex',
        args: [],
        o: { passthrough: false, volume: WORK, browser: true },
      },
    ]);
    expect(volumes).toEqual([{ volume: WORK, account: 'work' }]);
    expect(captured).toEqual([expect.objectContaining({ account: { id: 'work' }, volume: WORK })]);
    expect(dropped).toEqual([]);
    expect(events).not.toContain('readDefault');
    expect(events).not.toContain('captureDefault');
  });

  it('a failed sign-in (port in use, denied, timeout, no new login) drops the half-created volume', async () => {
    for (const error of [
      'port 1455 is already in use on this computer',
      'codex login exited with code 1',
      'timed out waiting for the browser sign-in (10 min)',
      'codex login exited without writing a new login',
    ]) {
      dropped.length = 0;
      const { spec } = codexSpec({ ok: false, error });
      await expect(
        runAgentLogin(spec, [], { account: { id: 'work' }, browser: true }),
      ).rejects.toThrow(error);
      expect(dropped).toEqual([['codex', 'work', WORK]]);
      expect(captured).toEqual([]);
    }
  });

  it('a cancel drops it too, and says cancelled', async () => {
    const { spec } = codexSpec({ ok: false, cancelled: true, error: 'sign-in cancelled' });
    await expect(
      runAgentLogin(spec, [], { account: { id: 'work' }, browser: true }),
    ).rejects.toThrow('sign-in cancelled');
    expect(dropped).toEqual([['codex', 'work', WORK]]);
  });

  it('a capture that fails after the sign-in drops it as well', async () => {
    captureFails = true;
    const { spec } = codexSpec({ ok: true });
    await expect(
      runAgentLogin(spec, [], { account: { id: 'work' }, browser: true }),
    ).rejects.toThrow('capture failed');
    expect(dropped).toEqual([['codex', 'work', WORK]]);
  });

  it('refuses --browser for an agent without one before any image or volume work', async () => {
    const { spec, signIns, volumes } = codexSpec({ ok: true }, { browserLogin: undefined });
    await expect(
      runAgentLogin(spec, [], { account: { id: 'work' }, browser: true }),
    ).rejects.toThrow(/--browser is not available/);
    expect(events).toEqual([]);
    expect(signIns).toEqual([]);
    expect(volumes).toEqual([]);
  });

  it('refuses --browser with --interactive before any work', async () => {
    const { spec, signIns } = codexSpec({ ok: true });
    await expect(
      runAgentLogin(spec, [], { account: { id: 'work' }, browser: true, interactive: true }),
    ).rejects.toThrow(/--interactive/);
    expect(events).toEqual([]);
    expect(signIns).toEqual([]);
  });
});

describe('runAgentLogin --browser for the default account', () => {
  it('signs into the shared volume and captures it as the default login', async () => {
    const { spec, signIns, volumes } = codexSpec({ ok: true });
    await expect(runAgentLogin(spec, [], { browser: true })).resolves.toBe(true);
    expect(signIns[0]?.o).toEqual({ passthrough: false, browser: true });
    expect(volumes).toEqual([{ volume: SHARED }]);
    expect(events).toContain('captureDefault');
    expect(captured).toEqual([]);
    expect(dropped).toEqual([]);
  });
});
