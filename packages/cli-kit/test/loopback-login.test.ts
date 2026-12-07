import { createServer, type Server } from 'node:net';
import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CallbackForward,
  OpenForwardOptions,
  OpenForwardResult,
} from '@agentbox/sandbox-core';
import {
  outputTail,
  runLoopbackLogin,
  type LoopbackLoginOptions,
  type LoopbackLoginProcess,
} from '../src/loopback-login.js';

// What `codex login` prints (codex-cli 0.173.0, measured in a container).
const URL_1455 =
  'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x' +
  '&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=s1&originator=codex_cli_rs';
const BANNER = `Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\n${URL_1455}\n\n`;

/** A fake `docker run`: the test pushes output and decides the exit. */
class FakeProc implements LoopbackLoginProcess {
  private listeners: Array<(c: string) => void> = [];
  private resolveExit!: (code: number) => void;
  readonly exited = new Promise<number>((r) => {
    this.resolveExit = r;
  });
  killed = false;
  argv: string[] = [];
  onOutput(cb: (c: string) => void): void {
    this.listeners.push(cb);
  }
  print(s: string): void {
    for (const l of this.listeners) l(s);
  }
  exit(code: number): void {
    this.resolveExit(code);
  }
  kill(): void {
    this.killed = true;
    this.resolveExit(143);
  }
}

class FakeForward implements CallbackForward {
  closedFlag = false;
  readonly closed = Promise.resolve();
  constructor(readonly port: number) {}
  close(): void {
    this.closedFlag = true;
  }
}

const detectUrl = (out: string): string | null => {
  const m = /https:\/\/\S+\/oauth\/authorize\?\S+(?=\s)/.exec(out);
  return m ? m[0] : null;
};

interface Harness {
  proc: FakeProc;
  opts: LoopbackLoginOptions;
  forwards: Array<{ opts: OpenForwardOptions; fwd: FakeForward }>;
  removed: string[];
  shown: Array<{ url: string; port: number }>;
  events: string[];
  creds: Array<string | null>;
}

