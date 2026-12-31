import { normalizeLastAgent, type BoxRecord, type ExecResult, type Provider } from '@agentbox/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Mock the light deps so `restoreAgentSessions` runs without docker/config IO.
// loadEffectiveConfig only supplies session names + skip-permissions here.
// Partial mock (spread the real module): the graph under test also pulls other
// @agentbox/config exports — e.g. the relay's SqliteStore reads STATE_DIR — and
// a wholesale factory would make every one of them undefined at import time.
vi.mock('@agentbox/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agentbox/config')>()),
  loadEffectiveConfig: vi.fn(async () => ({
    effective: {
      claude: { sessionName: 'claude' },
      codex: { sessionName: 'codex' },
      opencode: { sessionName: 'opencode' },
      pi: { sessionName: 'pi' },
      antigravity: { sessionName: 'antigravity' },
    },
  })),
}));
interface StartDetachedArgs {
  binary: string;
  sessionName: string;
}
const cloudAgentStartDetached = vi.fn<(args: StartDetachedArgs) => Promise<void>>(() =>
  Promise.resolve(),
);
vi.mock('../src/commands/_cloud-attach.js', () => ({
  cloudAgentStartDetached: (args: StartDetachedArgs) => cloudAgentStartDetached(args),
}));

const { restoreAgentSessions } = await import('../src/agent-sessions.js');

/** Cloud box (provider !== docker) so the launcher is cloudAgentStartDetached. */
const box = {
  id: 'b1',
  name: 'smoke',
  container: 'cloud:sb1',
  provider: 'daytona',
  workspacePath: '/tmp/ws',
} as BoxRecord;

/**
 * Fake provider: every `tmux has-session` probe misses (exit 1) and every
 * pointer read is empty — so nothing is resumable and the fresh-launch pass is
 * the only thing that can start an agent.
 */
function deadBoxProvider(): Provider {
  const exec = vi.fn(async (_box, argv: string[]): Promise<ExecResult> => {
    const script = argv.join(' ');
    if (script.includes('has-session')) return { exitCode: 1, stdout: '', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  return { name: 'daytona', exec } as unknown as Provider;
}

describe('restoreAgentSessions restoreOnly', () => {
  afterEach(() => cloudAgentStartDetached.mockClear());

  it('starts the named agent fresh when nothing is resumable', async () => {
    await restoreAgentSessions(box, deadBoxProvider(), { restoreOnly: 'opencode' });
    expect(cloudAgentStartDetached).toHaveBeenCalledTimes(1);
    const arg = cloudAgentStartDetached.mock.calls[0]![0];
    expect(arg.binary).toBe('opencode');
    expect(arg.sessionName).toBe('opencode');
  });

  it('restores ONLY the named agent, not other resumable ones', async () => {
    // Both claude and codex have resumable pointers, but restoreOnly:'claude'
    // must bring back claude only — never codex.
    const provider = (() => {
      const exec = vi.fn(async (_b, argv: string[]): Promise<ExecResult> => {
        const s = argv.join(' ');
        if (s.includes('has-session')) return { exitCode: 1, stdout: '', stderr: '' };
        if (s.includes('claude-session'))
          return { exitCode: 0, stdout: '11111111-2222-4333-8444-555555555555\n', stderr: '' };
        if (s.includes('codex-active')) return { exitCode: 0, stdout: 'y', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      });
      return { name: 'daytona', exec } as unknown as Provider;
    })();
    await restoreAgentSessions(box, provider, { restoreOnly: 'claude' });
    expect(cloudAgentStartDetached).toHaveBeenCalledTimes(1);
    expect(cloudAgentStartDetached.mock.calls[0]![0].binary).toBe('claude');
  });

  it('does nothing without restoreOnly when nothing is resumable', async () => {
    await restoreAgentSessions(box, deadBoxProvider(), {});
    expect(cloudAgentStartDetached).not.toHaveBeenCalled();
  });

  it('a legacy lastAgent="claude-code" record drives the claude restore branch', async () => {
    // Mirrors recover.ts: a box record written by a past/forked build may hold
    // the wire spelling. recover.ts normalizes it before dispatch, so the
    // canonical `'claude'` fresh-launch path must run (never a no-op).
    const legacy = { ...box, lastAgent: 'claude-code' } as unknown as BoxRecord;
    await restoreAgentSessions(legacy, deadBoxProvider(), {
      restoreOnly: normalizeLastAgent(legacy.lastAgent),
    });
    expect(cloudAgentStartDetached).toHaveBeenCalledTimes(1);
    expect(cloudAgentStartDetached.mock.calls[0]![0].binary).toBe('claude');
  });
});

describe('restoreAgentSessions force', () => {
  afterEach(() => cloudAgentStartDetached.mockClear());

  it('reads the session to resume before killing the running one', async () => {
    // ctl clears the pointer once it sees the tmux session end, so the box
    // answers the pointer only while the session is alive.
    let alive = true;
    const exec = vi.fn(async (_b, argv: string[]): Promise<ExecResult> => {
      const s = argv.join(' ');
      if (s.includes('has-session'))
        return { exitCode: alive ? 0 : 1, stdout: alive ? 'y' : '', stderr: '' };
      if (s.includes('kill-session')) {
        alive = false;
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (s.includes('antigravity-session'))
        return {
          exitCode: 0,
          stdout: alive ? 'r:1ef62ee7-533d-4027-9642-1b8afad1fdb4' : '',
          stderr: '',
        };
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    const provider = { name: 'daytona', exec } as unknown as Provider;
    await restoreAgentSessions(box, provider, { restoreOnly: 'antigravity', force: true });
    expect(cloudAgentStartDetached).toHaveBeenCalledTimes(1);
    const arg = cloudAgentStartDetached.mock.calls[0]![0] as StartDetachedArgs & {
      extraArgs?: string[];
    };
    expect(arg.extraArgs).toEqual(
      expect.arrayContaining(['-r', '1ef62ee7-533d-4027-9642-1b8afad1fdb4']),
    );
  });
});
