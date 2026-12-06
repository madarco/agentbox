import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  docker: vi.fn(),
  run: vi.fn(),
  read: vi.fn(),
  forward: vi.fn(),
  close: vi.fn(),
  info: vi.fn(),
}));
vi.mock('execa', () => ({ execa: fake.docker }));
vi.mock('@agentbox/sandbox-docker', () => ({ readDockerVolumeFiles: fake.read }));
vi.mock('../src/docker-sync.js', () => ({ SHARED_CODEX_VOLUME: 'agentbox-codex-config' }));
vi.mock('../src/cli/browser-callback.js', () => ({ startCodexCallbackForwarder: fake.forward }));
vi.mock('@agentbox/cli-kit', async (original) => ({
  ...(await original<typeof import('@agentbox/cli-kit')>()),
  runAgentLogin: fake.run,
  log: { info: fake.info },
}));

import {
  CODEX_BROWSER_LOGIN_SPEC,
  codexBrowserCallbackPort,
  signInToCodexBrowser,
} from '../src/cli/browser-login.js';

type NativeLogin = Parameters<typeof import('@agentbox/cli-kit').runAgentLogin>[0];
const ID = 'a'.repeat(64);
const VOLUME = 'agentbox-codex-config-acct-browser_test';
const FRESH = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: {
    access_token: 'synthetic-access',
    id_token: 'synthetic-id',
    refresh_token: 'synthetic-refresh',
  },
});
const authUrl = (port = 1455, host = 'localhost'): string => {
  const url = new URL('https://auth.openai.com/oauth/authorize');
  url.search = new URLSearchParams({
    response_type: 'code',
    state: 'synthetic-state',
    code_challenge: 'synthetic-challenge',
    code_challenge_method: 'S256',
    redirect_uri: `http://${host}:${String(port)}/auth/callback`,
  }).toString();
  return url.toString();
};

