import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoopbackLoginResult } from '@agentbox/cli-kit';

// codexRuntime.signIn({ browser }): the browser flow, mapped to a SignInResult,
// never the device-code flow and never a fallback to it.
const browserCalls: Array<{ image: string; volume: string }> = [];
let next: LoopbackLoginResult = { ok: true };
vi.mock('../src/cli/browser-login.js', () => ({
  runCodexBrowserLogin: (o: { image: string; volume: string }) => {
    browserCalls.push(o);
    return Promise.resolve(next);
  },
}));
const guided = vi.fn();
vi.mock('@agentbox/cli-kit', async (orig) => ({
  ...(await orig<typeof import('@agentbox/cli-kit')>()),
  runGuidedLogin: (...a: unknown[]) => {
    guided(...a);
    return Promise.resolve({ ok: true });
  },
}));

const { codexRuntime } = await import('../src/cli/runtime.js');

beforeEach(() => {
  browserCalls.length = 0;
  guided.mockReset();
  next = { ok: true };
});

describe('codexRuntime.signIn with browser', () => {
  it('declares the browser login', () => {
    expect(codexRuntime.browserLogin).toBe(true);
  });

  it("signs into the named account's volume", async () => {
    await expect(
      codexRuntime.signIn('img', [], { browser: true, volume: 'agentbox-codex-config-work' }),
    ).resolves.toEqual({ ok: true });
    expect(browserCalls).toEqual([{ image: 'img', volume: 'agentbox-codex-config-work' }]);
    expect(guided).not.toHaveBeenCalled();
  });

  it('the default login signs into the shared volume', async () => {
    await codexRuntime.signIn('img', [], { browser: true });
    expect(browserCalls[0]?.volume).toBe('agentbox-codex-config');
  });

  it('a failure is a failure: no device-code fallback', async () => {
    next = {
      ok: false,
      reason: 'port-in-use',
      error: 'port 1455 is already in use on this computer',
    };
    await expect(codexRuntime.signIn('img', [], { browser: true, volume: 'v' })).resolves.toEqual({
      ok: false,
      error: 'port 1455 is already in use on this computer',
    });
    expect(guided).not.toHaveBeenCalled();
  });

  it('a cancel is reported as cancelled', async () => {
    next = { ok: false, reason: 'cancelled', error: 'sign-in cancelled' };
    await expect(
      codexRuntime.signIn('img', [], { browser: true, volume: 'v' }),
    ).resolves.toMatchObject({
      ok: false,
      cancelled: true,
    });
  });

  it('refuses login args and --interactive with it, before running anything', async () => {
    await expect(
      codexRuntime.signIn('img', ['--api-key'], { browser: true }),
    ).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      codexRuntime.signIn('img', [], { browser: true, passthrough: true }),
    ).resolves.toMatchObject({ ok: false });
    expect(browserCalls).toEqual([]);
  });
});
