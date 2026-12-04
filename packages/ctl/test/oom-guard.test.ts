import { describe, expect, it, vi } from 'vitest';
import {
  OOM_ADJ_AGENT,
  OOM_ADJ_DAEMON,
  OOM_ADJ_TOOL,
  OomGuard,
  parseProcStat,
  planOomAdjust,
  type PlannedAdj,
  type ProcInfo,
} from '../src/oom-guard.js';

function proc(pid: number, ppid: number, comm: string, argv: string[] = [comm], adj = 0): ProcInfo {
  return { pid, ppid, comm, argv, adj };
}

function adjOf(plan: readonly PlannedAdj[]): Record<number, number> {
  return Object.fromEntries(plan.map((w) => [w.pid, w.adj]));
}

/**
 * The incident box, reduced: Ubuntu's user systemd (100) and session dbus (200),
 * a tmux server whose `claude` pane runs builds, and ctl with a service.
 */
function incidentTable(): ProcInfo[] {
  return [
    proc(1, 0, 'systemd', ['/sbin/init']),
    proc(1112, 1, 'systemd', ['/usr/lib/systemd/systemd', '--user'], 100),
    proc(2210, 1112, 'dbus-daemon', ['/usr/bin/dbus-daemon', '--session'], 200),
    proc(1113, 1112, 'pipewire', ['pipewire'], 0),
    proc(2086, 1, 'MainThread', ['node', '/usr/local/bin/agentbox-ctl', 'daemon']),
    proc(2090, 2086, 'MainThread', ['node', 'server.js']), // an agentbox.yaml service
    proc(2208, 1, 'tmux: server', ['tmux', 'new-session', '-d', '-s', 'claude']),
    proc(2209, 2208, 'claude', ['claude', '--dangerously-skip-permissions']),
    proc(2280, 2209, 'MainThread', ['node', '/usr/local/bin/agentbox-ctl', 'mcp']),
    proc(2281, 2209, 'MainThread', [
      'node',
      '/usr/local/bin/agentbox-ctl',
      'claude-state',
      'working',
    ]),
    proc(5393, 2209, 'bash', ['/bin/bash', '-c', 'pnpm test']),
    proc(5394, 5393, 'MainThread', ['node', 'turbo', 'run', 'test']),
    proc(5395, 5394, 'MainThread', ['node', 'vitest']),
    proc(5396, 5395, 'MainThread', ['node', 'vitest-worker']),
    proc(3000, 2208, 'bash', ['-bash']), // a user shell pane in the same server
    proc(3001, 3000, 'MainThread', ['node', 'build.js']),
    proc(4000, 1, 'dockerd', ['dockerd'], -500),
  ];
}

