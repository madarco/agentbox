import { describe, expect, it, vi } from 'vitest';
import type { BoxRecord, ExecResult, Provider } from '@agentbox/core';
import {
  startDetachedCloudAgent,
  verifyAgentSessionStaysUp,
  type SessionProbeExec,
  AgentAuthError,
} from '../src/detached-agent.js';

// A live, authenticated pane — verifyDetachedSession sees the session and no
// auth-rejection markers, so it resolves.
const HEALTHY: ExecResult = { exitCode: 0, stdout: 'Working on it...', stderr: '' };

// The bare `tmux has-session` probe the retry path uses to decide whether a
// transport failure still left a session behind. Distinguished from the verify
// probe, which also captures the pane.
const isSessionExistsProbe = (argv: string[]): boolean =>
  argv.some((a) => a.includes('has-session') && !a.includes('capture-pane'));

interface FakeOpts {
  state?: 'running' | 'paused' | 'stopped' | 'missing';
  /** Records lifecycle events (start / seed / launch) in call order. */
  onEvent?: (event: string) => void;
  exec?: (argv: string[]) => ExecResult;
  onBuildAttach?: (opts: unknown) => void;
  /** argv runDetached spawns, per attempt (1-indexed); defaults to `true`. */
  argvForAttempt?: (attempt: number) => string[];
}

function fakeProvider(opts: FakeOpts = {}): {
  provider: Provider;
  started: () => number;
  attempts: () => number;
} {
  let starts = 0;
  let attempts = 0;
  const provider = {
    name: 'e2b',
    probeState: () => Promise.resolve(opts.state ?? 'running'),
    start: (box: BoxRecord) => {
      starts++;
      opts.onEvent?.('start');
      return Promise.resolve(box);
    },
    // The launch path seeds the agent's declared files through this.
    syncTransport: () => ({
      exec: () => {
        opts.onEvent?.('seed');
        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
      },
      pushFile: () => Promise.resolve(),
    }),
    // `true` is a real no-op binary, so runDetached spawns it → exit 0 without
    // touching a sandbox. The verify step below drives the mocked exec.
    buildAttach: (_box: BoxRecord, _kind: string, o: unknown) => {
      opts.onBuildAttach?.(o);
      opts.onEvent?.('launch');
      attempts++;
      return Promise.resolve({ argv: opts.argvForAttempt?.(attempts) ?? ['true'], env: undefined });
    },
    exec: (_box: BoxRecord, argv: string[]) =>
      Promise.resolve(
        opts.exec?.(argv) ??
          // No session yet unless a test says otherwise; the verify probe is healthy.
          (isSessionExistsProbe(argv) ? { exitCode: 1, stdout: '', stderr: '' } : HEALTHY),
      ),
  } as unknown as Provider;
  return { provider, started: () => starts, attempts: () => attempts };
}

const box = { name: 'kanban', cloud: { sandboxId: 'sbx-1' } } as BoxRecord;

