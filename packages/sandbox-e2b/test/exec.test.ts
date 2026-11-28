import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROBE_ATTEMPTS,
  parseMemInfo,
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

const OOM_MEMINFO = `MemTotal:        4015532 kB
MemFree:           20480 kB
MemAvailable:      12288 kB
SwapTotal:             0 kB
`;
const OK_MEMINFO = `MemTotal:        4015532 kB
MemAvailable:    2621440 kB
SwapTotal:       2097148 kB
`;

describe('runE2bExec: why a box does not answer', () => {
  // The live finding: a box "hung after idle" was running, not paused, and out
  // of memory (12 MB of 4 GB, no swap) after its own boot build. The files API
  // still reads /proc/meminfo when no process can start.
  function deadWithFiles(read: () => Promise<string>): ExecSandbox {
    return {
      commands: { run: () => handshakeTimeout() },
      files: { read: vi.fn(read) },
    };
  }

  it('says the box is out of memory, with the figures', async () => {
    const sb = deadWithFiles(async () => OOM_MEMINFO);
    await expect(runE2bExec({ connect: async () => sb, ...fast }, req)).rejects.toThrow(
      /out of memory \(12 MiB available of 3921 MiB, no swap\).*agentbox status/s,
    );
  });

  it('says it may still be resuming when memory looks fine', async () => {
    const sb = deadWithFiles(async () => OK_MEMINFO);
    const err = await runE2bExec({ connect: async () => sb, ...fast }, req).catch((e: Error) => e);
    expect(String(err)).toMatch(/Memory looks fine \(2560 MiB available .*2048 MiB swap\)/);
    expect(String(err)).not.toMatch(/out of memory \(/);
  });

  it('names both causes when memory cannot be read either', async () => {
    const sb = deadWithFiles(() => Promise.reject(new Error('unreachable')));
    await expect(runE2bExec({ connect: async () => sb, ...fast }, req)).rejects.toThrow(
      /could not be read either: it may still be resuming, or be out of memory/,
    );
  });
});

describe('parseMemInfo', () => {
  it('reads the fields in MiB and tolerates a missing SwapTotal', () => {
    expect(parseMemInfo(OOM_MEMINFO)).toEqual({
      totalMib: 3921,
      availableMib: 12,
      swapTotalMib: 0,
    });
    expect(parseMemInfo('MemTotal: 1024 kB\nMemAvailable: 512 kB\n')).toEqual({
      totalMib: 1,
      availableMib: 1,
      swapTotalMib: 0,
    });
    expect(parseMemInfo('garbage')).toBeUndefined();
  });
});
