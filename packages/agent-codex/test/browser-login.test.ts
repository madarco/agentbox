import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The login writes its command log under ~/.agentbox/logs: keep it off the real home.
process.env.HOME = mkdtempSync(join(tmpdir(), 'codex-browser-login-'));
process.env.AGENTBOX_HOME = join(process.env.HOME, '.agentbox');
import { describe, expect, it, vi } from 'vitest';
import type { LoopbackLoginOptions, LoopbackLoginResult } from '@agentbox/cli-kit';
import type { DockerRun } from '@agentbox/sandbox-docker';
import {
  buildCodexBrowserLoginRunArgv,
  isCodexChatgptAuth,
  readCodexVolumeAuth,
} from '../src/docker-sync.js';
import { detectCodexAuthorizeUrl, runCodexBrowserLogin } from '../src/cli/browser-login.js';

// `codex login` in a container, as printed (codex-cli 0.173.0, measured).
const URL =
  'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann' +
  '&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&code_challenge=GrK&code_challenge_method=S256' +
  '&state=6xSs&scope=openid+profile+email+offline_access&id_token_add_organizations=true' +
  '&codex_cli_simplified_flow=true&originator=codex_cli_rs';
const OUTPUT =
  'Starting local login server on http://localhost:1455.\n' +
  'If your browser did not open, navigate to this URL to authenticate:\n\n' +
  `${URL}\n\n` +
  'On a remote or headless machine? Use `codex login --device-auth` instead.\n';

describe('detectCodexAuthorizeUrl', () => {
  it('finds the authorize URL in codex output', () => {
    expect(detectCodexAuthorizeUrl(OUTPUT)).toBe(URL);
  });
  it('waits until the URL line has ended', () => {
    expect(detectCodexAuthorizeUrl(OUTPUT.slice(0, OUTPUT.indexOf(URL) + 60))).toBeNull();
    expect(detectCodexAuthorizeUrl(OUTPUT.slice(0, OUTPUT.indexOf(URL) + URL.length))).toBeNull();
    expect(detectCodexAuthorizeUrl(OUTPUT.slice(0, OUTPUT.indexOf(URL) + URL.length + 1))).toBe(
      URL,
    );
  });
  it('is not fooled by the local server line or the device-auth hint', () => {
    expect(
      detectCodexAuthorizeUrl('Starting local login server on http://localhost:1455.\n'),
    ).toBeNull();
    expect(
      detectCodexAuthorizeUrl('open https://auth.openai.com/codex/device\nCode: ABCD-EFGH\n'),
    ).toBeNull();
  });
  it('reads through color escapes', () => {
    expect(detectCodexAuthorizeUrl(`\u001b[1m${URL}\u001b[0m\n`)).toBe(URL);
  });
});

describe('buildCodexBrowserLoginRunArgv', () => {
  const argv = buildCodexBrowserLoginRunArgv({
    volume: 'agentbox-codex-config-work',
    image: 'agentbox/box:dev-codex',
    container: 'agentbox-codex-login-ab12cd34',
  });
  it('runs plain `codex login` (the browser flow), never --device-auth', () => {
    expect(argv.slice(-2)).toEqual(['codex', 'login']);
    expect(argv).not.toContain('--device-auth');
  });
  it('names the container so it can be dialed and removed', () => {
    expect(argv.slice(argv.indexOf('--name'), argv.indexOf('--name') + 2)).toEqual([
      '--name',
      'agentbox-codex-login-ab12cd34',
    ]);
    expect(argv).toContain('--rm');
  });
  it('is not interactive and keeps codex off the in-image open shim', () => {
    expect(argv).not.toContain('-it');
    expect(argv).not.toContain('-t');
    expect(argv).not.toContain('-i');
    expect(argv).toContain('BROWSER=true');
    expect(argv).toContain('DISPLAY=');
  });
  it("mounts exactly the given (named account's) volume at ~/.codex", () => {
    expect(argv).toContain('agentbox-codex-config-work:/home/vscode/.codex');
    expect(argv.join(' ')).not.toMatch(/agentbox-codex-config:/);
  });
});