describe('startDetachedCloudAgent', () => {
  it('starts the detached session and verifies it for a running box', async () => {
    const seen: unknown[] = [];
    const { provider, started } = fakeProvider({ onBuildAttach: (o) => seen.push(o) });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['do a thing'],
        verify: { windowMs: 0 },
      }),
    ).resolves.toBeDefined();
    expect(started()).toBe(0); // already running → no start
    // buildAttach was asked for a detached session with the seeded command.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sessionName: 'claude', detached: true });
    expect((seen[0] as { command: string }).command).toContain('exec claude');
  });

  it('starts a paused box before launching', async () => {
    const { provider, started } = fakeProvider({ state: 'paused' });
    await startDetachedCloudAgent({
      provider,
      box,
      binary: 'codex',
      sessionName: 'codex',
      extraArgs: ['x'],
      verify: { windowMs: 0 },
    });
    expect(started()).toBe(1);
  });

  it('throws when the sandbox is missing', async () => {
    const { provider } = fakeProvider({ state: 'missing' });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
      }),
    ).rejects.toThrow(/missing/);
  });

  it('propagates a verify failure when the session did not stay up (exit 7)', async () => {
    const { provider } = fakeProvider({ exec: () => ({ exitCode: 7, stdout: '', stderr: '' }) });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
      }),
    ).rejects.toThrow(/exited immediately after launch/);
  });

  it('surfaces the stderr of a fast-failing start (drains the pipe before resolving)', async () => {
    // Regression: resolving on `exit` instead of `close` raced the buffered
    // stderr, so a sub-second ssh failure reported a bare exit code with no cause.
    const { provider } = fakeProvider({
      argvForAttempt: () => ['bash', '-c', 'echo "closed by remote host" >&2; exit 255'],
    });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
        startRetry: { attempts: 1 },
      }),
    ).rejects.toThrow(/closed by remote host/);
  });

  it('retries a 255 transport failure with a freshly built attach spec', async () => {
    // Daytona's SSH gateway hangs up on an attach token it does not recognise
    // yet — each retry re-runs buildAttach, minting a new one.
    const { provider, attempts } = fakeProvider({
      argvForAttempt: (n) => (n < 3 ? ['bash', '-c', 'exit 255'] : ['true']),
    });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
        verify: { windowMs: 0 },
        startRetry: { attempts: 3, backoffMs: 0 },
      }),
    ).resolves.toBeDefined();
    expect(attempts()).toBe(3);
  });

  it('does not retry a non-transport failure', async () => {
    const { provider, attempts } = fakeProvider({
      argvForAttempt: () => ['bash', '-c', 'echo "duplicate session" >&2; exit 1'],
    });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
        startRetry: { attempts: 3, backoffMs: 0 },
      }),
    ).rejects.toThrow(/duplicate session/);
    expect(attempts()).toBe(1);
  });

  it('accepts a session the failed transport left behind instead of retrying', async () => {
    const { provider, attempts } = fakeProvider({
      argvForAttempt: () => ['bash', '-c', 'exit 255'],
      // The disconnect happened after tmux created the session; a blind retry
      // would fail forever on tmux's duplicate-session error.
      exec: () => HEALTHY,
    });
    await expect(
      startDetachedCloudAgent({
        provider,
        box,
        binary: 'claude',
        sessionName: 'claude',
        extraArgs: ['x'],
        verify: { windowMs: 0 },
        startRetry: { attempts: 3, backoffMs: 0 },
      }),
    ).resolves.toBeDefined();
    expect(attempts()).toBe(1);
  });

  it('resolves resume args only when extraArgs is empty', async () => {
    const resolveResumeArgs = vi.fn().mockResolvedValue(['--resume', 'abc']);
    const seen: unknown[] = [];
    const { provider } = fakeProvider({ onBuildAttach: (o) => seen.push(o) });
    await startDetachedCloudAgent({
      provider,
      box,
      binary: 'claude',
      sessionName: 'claude',
      resolveResumeArgs,
      verify: { windowMs: 0 },
    });
    expect(resolveResumeArgs).toHaveBeenCalledOnce();
    // The resumed args reached the launcher (base64-embedded, so just assert the
    // read-loop launcher form, not the literal flags).
    expect((seen[0] as { command: string }).command).toContain('while IFS= read -r t');
  });
});

describe('startDetachedCloudAgent — declared-file seeding', () => {
  it('resumes a paused box BEFORE seeding, and seeds before launching', async () => {
    // Ordering is the bug this pins. The seed exec has to hit a RUNNING box: a
    // paused sandbox fails every exec, and since seeding is best-effort that
    // failure is swallowed — the agent then launches without its hooks or
    // plugin and nothing says so. Resume-from-pause is precisely when a box
    // created before its agent declared `seeds` needs the seed most.
    //
    // Seeding last would be just as wrong: the agent reads its plugins at
    // startup, so a file that lands afterwards does nothing until next launch.
    const order: string[] = [];
    const { provider } = fakeProvider({ state: 'paused', onEvent: (e) => order.push(e) });
    await startDetachedCloudAgent({
      provider,
      box,
      binary: 'opencode',
      sessionName: 'opencode',
      extraArgs: ['x'],
      verify: { windowMs: 0 },
    });
    expect(order.slice(0, 3)).toEqual(['start', 'seed', 'launch']);
  });

  it('seeds a box that was already running too', async () => {
    const order: string[] = [];
    const { provider } = fakeProvider({ onEvent: (e) => order.push(e) });
    await startDetachedCloudAgent({
      provider,
      box,
      binary: 'codex',
      sessionName: 'codex',
      extraArgs: ['x'],
      verify: { windowMs: 0 },
    });
    expect(order).not.toContain('start');
    expect(order.indexOf('seed')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('seed')).toBeLessThan(order.indexOf('launch'));
  });
});

