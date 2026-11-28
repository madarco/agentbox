import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * E2B has no cloud-init, so the box swap is set up over exec, as root, right
 * after `Sandbox.create` (before the bootstrap kick starts the box's tasks) and
 * re-applied on start/resume. The measured failure it prevents: a 4 GB box with
 * no swap whose own `agentbox.yaml` install + build OOM-killed the ctl daemon.
 */
const sdk = vi.hoisted(() => ({
  runs: [] as { cmd: string; user?: string }[],
  created: 0,
}));

vi.mock('../src/sdk.js', () => {
  const fakeSandbox = {
    sandboxId: 'sbx-swap',
    commands: {
      run: async (cmd: string, opts: { user?: string }) => {
        sdk.runs.push({ cmd, user: opts.user });
        return {
          exitCode: 0,
          stdout: cmd.includes('agentbox-swap') ? 'agentbox-swap: 2048 MiB on /swapfile' : '',
          stderr: '',
        };
      },
    },
  };
  return {
    resolveApiKey: () => 'k',
    Template: {},
    Sandbox: {
      create: async () => {
        sdk.created++;
        return fakeSandbox;
      },
      connect: async () => fakeSandbox,
    },
  };
});

vi.mock('../src/prepared-state.js', async (orig) => {
  const actual = await orig<typeof import('../src/prepared-state.js')>();
  return {
    ...actual,
    ensureE2bBaseTemplate: () => undefined,
    readPreparedState: () => ({ schema: 1, base: { templateId: 'tmpl-1' } }),
  };
});

const { e2bBackend } = await import('../src/backend.js');
const { resetE2bExecHealth } = await import('../src/exec.js');

/** The real (non-probe) commands the backend ran, as root. */
function rootCommands(): string[] {
  return sdk.runs.filter((r) => r.user === 'root' && r.cmd !== 'true').map((r) => r.cmd);
}

beforeEach(() => {
  sdk.runs = [];
  sdk.created = 0;
  resetE2bExecHealth();
});

describe('e2b swap wiring', () => {
  it('sets up auto swap as root right after create', async () => {
    const logs: string[] = [];
    await e2bBackend.provision({ name: 'b', image: 'i', onLog: (l) => logs.push(l) });
    const cmds = rootCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toContain('/usr/local/sbin/agentbox-swap');
    expect(cmds[0]).toContain("echo 'auto' > /etc/agentbox/swap-mode");
    expect(cmds[0]).toContain("/usr/local/sbin/agentbox-swap 'auto' || true");
    expect(logs).toContain('e2b: agentbox-swap: 2048 MiB on /swapfile');
  });

  it('honours box.swap=off and an explicit size', async () => {
    await e2bBackend.provision({ name: 'b', image: 'i', swap: 'off' });
    expect(rootCommands()[0]).toContain("/usr/local/sbin/agentbox-swap 'off'");
    sdk.runs = [];
    await e2bBackend.provision({ name: 'b', image: 'i', swap: '4G' });
    expect(rootCommands()[0]).toContain("/usr/local/sbin/agentbox-swap '4096'");
  });

  it('rejects a bad box.swap before creating anything billable', async () => {
    await expect(e2bBackend.provision({ name: 'b', image: 'i', swap: 'lots' })).rejects.toThrow(
      /invalid box\.swap/,
    );
    expect(sdk.created).toBe(0);
  });

  it('re-applies the recorded mode on start/resume', async () => {
    await e2bBackend.resume!({ sandboxId: 'sbx-swap' });
    const cmds = rootCommands();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toContain('cat /etc/agentbox/swap-mode');
    expect(cmds[0]).toContain('if [ -x /usr/local/sbin/agentbox-swap ]');
  });
});
