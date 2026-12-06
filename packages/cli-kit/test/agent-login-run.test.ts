import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentLogin } from '../src/agent-login-run.js';
import { loadPtyBackend, type PtyBackend, type PtySpawn } from '../src/pty-backend.js';

vi.mock('../src/pty-backend.js', () => ({ loadPtyBackend: vi.fn() }));

function setup() {
  const controller = new AbortController();
  const pty = {
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
  const ptySpawn = vi.fn<PtySpawn>(() => pty);
  const backend: PtyBackend = { ptySpawn, termCtor: vi.fn() };
  const opts = {
    spec: { agent: 'codex', defaultArgs: [], detect: () => null },
    dockerArgv: [],
    writeRaw: vi.fn(),
    writeLog: vi.fn(),
    onPhase: vi.fn(),
    getInput: vi.fn(),
    verify: vi.fn(async () => true),
    finalize: vi.fn(async () => ({})),
    signal: controller.signal,
  };
  vi.mocked(loadPtyBackend).mockResolvedValue(backend);
  return { controller, pty, ptySpawn, backend, opts };
}

describe('runAgentLogin cancellation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('does not spawn or leave timers when aborted while loading the PTY backend', async () => {
    const { controller, ptySpawn, backend, opts } = setup();
    let resolveBackend!: (value: PtyBackend) => void;
    vi.mocked(loadPtyBackend).mockReturnValue(
      new Promise((resolve) => {
        resolveBackend = resolve;
      }),
    );

    const pending = runAgentLogin(opts);
    expect(loadPtyBackend).toHaveBeenCalledOnce();
    controller.abort();
    resolveBackend(backend);

    await expect(pending).resolves.toEqual({ ok: false, error: 'login aborted' });
    expect.soft(ptySpawn.mock.calls.length).toBe(0);
    expect.soft(vi.getTimerCount()).toBe(0);
    expect(opts.onPhase.mock.calls).toEqual([['error', { error: 'login aborted' }]]);
    expect(opts.writeLog.mock.calls).toEqual([['aborted']]);
    expect(opts.verify).not.toHaveBeenCalled();
    expect(opts.finalize).not.toHaveBeenCalled();
  });

  it('stops setup if spawning synchronously aborts the login', async () => {
    const { controller, pty, ptySpawn, opts } = setup();
    ptySpawn.mockImplementationOnce(() => {
      controller.abort();
      return pty;
    });

    await expect(runAgentLogin(opts)).resolves.toEqual({ ok: false, error: 'login aborted' });
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(pty.onData).not.toHaveBeenCalled();
    expect(pty.onExit).not.toHaveBeenCalled();
    expect(opts.onPhase.mock.calls).toEqual([['error', { error: 'login aborted' }]]);
  });

  it('kills an active login and clears its polling and timeout timers on abort', async () => {
    const { controller, pty, ptySpawn, opts } = setup();
    const pending = runAgentLogin(opts);
    await Promise.resolve();
    expect(ptySpawn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    controller.abort();

    await expect(pending).resolves.toEqual({ ok: false, error: 'login aborted' });
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(opts.onPhase.mock.calls).toEqual([['error', { error: 'login aborted' }]]);
    expect(opts.verify).not.toHaveBeenCalled();
    expect(opts.finalize).not.toHaveBeenCalled();
  });
});
