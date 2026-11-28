import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROBE_ATTEMPTS,
  resetE2bExecHealth,
  runE2bExec,
  type E2bExecDeps,
  type ExecSandbox,
} from '../src/exec.js';

/**
 * The SDK is mocked: `connect` hands out fake sandboxes whose `commands.run`
 * behaves as scripted. What is under test is the decision: when exec
 * reconnects, when it probes, and that it fails fast instead of waiting out a
 * 300 s attempt on a box that is not answering.
 */
type RunImpl = ExecSandbox['commands']['run'];

const never = (): Promise<never> => new Promise(() => {});
const ok = (stdout = ''): ReturnType<RunImpl> => Promise.resolve({ exitCode: 0, stdout });
const handshakeTimeout = (): Promise<never> =>
  Promise.reject(
    Object.assign(new Error('Request handshake timed out after 60000ms'), {
      name: 'TimeoutError',
    }),
  );

function fakeSandbox(run: RunImpl): ExecSandbox & { run: ReturnType<typeof vi.fn> } {
  const fn = vi.fn(run);
  return { commands: { run: fn }, run: fn };
}

const req = { sandboxId: 'sbx-1', cmd: 'echo hi', user: 'vscode', timeoutMs: 300_000 };
const fast = { sleep: async () => {}, limits: { connectMs: 50, probeMs: 30 } };

beforeEach(() => resetE2bExecHealth());

describe('runE2bExec', () => {
  it('probes, then runs the command, on a box this process has not touched', async () => {
    const sb = fakeSandbox((cmd) => (cmd === 'true' ? ok() : ok('hi\n')));
    const connect = vi.fn(async () => sb);
    const r = await runE2bExec({ connect, ...fast }, req);
    expect(r).toEqual({ exitCode: 0, stdout: 'hi\n', stderr: '' });
    expect(sb.run.mock.calls.map((c) => c[0])).toEqual(['true', 'echo hi']);
    // The real command carries a bounded handshake, not the SDK's 60 s default.
    expect(sb.run.mock.calls[1]![1]).toMatchObject({
      timeoutMs: 300_000,
      requestTimeoutMs: 30_000,
    });
  });

  it('skips the probe right after a successful exec on the same box', async () => {
    const sb = fakeSandbox(() => ok());
    const deps: E2bExecDeps = { connect: async () => sb, ...fast };
    await runE2bExec(deps, req);
    sb.run.mockClear();
    await runE2bExec(deps, req);
    expect(sb.run.mock.calls.map((c) => c[0])).toEqual(['echo hi']);
  });

  it('re-probes once the last exec is old (the box may have idled into a pause)', async () => {
    let t = 1_000_000;
    const sb = fakeSandbox(() => ok());
    const deps: E2bExecDeps = { connect: async () => sb, now: () => t, ...fast };
    await runE2bExec(deps, req);
    t += 20 * 60_000;
    sb.run.mockClear();
    await runE2bExec(deps, req);
    expect(sb.run.mock.calls.map((c) => c[0])).toEqual(['true', 'echo hi']);
  });

  it('reconnects with a fresh handle when the first one is stale after idle', async () => {
    // The benchmark bug: the handle from the first connect never answers; a
    // fresh connect (which resumes the box) does.
    const stale = fakeSandbox(() => never());
    const fresh = fakeSandbox((cmd) => (cmd === 'true' ? ok() : ok('hi\n')));
    const connect = vi.fn().mockResolvedValueOnce(stale).mockResolvedValue(fresh);
    const r = await runE2bExec({ connect, ...fast }, req);
    expect(r.stdout).toBe('hi\n');
    expect(connect).toHaveBeenCalledTimes(2);
    expect(stale.run.mock.calls.map((c) => c[0])).toEqual(['true']);
  });

  it('fails fast with a clear message when the box never answers', async () => {
    const dead = fakeSandbox(() => handshakeTimeout());
    const connect = vi.fn(async () => dead);
    const started = Date.now();
    await expect(runE2bExec({ connect, ...fast }, req)).rejects.toThrow(
      /sbx-1 is not answering commands .*handshake timed out/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    // Never sent the real command to a box that failed every probe.
    expect(dead.run.mock.calls.every((c) => c[0] === 'true')).toBe(true);
    expect(dead.run).toHaveBeenCalledTimes(PROBE_ATTEMPTS);
    expect(connect).toHaveBeenCalledTimes(PROBE_ATTEMPTS);
  });

  it('fails fast when connect/resume itself hangs', async () => {
    await expect(runE2bExec({ connect: () => never(), ...fast }, req)).rejects.toThrow(
      /did not come back .*connect\/resume/,
    );
  });

  it('passes a connect error through (e.g. sandbox not found) for the caller to map', async () => {
    const nf = Object.assign(new Error('gone'), { name: 'SandboxNotFoundError' });
    await expect(runE2bExec({ connect: () => Promise.reject(nf), ...fast }, req)).rejects.toBe(nf);
  });

  it('maps a non-zero exit to a result, not an error', async () => {
    const exitErr = Object.assign(new Error('exit 3'), {
      name: 'CommandExitError',
      exitCode: 3,
      stdout: 'o',
      stderr: 'e',
    });
    const sb = fakeSandbox((cmd) => (cmd === 'true' ? ok() : Promise.reject(exitErr)));
    expect(await runE2bExec({ connect: async () => sb, ...fast }, req)).toEqual({
      exitCode: 3,
      stdout: 'o',
      stderr: 'e',
    });
  });
});