describe('verifyAgentSessionStaysUp (the docker path runs it over docker exec)', () => {
  it('fails when the session is gone', async () => {
    const exec = vi.fn<SessionProbeExec>(async () => ({ exitCode: 7, stdout: '' }));
    await expect(
      verifyAgentSessionStaysUp(exec, 'b1', 'opencode', 'opencode', { windowMs: 0 }),
    ).rejects.toThrow(/exited immediately after launch in box b1/);
    expect(exec.mock.calls[0]![0]).toEqual([
      'bash',
      '-lc',
      expect.stringContaining('tmux has-session -t'),
    ]);
  });

  it('passes a live session and keeps polling through a transport error', async () => {
    const exec = vi
      .fn<(argv: string[]) => Promise<{ exitCode: number; stdout: string }>>()
      .mockRejectedValueOnce(new Error('docker hiccup'))
      .mockResolvedValue({ exitCode: 0, stdout: 'Working on it...' });
    // Fake timers drive both the poll sleep and the Date.now() deadline, so the
    // probe count is exact rather than whatever a loaded CI box fits in 5 ms.
    vi.useFakeTimers();
    try {
      const done = verifyAgentSessionStaysUp(exec, 'b1', 'opencode', 'opencode', {
        windowMs: 3_000,
        pollMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(done).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
    // t=0 (transport error), 1s, 2s, 3s (deadline reached).
    expect(exec).toHaveBeenCalledTimes(4);
  });

  it('does not read the echoed seed prompt as an auth failure', async () => {
    const seed = 'fix the 401 Unauthorized handler';
    const exec = vi.fn<SessionProbeExec>(async () => ({ exitCode: 0, stdout: `> ${seed}` }));
    await expect(
      verifyAgentSessionStaysUp(exec, 'b1', 'claude', 'claude', { windowMs: 0, seedText: seed }),
    ).resolves.toBeUndefined();
    await expect(
      verifyAgentSessionStaysUp(exec, 'b1', 'claude', 'claude', { windowMs: 0 }),
    ).rejects.toThrow(/credentials were rejected/);
  });

  it('names an expired login even when ctl also reports a first-turn error', async () => {
    const now = Date.now();
    const status = JSON.stringify({
      agents: { claude: { state: 'error', updatedAt: new Date(now).toISOString() } },
    });
    const exec = vi.fn<SessionProbeExec>(async () => ({
      exitCode: 0,
      stdout: `❯ fix it\n⏺ Login expired · Please run /login\n__AGENTBOX_CTL_STATUS__ ${String(now)}\n${status}`,
    }));
    const err = await verifyAgentSessionStaysUp(exec, 'b1', 'claude', 'claude', {
      windowMs: 0,
      account: 'second',
    }).catch((e: unknown) => e);
    expect(String(err)).toMatch(
      /account 'second' is expired.*agentbox credentials renew claude second.*credentials switch b1 claude/s,
    );
    expect(String(err)).not.toMatch(/first turn/);
    expect(err).toBeInstanceOf(AgentAuthError);
    expect(err).toMatchObject({ agent: 'claude', account: 'second' });
  });

  it('names the login on a failed first turn with scanAuth off (docker)', async () => {
    const now = Date.now();
    const status = JSON.stringify({
      agents: { opencode: { state: 'error', updatedAt: new Date(now).toISOString() } },
    });
    const exec = vi.fn<SessionProbeExec>(async () => ({
      exitCode: 0,
      stdout: `Token refresh failed: 401\n__AGENTBOX_CTL_STATUS__ ${String(now)}\n${status}`,
    }));
    const err = await verifyAgentSessionStaysUp(exec, 'b1', 'opencode', 'opencode', {
      windowMs: 0,
      scanAuth: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentAuthError);
    expect(String(err)).toMatch(/opencode account 'default' is expired/);
  });

  it("reads codex's sign-in screen as a dead login", async () => {
    const exec = vi.fn<SessionProbeExec>(async () => ({
      exitCode: 0,
      stdout: '> Sign in with ChatGPT to use Codex as part of your paid plan',
    }));
    await expect(
      verifyAgentSessionStaysUp(exec, 'b1', 'codex', 'codex', { windowMs: 0 }),
    ).rejects.toBeInstanceOf(AgentAuthError);
  });

  it('scanAuth: false keeps only the stay-up check', async () => {
    const exec = vi.fn<SessionProbeExec>(async () => ({
      exitCode: 0,
      stdout: 'throw new Unauthorized()',
    }));
    await expect(
      verifyAgentSessionStaysUp(exec, 'b1', 'claude', 'claude', { windowMs: 0, scanAuth: false }),
    ).resolves.toBeUndefined();
    const dead = vi.fn<SessionProbeExec>(async () => ({ exitCode: 7, stdout: '' }));
    await expect(
      verifyAgentSessionStaysUp(dead, 'b1', 'claude', 'claude', { windowMs: 0, scanAuth: false }),
    ).rejects.toThrow(/exited immediately/);
  });
});