function harness(
  over: Partial<LoopbackLoginOptions> & { creds?: Array<string | null> } = {},
): Harness {
  const proc = new FakeProc();
  const forwards: Harness['forwards'] = [];
  const removed: string[] = [];
  const shown: Harness['shown'] = [];
  const events: string[] = [];
  const creds = over.creds ?? [null, '{"tokens":{"refresh_token":"new"}}'];
  let reads = 0;
  const opts: LoopbackLoginOptions = {
    agent: 'codex',
    container: 'agentbox-codex-login-test',
    dockerArgv: ['run', '--rm', '--name', 'agentbox-codex-login-test', 'img', 'codex', 'login'],
    detectUrl,
    readCredential: () => {
      events.push('read');
      return Promise.resolve(creds[Math.min(reads++, creds.length - 1)] ?? null);
    },
    isUsable: (c) => c.includes('refresh_token'),
    onUrl: (url, port) => {
      events.push('url-shown');
      shown.push({ url, port });
    },
    spawnLogin: (argv) => {
      events.push('spawn');
      proc.argv = argv;
      return proc;
    },
    openForward: (o): Promise<OpenForwardResult> => {
      events.push('forward');
      const fwd = new FakeForward(o.port);
      forwards.push({ opts: o, fwd });
      return Promise.resolve({ ok: true, forward: fwd });
    },
    dial: () => () => Promise.reject(new Error('no dial in this test')),
    removeContainer: (c) => {
      events.push('rm');
      removed.push(c);
      return Promise.resolve();
    },
    ...over,
  };
  return { proc, opts, forwards, removed, shown, events, creds };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('runLoopbackLogin', () => {
  it('carries the callback port, shows the URL once it listens, and succeeds on a new login', async () => {
    const h = harness();
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    expect(h.forwards[0]?.opts.port).toBe(1455);
    expect(h.forwards[0]?.opts.path).toBe('/auth/callback');
    h.proc.exit(0);
    await expect(done).resolves.toEqual({ ok: true });
    expect(h.events.indexOf('forward')).toBeLessThan(h.events.indexOf('url-shown'));
    expect(h.shown).toEqual([{ url: URL_1455, port: 1455 }]);
    expect(h.forwards[0]?.fwd.closedFlag).toBe(true);
    expect(h.removed).toEqual(['agentbox-codex-login-test']);
  });

  it('waits for the whole URL line when output arrives in pieces', async () => {
    const h = harness();
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER.slice(0, BANNER.indexOf('%3A1455') + 3));
    await tick();
    expect(h.forwards).toHaveLength(0);
    h.proc.print(BANNER.slice(BANNER.indexOf('%3A1455') + 3));
    await tick();
    expect(h.forwards).toHaveLength(1);
    h.proc.exit(0);
    await expect(done).resolves.toEqual({ ok: true });
  });

  it('a callback port taken on this computer fails cleanly: no URL shown, container removed', async () => {
    const h = harness({
      openForward: () =>
        Promise.resolve({
          ok: false,
          reason: 'port-in-use',
          message: 'port 1455 is already in use',
        }),
    });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'port-in-use' });
    expect(res.ok ? '' : res.error).toMatch(/port 1455 is already in use on this computer/);
    expect(h.shown).toEqual([]);
    expect(h.proc.killed).toBe(true);
    expect(h.removed).toEqual(['agentbox-codex-login-test']);
  });

  it('a cancel while the port is being bound shows no URL', async () => {
    const abort = new AbortController();
    const h = harness({ signal: abort.signal });
    const open = h.opts.openForward!;
    h.opts.openForward = async (o) => {
      abort.abort();
      return open(o);
    };
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await expect(done).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    expect(h.shown).toEqual([]);
    expect(h.forwards[0]?.fwd.closedFlag).toBe(true);
    expect(h.removed).toHaveLength(1);
  });

  it('a bind failure other than in-use is its own reason', async () => {
    const h = harness({
      openForward: () => Promise.resolve({ ok: false, reason: 'bind-failed', message: 'EPERM' }),
    });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await expect(done).resolves.toMatchObject({ ok: false, reason: 'bind-failed' });
    expect(h.removed).toHaveLength(1);
  });

  it('cancel while waiting for the browser: cancelled, forward closed, container removed', async () => {
    const abort = new AbortController();
    const h = harness({ signal: abort.signal });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    abort.abort();
    await expect(done).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    expect(h.forwards[0]?.fwd.closedFlag).toBe(true);
    expect(h.proc.killed).toBe(true);
    expect(h.removed).toEqual(['agentbox-codex-login-test']);
  });

  it('cancel before the URL: cancelled, never shows a URL', async () => {
    const abort = new AbortController();
    const h = harness({ signal: abort.signal });
    const done = runLoopbackLogin(h.opts);
    await tick();
    abort.abort();
    await expect(done).resolves.toMatchObject({ ok: false, reason: 'cancelled' });
    expect(h.forwards).toHaveLength(0);
    expect(h.removed).toHaveLength(1);
  });

  it('an already-aborted signal spawns nothing', async () => {
    const abort = new AbortController();
    abort.abort();
    const h = harness({ signal: abort.signal });
    await expect(runLoopbackLogin(h.opts)).resolves.toMatchObject({ reason: 'cancelled' });
    expect(h.events).not.toContain('spawn');
  });

  it('times out waiting for the approval', async () => {
    const h = harness({ approvalTimeoutMs: 30 });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'timeout' });
    expect(h.forwards[0]?.fwd.closedFlag).toBe(true);
    expect(h.removed).toHaveLength(1);
  });

  it('the URL timer does not fire into the approval wait', async () => {
    const h = harness({ urlTimeoutMs: 20, approvalTimeoutMs: 2_000 });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await new Promise((r) => setTimeout(r, 60));
    h.proc.exit(0);
    await expect(done).resolves.toEqual({ ok: true });
  });

  it('times out when no URL is printed', async () => {
    const h = harness({ urlTimeoutMs: 20 });
    await expect(runLoopbackLogin(h.opts)).resolves.toMatchObject({ reason: 'no-url' });
    expect(h.removed).toHaveLength(1);
  });

  it('a login that exits before printing a URL reports its output', async () => {
    const h = harness();
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print('Error: could not bind 127.0.0.1:1455\n');
    h.proc.exit(1);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'no-url' });
    expect(res.ok ? '' : res.error).toMatch(/could not bind/);
  });

  it('a URL with no loopback callback is refused, nothing listens', async () => {
    const h = harness();
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(
      'https://auth.openai.com/oauth/authorize?redirect_uri=https%3A%2F%2Fapp.test%2Fcb\n',
    );
    await expect(done).resolves.toMatchObject({ reason: 'no-callback' });
    expect(h.forwards).toHaveLength(0);
    expect(h.removed).toHaveLength(1);
  });

  it('a URL the agent refuses (checkUrl) fails before any port opens or the URL shows', async () => {
    const h = harness({ checkUrl: () => 'not a URL this agent prints' });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await expect(done).resolves.toEqual({
      ok: false,
      reason: 'unsupported-url',
      error: 'not a URL this agent prints',
    });
    expect(h.forwards).toHaveLength(0);
    expect(h.shown).toHaveLength(0);
    expect(h.removed).toHaveLength(1);
  });

  it('a URL checkUrl accepts goes on to the forward', async () => {
    const seen: string[] = [];
    const h = harness({
      checkUrl: (u) => {
        seen.push(u);
        return null;
      },
    });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    expect(seen).toEqual([URL_1455]);
    expect(h.forwards).toHaveLength(1);
    h.proc.exit(1);
    await done;
  });

  it('a denied approval (non-zero exit) fails with the login output, not the URL', async () => {
    const h = harness();
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    h.proc.print('Error logging in: access_denied\n');
    h.proc.exit(1);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'failed' });
    const error = res.ok ? '' : res.error;
    expect(error).toMatch(/exited with code 1 — .*access_denied/);
    expect(error).not.toContain('oauth/authorize');
    expect(h.removed).toHaveLength(1);
  });

  it('exit 0 with the credential unchanged is not a sign-in', async () => {
    const same = '{"tokens":{"refresh_token":"old"}}';
    const h = harness({ creds: [same, same] });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    h.proc.exit(0);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'no-credentials' });
    expect(res.ok ? '' : res.error).toMatch(/without writing a new login/);
  });

  it('exit 0 with no credential at all is not a sign-in', async () => {
    const h = harness({ creds: [null, null] });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    h.proc.exit(0);
    await expect(done).resolves.toMatchObject({ reason: 'no-credentials' });
  });

  it('exit 0 with a credential of the wrong kind (an API key only) is not a sign-in', async () => {
    const h = harness({ creds: [null, '{"OPENAI_API_KEY":"sk-x"}'] });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    h.proc.exit(0);
    await expect(done).resolves.toMatchObject({ reason: 'no-credentials' });
  });

  it('a failing container removal never masks the result', async () => {
    const h = harness({ removeContainer: () => Promise.reject(new Error('docker gone')) });
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(BANNER);
    await tick();
    h.proc.exit(0);
    await expect(done).resolves.toEqual({ ok: true });
  });
});