beforeEach(() => {
  for (const fn of Object.values(fake)) fn.mockReset();
  fake.read.mockResolvedValueOnce({ 'auth.json': null }).mockResolvedValue({ 'auth.json': FRESH });
  fake.docker.mockImplementation(async (_file: string, args: string[]) => ({
    exitCode: 0,
    stdout: args[0] === 'create' ? ID : '',
    stderr: '',
    timedOut: false,
  }));
  fake.close.mockResolvedValue(undefined);
  fake.forward.mockResolvedValue({ close: fake.close });
  fake.run.mockImplementation(async (opts: NativeLogin) => {
    opts.onPhase('awaiting-approval', { url: authUrl() });
    await Promise.resolve();
    return { ok: await opts.verify(), exitCode: 0 };
  });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe('Codex browser authorization URL', () => {
  it('recognizes a complete native PKCE URL and its registered callback port', () => {
    for (const port of [1455, 1457]) {
      const url = authUrl(port);
      expect(codexBrowserCallbackPort(url)).toBe(port);
      expect(CODEX_BROWSER_LOGIN_SPEC.detect(`Open this URL:\n${url}\n`)).toEqual({
        kind: 'browser-only',
        url,
      });
      expect(CODEX_BROWSER_LOGIN_SPEC.detect(`Open this URL:\n${url}`)).toBeNull();
    }
  });

  it('does not accept device codes, non-loopback callbacks, or arbitrary ports', () => {
    expect(
      CODEX_BROWSER_LOGIN_SPEC.detect('https://auth.openai.com/codex/device\nABCD-EFGH\n'),
    ).toBeNull();
    for (const url of [
      authUrl(1455, 'example.com'),
      authUrl(9000),
      authUrl().replace('S256', 'plain'),
    ]) {
      expect(codexBrowserCallbackPort(url)).toBeNull();
      expect(CODEX_BROWSER_LOGIN_SPEC.detect(`${url}\n`)).toEqual({
        kind: 'unsupported',
        reason: 'Codex printed an unsupported browser callback URL.',
      });
    }
  });
});

describe('isolated Codex browser login', () => {
  it('uses the named volume and file storage, relays only the printed callback, and removes its helper', async () => {
    expect(await signInToCodexBrowser('login-image', VOLUME)).toEqual({ ok: true });
    const create = fake.docker.mock.calls[0]![1] as string[];
    expect(create[0]).toBe('create');
    expect(create).toContain(`${VOLUME}:/home/vscode/.codex`);
    expect(create.slice(-4)).toEqual(['login-image', 'node', '-e', 'setInterval(() => {}, 60000)']);
    expect(create).not.toContain('--device-auth');
    expect(create).not.toContain('--network');
    expect(fake.docker.mock.calls[1]![1]).toEqual(['start', ID]);
    expect(fake.run.mock.calls[0]![0].dockerArgv).toEqual([
      'exec',
      '-it',
      '--user',
      'vscode',
      ID,
      'codex',
      '-c',
      'cli_auth_credentials_store="file"',
      'login',
    ]);
    expect(fake.forward).toHaveBeenCalledWith(ID, 1455, expect.any(Function));
    expect(fake.read.mock.calls.every(([volume]) => volume === VOLUME)).toBe(true);
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.close.mock.invocationCallOrder[0]).toBeLessThan(
      fake.docker.mock.invocationCallOrder.at(-1)!,
    );
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
    expect(process.stdout.write).toHaveBeenCalledWith(`\n  ${authUrl()}\n\n`);
    expect(JSON.stringify(fake.info.mock.calls)).not.toContain('synthetic-access');
  });

  it('reports callback cleanup failure after a successful login and still removes its helper', async () => {
    const sigint = process.listeners('SIGINT');
    const sigterm = process.listeners('SIGTERM');
    fake.close.mockRejectedValue(new Error('synthetic callback cleanup failure'));

    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({
      ok: false,
      error: 'Could not close the owned Codex browser callback.',
    });
    await expect(fake.run.mock.results[0]!.value).resolves.toEqual({ ok: true, exitCode: 0 });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
    expect(process.listeners('SIGINT')).toEqual(sigint);
    expect(process.listeners('SIGTERM')).toEqual(sigterm);
  });

  it('reports helper removal failure after a successful login and removes its signal listeners', async () => {
    const sigint = process.listeners('SIGINT');
    const sigterm = process.listeners('SIGTERM');
    fake.docker.mockImplementation(async (_file: string, args: string[]) => ({
      exitCode: args[0] === 'rm' ? 1 : 0,
      stdout: args[0] === 'create' ? ID : '',
      stderr: '',
      timedOut: false,
    }));

    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({
      ok: false,
      error: 'Could not remove the owned Codex login helper; check Docker before retrying.',
    });
    await expect(fake.run.mock.results[0]!.value).resolves.toEqual({ ok: true, exitCode: 0 });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
    expect(process.listeners('SIGINT')).toEqual(sigint);
    expect(process.listeners('SIGTERM')).toEqual(sigterm);
  });

  it('uses a fallback callback only when native Codex selected it', async () => {
    fake.run.mockImplementation(async (opts: NativeLogin) => {
      opts.onPhase('awaiting-approval', { url: authUrl(1457, '127.0.0.1') });
      return { ok: await opts.verify(), exitCode: 0 };
    });
    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({ ok: true });
    expect(fake.forward).toHaveBeenCalledOnce();
    expect(fake.forward).toHaveBeenCalledWith(ID, 1457, expect.any(Function));
  });

  it('rejects the default volume before reading credentials or creating a helper', async () => {
    await expect(signInToCodexBrowser('image', 'agentbox-codex-config')).rejects.toThrow(
      'named account volume',
    );
    expect(fake.read).not.toHaveBeenCalled();
    expect(fake.docker).not.toHaveBeenCalled();
  });

  it('fails closed when the selected volume cannot be read before renewal', async () => {
    fake.read.mockReset().mockRejectedValue(new Error('synthetic Docker transport failure'));
    expect((await signInToCodexBrowser('image', VOLUME)).ok).toBe(false);
    expect(fake.run).not.toHaveBeenCalled();
    expect(fake.docker).not.toHaveBeenCalled();
  });

  it('removes its created helper when Docker cannot start it', async () => {
    fake.docker.mockImplementation(async (_file: string, args: string[]) => ({
      exitCode: args[0] === 'start' ? 1 : 0,
      stdout: args[0] === 'create' ? ID : '',
      timedOut: false,
    }));
    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({
      ok: false,
      error: 'Could not start the isolated Codex browser login helper.',
    });
    expect(fake.run).not.toHaveBeenCalled();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
  });

  it('does not accept unchanged credentials after a zero exit (including an early /success request)', async () => {
    fake.read.mockReset().mockResolvedValue({ 'auth.json': FRESH });
    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({
      ok: false,
      error:
        'Codex browser login did not write fresh ChatGPT credentials; retry the browser login.',
    });
    expect(fake.close).toHaveBeenCalledOnce();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
  });

  it('does not accept a changed API-key file as a browser OAuth result', async () => {
    fake.read
      .mockReset()
      .mockResolvedValueOnce({ 'auth.json': null })
      .mockResolvedValue({
        'auth.json': JSON.stringify({ OPENAI_API_KEY: 'synthetic-key' }),
      });
    expect((await signInToCodexBrowser('image', VOLUME)).ok).toBe(false);
  });

  it('fails on an occupied callback without offering the URL or falling back to devices', async () => {
    fake.forward.mockRejectedValue(
      new Error('Codex browser callback port 1455 is already in use.'),
    );
    const result = await signInToCodexBrowser('image', VOLUME);
    expect(result).toEqual({
      ok: false,
      error: 'Codex browser callback port 1455 is already in use.',
    });
    expect(process.stdout.write).not.toHaveBeenCalled();
    expect(fake.run).toHaveBeenCalledOnce();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
  });

  it('keeps raw native OAuth errors out of the returned error and output', async () => {
    fake.run.mockResolvedValue({
      ok: false,
      exitCode: 1,
      error: 'private OAuth response contents',
    });
    expect(await signInToCodexBrowser('image', VOLUME)).toEqual({
      ok: false,
      error: 'Codex browser login exited with code 1.',
    });
    expect(process.stdout.write).not.toHaveBeenCalled();
  });

  it('waits for an in-flight create on cancellation, then removes that ID without starting login', async () => {
    let cancel: (() => void) | undefined;
    const originalOn = process.on;
    vi.spyOn(process, 'on').mockImplementation(((event: string, listener: () => void) => {
      if (event === 'SIGINT') cancel = listener;
      return originalOn.call(process, event, listener);
    }) as typeof process.on);
    let finishCreate!: (value: { exitCode: number; stdout: string; timedOut: boolean }) => void;
    fake.docker.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = resolve;
        }),
    );
    const pending = signInToCodexBrowser('image', VOLUME);
    await vi.waitFor(() => expect(finishCreate).toBeDefined());
    cancel!();
    finishCreate({ exitCode: 0, stdout: ID, timedOut: false });
    expect(await pending).toEqual({ ok: false, cancelled: true });
    expect(fake.run).not.toHaveBeenCalled();
    expect(fake.docker).toHaveBeenLastCalledWith('docker', ['rm', '-f', ID], expect.any(Object));
    expect(process.listeners('SIGINT')).not.toContain(cancel);
  });

  it.each([true, false])(
    'checks the ownership label after a lost create response (match=%s)',
    async (matching) => {
      let owner = '';
      fake.docker.mockImplementation(async (_file: string, args: string[]) => {
        if (args[0] === 'create') {
          owner = args[args.indexOf('--label') + 1]!.split('=')[1]!;
          return { exitCode: undefined, stdout: '', timedOut: true };
        }
        if (args[0] === 'inspect')
          return { exitCode: 0, stdout: `${ID} ${matching ? owner : 'different-owner'}` };
        return { exitCode: 0, stdout: '' };
      });
      expect((await signInToCodexBrowser('image', VOLUME)).ok).toBe(false);
      expect(fake.docker.mock.calls.some(([, args]) => args[0] === 'rm')).toBe(matching);
      expect(fake.run).not.toHaveBeenCalled();
    },
  );
});