describe('isCodexChatgptAuth', () => {
  it('a ChatGPT login has a refresh token', () => {
    expect(isCodexChatgptAuth('{"tokens":{"refresh_token":"rt","access_token":"at"}}')).toBe(true);
  });
  it('an API key alone, an empty token, or junk is not one', () => {
    expect(isCodexChatgptAuth('{"OPENAI_API_KEY":"sk-x","tokens":null}')).toBe(false);
    expect(isCodexChatgptAuth('{"tokens":{"refresh_token":""}}')).toBe(false);
    expect(isCodexChatgptAuth('not json')).toBe(false);
  });
});

describe('readCodexVolumeAuth', () => {
  it("reads the volume's auth.json, null when there is none", async () => {
    const calls: string[][] = [];
    const present: DockerRun = (argv) => {
      calls.push(argv);
      return Promise.resolve({ exitCode: 0, stdout: '{"tokens":{}}', stderr: '' });
    };
    await expect(readCodexVolumeAuth('vol-a', 'img', present)).resolves.toBe('{"tokens":{}}');
    expect(calls[0]).toContain('vol-a:/dst');
    const absent: DockerRun = () => Promise.resolve({ exitCode: 1, stdout: '', stderr: '' });
    await expect(readCodexVolumeAuth('vol-a', 'img', absent)).resolves.toBeNull();
  });
});

describe('runCodexBrowserLogin', () => {
  it("signs into the given volume, reads that volume's auth, and opens the URL here", async () => {
    let seen: LoopbackLoginOptions | undefined;
    const reads: string[][] = [];
    const docker: DockerRun = (argv) => {
      reads.push(argv);
      return Promise.resolve({ exitCode: 1, stdout: '', stderr: '' });
    };
    const opened: string[] = [];
    const run = async (o: LoopbackLoginOptions): Promise<LoopbackLoginResult> => {
      seen = o;
      await o.readCredential();
      o.onUrl(URL, 1455);
      return { ok: true };
    };
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const abort = new AbortController();
      const res = await runCodexBrowserLogin({
        image: 'img',
        volume: 'agentbox-codex-config-work',
        docker,
        run,
        open: (u) => opened.push(u),
        signal: abort.signal,
      });
      expect(res).toEqual({ ok: true });
    } finally {
      write.mockRestore();
    }
    expect(seen?.agent).toBe('codex');
    expect(seen?.container).toMatch(/^agentbox-codex-login-[0-9a-f]{8}$/);
    expect(seen?.dockerArgv).toContain(seen?.container);
    expect(seen?.dockerArgv).toContain('agentbox-codex-config-work:/home/vscode/.codex');
    expect(reads[0]).toContain('agentbox-codex-config-work:/dst');
    expect(opened).toEqual([URL]);
    expect(seen?.detectUrl(OUTPUT)).toBe(URL);
  });

  it('an outside abort cancels the login', async () => {
    const abort = new AbortController();
    const run = (o: LoopbackLoginOptions): Promise<LoopbackLoginResult> =>
      new Promise((resolve) => {
        o.signal?.addEventListener('abort', () =>
          resolve({ ok: false, reason: 'cancelled', error: 'sign-in cancelled' }),
        );
        abort.abort();
      });
    await expect(
      runCodexBrowserLogin({ image: 'img', volume: 'v', run, signal: abort.signal }),
    ).resolves.toMatchObject({ reason: 'cancelled' });
  });

  it('removes its signal handlers when done', async () => {
    const before = process.listenerCount('SIGINT');
    await runCodexBrowserLogin({
      image: 'img',
      volume: 'v',
      run: () => {
        expect(process.listenerCount('SIGINT')).toBe(before + 1);
        return Promise.resolve({ ok: false, reason: 'failed', error: 'x' });
      },
    });
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