describe('outputTail', () => {
  it('keeps the last lines, never the authorize URL', () => {
    const tail = outputTail(`${BANNER}Error: token exchange failed\n`);
    expect(tail).toMatch(/Error: token exchange failed$/);
    expect(tail).not.toContain('oauth/authorize');
  });
});

// ---- with the real forward on this machine's loopback -----------------------

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

function urlFor(port: number): string {
  return `https://auth.test/oauth/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${String(port)}/auth/callback`)}&state=s`;
}

describe('runLoopbackLogin with the real callback forward', () => {
  it('fails with port-in-use when something on this computer holds the callback port', async () => {
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', () => r()));
    servers.push(taken);
    const { port } = taken.address() as { port: number };
    const h = harness({ openForward: undefined });
    delete (h.opts as Partial<LoopbackLoginOptions>).openForward;
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(`${urlFor(port)}\n`);
    const res = await done;
    expect(res).toMatchObject({ ok: false, reason: 'port-in-use' });
    expect(h.removed).toHaveLength(1);
  });

  it("delivers the browser's callback into the login, then succeeds", async () => {
    const callbackPort = await freePort();
    // The "container": codex's login server, reached through the dial.
    const hits: string[] = [];
    const ref: { proc?: FakeProc } = {};
    const inner = createServer((sock) => {
      sock.once('data', (b: Buffer) => {
        hits.push(b.toString('latin1').split('\r\n', 1)[0] ?? '');
        sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
        // codex writes auth.json and exits once its callback is served.
        setTimeout(() => ref.proc?.exit(0), 10);
      });
    });
    await new Promise<void>((r) => inner.listen(0, '127.0.0.1', () => r()));
    servers.push(inner);
    const innerPort = (inner.address() as { port: number }).port;

    const h = harness({
      dial: () => () =>
        new Promise((resolve, reject) => {
          const s = connect({ port: innerPort, host: '127.0.0.1' });
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        }),
    });
    delete (h.opts as Partial<LoopbackLoginOptions>).openForward;
    ref.proc = h.proc;
    const done = runLoopbackLogin(h.opts);
    await tick();
    h.proc.print(`${urlFor(callbackPort)}\n`);
    await new Promise((r) => setTimeout(r, 50));

    // The browser, redirected to this computer's localhost:<port>.
    const body = await new Promise<string>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: callbackPort, path: '/auth/callback?code=c&state=s' },
        (res) => {
          let b = '';
          res.on('data', (d: Buffer) => (b += d.toString()));
          res.on('end', () => resolve(b));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(body).toBe('ok');
    await expect(done).resolves.toEqual({ ok: true });
    expect(hits).toEqual(['GET /auth/callback?code=c&state=s HTTP/1.1']);
    // The forward is gone with the login: the port is free again.
    const again = createServer();
    await new Promise<void>((resolve, reject) => {
      again.once('error', reject);
      again.listen(callbackPort, '127.0.0.1', () => resolve());
    });
    servers.push(again);
  });
});