describe('planOomAdjust', () => {
  it('protects tmux, ctl, the agent and the user session, and raises every build', () => {
    const plan = adjOf(planOomAdjust(incidentTable(), { agents: ['claude'] }));
    expect(plan).toEqual({
      1112: OOM_ADJ_DAEMON,
      2210: OOM_ADJ_DAEMON,
      2086: OOM_ADJ_DAEMON,
      2208: OOM_ADJ_DAEMON,
      2209: OOM_ADJ_AGENT,
      // ctl's MCP bridge is the agent's, as protected as the agent
      2280: OOM_ADJ_AGENT,
      // tools: the agent's commands, ctl's service, the other pane, a one-shot hook
      2090: OOM_ADJ_TOOL,
      2281: OOM_ADJ_TOOL,
      5393: OOM_ADJ_TOOL,
      5394: OOM_ADJ_TOOL,
      5395: OOM_ADJ_TOOL,
      5396: OOM_ADJ_TOOL,
      // the user's own pane and what runs in it
      3000: OOM_ADJ_TOOL,
      3001: OOM_ADJ_TOOL,
    });
    // init, the user's other services and dockerd are not ours to touch.
    expect(plan[1]).toBeUndefined();
    expect(plan[1113]).toBeUndefined();
    expect(plan[4000]).toBeUndefined();
  });

  it('follows the launch wrappers down to the agent, and resets inherited -900 to -500', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux'], OOM_ADJ_DAEMON),
      proc(11, 10, 'bash', ['bash', '-lc', 'node pi'], OOM_ADJ_DAEMON),
      proc(12, 11, 'env', ['env', 'K=V', 'node', '/usr/bin/pi'], OOM_ADJ_DAEMON),
      proc(13, 12, 'MainThread', ['node', '/usr/bin/pi'], OOM_ADJ_DAEMON),
      // pi's bash tool, and a node build it runs: same comm as pi, still a tool
      proc(14, 13, 'bash', ['bash', '-c', 'node build.js'], OOM_ADJ_DAEMON),
      proc(15, 14, 'MainThread', ['node', 'build.js'], OOM_ADJ_DAEMON),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['pi'] }));
    expect(plan).toEqual({
      11: OOM_ADJ_AGENT,
      12: OOM_ADJ_AGENT,
      13: OOM_ADJ_AGENT,
      14: OOM_ADJ_TOOL,
      15: OOM_ADJ_TOOL,
    });
  });

  it("keeps codex's launcher -> native binary pair protected", () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux']),
      proc(11, 10, 'MainThread', ['node', '/usr/lib/node_modules/@openai/codex/bin/codex.js']),
      proc(12, 11, 'codex-x86_64-un', ['/usr/lib/.../codex-x86_64-unknown-linux-musl']),
      proc(13, 12, 'bash', ['bash', '-lc', 'cargo build']),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['codex'] }));
    expect(plan[11]).toBe(OOM_ADJ_AGENT);
    expect(plan[12]).toBe(OOM_ADJ_AGENT);
    expect(plan[13]).toBe(OOM_ADJ_TOOL);
  });

  it('is idempotent and keeps values set on purpose', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux'], -1000), // lower than -900: kept
      proc(11, 10, 'claude', ['claude'], OOM_ADJ_AGENT),
      proc(12, 11, 'bash', ['bash'], 1000), // higher than +500: kept
      proc(13, 11, 'bash', ['bash'], OOM_ADJ_TOOL),
    ];
    expect(planOomAdjust(procs, { agents: ['claude'] })).toEqual([]);
  });

  it("raises pane processes that inherited the tmux server's -900 and are not the agent", () => {
    // `tmux new-session -d 'node server.js'`, a `pnpm dev` window in the agent's
    // own session, a user shell: none of them is the agent.
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux'], OOM_ADJ_DAEMON),
      proc(11, 10, 'claude', ['claude'], OOM_ADJ_AGENT),
      proc(12, 10, 'MainThread', ['node', 'server.js'], OOM_ADJ_DAEMON),
      proc(13, 10, 'bash', ['bash', '-c', 'pnpm dev'], OOM_ADJ_DAEMON),
      proc(14, 13, 'MainThread', ['node', '/usr/bin/pnpm', 'dev'], OOM_ADJ_DAEMON),
      proc(15, 10, 'bash', ['-bash'], OOM_ADJ_DAEMON),
    ];
    expect(adjOf(planOomAdjust(procs, { agents: ['claude'] }))).toEqual({
      12: OOM_ADJ_TOOL,
      13: OOM_ADJ_TOOL,
      14: OOM_ADJ_TOOL,
      15: OOM_ADJ_TOOL,
    });
  });

  it('finds the agent in a renamed or --session-name session, by its program', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux']),
      proc(11, 10, 'bash', ['bash', '-lc', 'exec env A=1 codex'], OOM_ADJ_DAEMON),
      proc(12, 11, 'env', ['env', 'A=1', 'codex'], OOM_ADJ_DAEMON),
      proc(13, 12, 'codex', ['codex'], OOM_ADJ_DAEMON),
    ];
    expect(adjOf(planOomAdjust(procs, { agents: ['claude', 'codex'] }))).toEqual({
      10: OOM_ADJ_DAEMON,
      11: OOM_ADJ_AGENT,
      12: OOM_ADJ_AGENT,
      13: OOM_ADJ_AGENT,
    });
  });

  it("raises orphaned box-user processes that kept the agent's score, wherever their parent is", () => {
    const U = 1000;
    const procs = [
      proc(1, 0, 'systemd', ['/sbin/init'], 0),
      { ...proc(10, 1, 'tmux: server', ['tmux'], OOM_ADJ_DAEMON), uid: U },
      { ...proc(11, 10, 'claude', ['claude'], OOM_ADJ_AGENT), uid: U },
      // `nohup pnpm dev &` from a tool shell that exited: re-parented to PID 1
      { ...proc(20, 1, 'MainThread', ['node', 'dev-server.js'], OOM_ADJ_AGENT), uid: U },
      // the same at the tmux server's score
      { ...proc(21, 1, 'sleep', ['sleep', '1e9'], OOM_ADJ_DAEMON), uid: U },
      // above the agent already (an ssh login shell at 0): left alone
      { ...proc(22, 1, 'bash', ['-bash'], 0), uid: U },
      // another user's process: not ours
      { ...proc(23, 1, 'postgres', ['postgres'], OOM_ADJ_AGENT), uid: 999 },
    ];
    expect(adjOf(planOomAdjust(procs, { agents: ['claude'], boxUid: U }))).toEqual({
      20: OOM_ADJ_TOOL,
      21: OOM_ADJ_TOOL,
    });
  });

  it('never raises PID 1 or the ancestors of a protected process', () => {
    // docker: the entrypoint shell (PID 1, the box user) started ctl, the agent stays at 0.
    const U = 1000;
    const procs = [
      { ...proc(1, 0, 'sh', ['sh', '-c', 'start-box; exec sleep infinity']), uid: U },
      { ...proc(4, 1, 'bash', ['bash', '-c', 'agentbox-ctl daemon']), uid: U },
      { ...proc(5, 4, 'MainThread', ['node', '/usr/local/bin/agentbox-ctl', 'daemon']), uid: U },
      { ...proc(6, 1, 'tmux: server', ['tmux']), uid: U },
      { ...proc(8, 6, 'claude', ['claude']), uid: U },
      { ...proc(9, 1, 'MainThread', ['node', 'orphan.js']), uid: U },
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['claude'], boxUid: U }));
    expect(plan[1]).toBeUndefined();
    expect(plan[4]).toBeUndefined();
    expect(plan[9]).toBe(OOM_ADJ_TOOL);
  });

  it('protects only the agent under a wrapper pane, not a build beside it', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux']),
      proc(11, 10, 'bash', ['bash', '-lc', 'npm i; claude']),
      proc(12, 11, 'MainThread', ['node', 'npm', 'i']),
      proc(13, 11, 'claude', ['claude']),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['claude'] }));
    expect(plan[11]).toBe(OOM_ADJ_AGENT);
    expect(plan[13]).toBe(OOM_ADJ_AGENT);
    expect(plan[12]).toBe(OOM_ADJ_TOOL);
  });

  it('raises the pane shell left after the agent exited, and the build it runs', () => {
    // `bash -lc '...; claude; exec bash'`: claude is gone, pnpm is bash's only child.
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux']),
      proc(11, 10, 'bash', ['bash']),
      proc(12, 11, 'MainThread', ['node', '/usr/bin/pnpm', 'build']),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['claude'] }));
    expect(plan[11]).toBe(OOM_ADJ_TOOL);
    expect(plan[12]).toBe(OOM_ADJ_TOOL);
  });

  it('keeps an agent someone set lower than -500 on purpose', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux'], OOM_ADJ_DAEMON),
      proc(11, 10, 'claude', ['claude'], -1000),
    ];
    expect(planOomAdjust(procs, { agents: ['claude'] })).toEqual([]);
  });

  it("protects a service agent's unit under ctl, and still raises ctl's other services", () => {
    const procs = [
      proc(20, 1, 'MainThread', ['node', '/usr/local/bin/agentbox-ctl', 'daemon']),
      // `bash -c 'openclaw gateway'` execs straight into the gateway
      proc(21, 20, 'MainThread', ['node', '/usr/local/bin/openclaw', 'gateway']),
      proc(22, 21, 'bash', ['bash', '-c', 'npm test']), // a command the gateway runs
      proc(23, 20, 'MainThread', ['node', 'server.js']), // an agentbox.yaml service
    ];
    const plan = adjOf(
      planOomAdjust(procs, { agents: [], services: [{ agent: 'openclaw', pid: 21 }] }),
    );
    expect(plan).toEqual({
      20: OOM_ADJ_DAEMON,
      21: OOM_ADJ_AGENT,
      22: OOM_ADJ_TOOL,
      23: OOM_ADJ_TOOL,
    });
  });

  it('does not take `pip` or `ping` for the pi agent', () => {
    const procs = [
      proc(10, 1, 'tmux: server', ['tmux']),
      proc(11, 10, 'MainThread', ['node', '/usr/bin/pi']),
      proc(12, 11, 'pip', ['pip', 'install', 'x']),
      proc(13, 11, 'ping', ['ping', 'example.com']),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: ['pi'] }));
    expect(plan[11]).toBe(OOM_ADJ_AGENT);
    expect(plan[12]).toBe(OOM_ADJ_TOOL);
    expect(plan[13]).toBe(OOM_ADJ_TOOL);
  });

  it("raises a user unit that inherited the lowered systemd's -900, and leaves the system bus", () => {
    const procs = [
      proc(1112, 1, 'systemd', ['/usr/lib/systemd/systemd', '--user'], OOM_ADJ_DAEMON),
      proc(1200, 1112, 'MainThread', ['node', 'build.js'], OOM_ADJ_DAEMON),
      proc(1201, 1112, 'pipewire', ['pipewire'], 0),
      proc(921, 1, 'dbus-daemon', ['@dbus-daemon', '--system'], 0),
    ];
    const plan = adjOf(planOomAdjust(procs, { agents: [] }));
    expect(plan).toEqual({ 1200: OOM_ADJ_TOOL });
  });
});

describe('parseProcStat', () => {
  it('reads a comm with spaces and parentheses', () => {
    expect(parseProcStat('2208 (tmux: server) S 1 2208 2208 0 -1')).toEqual({
      comm: 'tmux: server',
      ppid: 1,
    });
    expect(parseProcStat('7 (a) b) R 3 7')).toEqual({ comm: 'a) b', ppid: 3 });
    expect(parseProcStat('garbage')).toBeNull();
  });
});

describe('OomGuard.sweep', () => {
  function guard(opts: {
    procs: ProcInfo[];
    denied?: Set<number>;
    privileged?: ((w: readonly PlannedAdj[]) => Promise<Set<number> | null>) | null;
    now?: () => number;
  }): { g: OomGuard; direct: Array<[number, number]>; priv: PlannedAdj[][] } {
    const direct: Array<[number, number]> = [];
    const priv: PlannedAdj[][] = [];
    const g = new OomGuard({
      agents: () => ['claude'],
      readProcs: () => opts.procs,
      ...(opts.now ? { now: opts.now } : {}),
      writeDirect: (pid, adj) => {
        direct.push([pid, adj]);
        return opts.denied?.has(pid) ? 'denied' : 'ok';
      },
      writePrivileged:
        opts.privileged === undefined
          ? (w) => {
              priv.push([...w]);
              return Promise.resolve(new Set<number>());
            }
          : opts.privileged,
    });
    return { g, direct, priv };
  }

  const table = (): ProcInfo[] => [
    proc(10, 1, 'tmux: server', ['tmux']),
    proc(11, 10, 'claude', ['claude']),
    proc(12, 11, 'bash', ['bash', '-c', 'pnpm build']),
    proc(20, 10, 'bash', ['bash']),
    proc(21, 20, 'make', ['make']),
  ];

  it('writes directly what it may and sends only the rest through sudo, in one call', async () => {
    const t = guard({ procs: table(), denied: new Set([10, 11]) });
    const done = await t.g.sweep();
    expect(t.priv).toHaveLength(1);
    expect(t.priv[0]!.map((w) => w.pid).sort()).toEqual([10, 11]);
    expect(adjOf(done)).toEqual({
      10: OOM_ADJ_DAEMON,
      11: OOM_ADJ_AGENT,
      12: OOM_ADJ_TOOL,
      20: OOM_ADJ_TOOL,
      21: OOM_ADJ_TOOL,
    });
  });

  it('does not retry a write that needs root on a box without passwordless sudo', async () => {
    const t = guard({ procs: table(), denied: new Set([10, 11]), privileged: null });
    const first = await t.g.sweep();
    expect(adjOf(first)).toEqual({ 12: OOM_ADJ_TOOL, 20: OOM_ADJ_TOOL, 21: OOM_ADJ_TOOL });
    t.direct.length = 0;
    await t.g.sweep();
    // the raises are re-attempted (the fixture never applies them), the denied lowers are not
    expect(t.direct.map(([pid]) => pid).sort()).toEqual([12, 20, 21]);
  });

  it('collects root writes for one batch per gap, stamped after the batch', async () => {
    let clock = 0;
    const procs = table();
    const t = guard({ procs, denied: new Set([10, 11, 30]), now: () => clock });
    await t.g.sweep();
    expect(t.priv).toHaveLength(1);
    procs.push(proc(30, 12, 'MainThread', ['node', 'vitest-worker']));
    clock = 1000;
    await t.g.sweep();
    expect(t.priv).toHaveLength(1);
    clock = 3000;
    await t.g.sweep();
    expect(t.priv).toHaveLength(2);
    expect(t.priv[1]!.map((w) => w.pid)).toContain(30);
  });

  it('backs off after sudo could not run, and keeps those pids for later', async () => {
    let clock = 0;
    let calls = 0;
    const t = guard({
      procs: table(),
      denied: new Set([10]),
      now: () => clock,
      privileged: () => {
        calls += 1;
        return Promise.resolve(calls <= 2 ? null : new Set<number>());
      },
    });
    expect(adjOf(await t.g.sweep())[10]).toBeUndefined();
    clock = 5000; // inside the first backoff (6s)
    await t.g.sweep();
    expect(calls).toBe(1);
    clock = 6000;
    await t.g.sweep();
    expect(calls).toBe(2); // failed again: the next wait doubles to 12s
    clock = 17_000;
    await t.g.sweep();
    expect(calls).toBe(2);
    clock = 18_000;
    expect(adjOf(await t.g.sweep())[10]).toBe(OOM_ADJ_DAEMON);
  });

  it('never runs two sweeps at once while sudo is slow', async () => {
    let release: (v: Set<number>) => void = () => {};
    let calls = 0;
    const t = guard({
      procs: table(),
      denied: new Set([10]),
      privileged: () => {
        calls += 1;
        return new Promise((r) => (release = r));
      },
    });
    vi.useFakeTimers();
    try {
      t.g.start();
      await vi.advanceTimersByTimeAsync(5000);
      expect(calls).toBe(1);
      release(new Set());
    } finally {
      t.g.stop();
      vi.useRealTimers();
    }
  });
});
