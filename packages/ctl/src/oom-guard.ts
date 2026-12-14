// Keeps the box's agent alive through an out-of-memory spike. When a box runs
// out of memory the kernel kills the process with the highest oom_score, which
// is its share of memory plus `oom_score_adj`. Everything used to run at 0, and
// Ubuntu runs the user's systemd at 100 and the session dbus at 200, so a swarm
// of small build/test workers (each a few dozen points) lost to neither: the
// kernel killed systemd and dbus, the user session went down, and the agent's
// tmux server with it.
//
// The fix is a sweep, not a launch flag, for two reasons. `oom_score_adj` is
// inherited across fork, so a negative value on tmux or the agent would protect
// every build the agent starts too; the tool processes have to be raised after
// they appear. And the agent is started from many places (each agent's docker
// module, the cloud attach path, the detached queue launcher), while ctl is the
// one process every box on every provider runs.
//
// Lowering a value needs CAP_SYS_RESOURCE (root, through `sudo -n`). Raising
// needs only write access to `/proc/<pid>/oom_score_adj`, which the box user
// has for its own processes EXCEPT node ones: every box image gives node
// `cap_net_bind_service`, which makes a node process non-dumpable and its /proc
// files root-owned, so raising a node build goes through sudo too. A docker
// box has sudo but no CAP_SYS_RESOURCE: raises land, lowers fail (once per
// pid, never retried), so the agent stays at 0 and every tool command goes to
// +500, which is still enough to make a build the kernel's first choice.
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

/**
 * `oom_score_adj` is Linux's. A macOS box (vz-macos) has no per-process kill
 * priority the box user can set (jetsam's is entitlement-gated), so the guard
 * does not run there.
 */
export const OOM_GUARD_SUPPORTED = process.platform === 'linux';

/** tmux servers, ctl, the user's systemd and dbus. */
export const OOM_ADJ_DAEMON = -900;
/** The agent and its launch wrappers. Milder, so a leaking agent still loses to the daemons. */
export const OOM_ADJ_AGENT = -500;
/** Floor for every other process under tmux or ctl: builds, tests, services, user shells. */
export const OOM_ADJ_TOOL = 500;

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** `/proc/<pid>/comm`, as the kernel truncates it (15 chars). */
  comm: string;
  argv: readonly string[];
  /** Current `oom_score_adj`. */
  adj: number;
  /** Real uid; absent in fixtures that do not care. */
  uid?: number;
}

/** A service agent's unit process (openclaw), which has no tmux pane. */
export interface AgentService {
  agent: string;
  pid: number;
}

export interface OomPolicy {
  /** Agent ids recognised by name in a tmux pane (claude, codex, opencode, pi, ...). */
  agents: readonly string[];
  services?: readonly AgentService[];
  /**
   * The box user's uid. Any of its processes outside the protected set whose
   * score is not above the agent's is raised too, wherever its parent is: a
   * `nohup pnpm dev &` re-parented to PID 1 otherwise keeps the agent's score.
   */
  boxUid?: number;
}

export type OomRole = 'daemon' | 'agent' | 'tool';

export interface PlannedAdj {
  pid: number;
  adj: number;
  role: OomRole;
}

/** Processes that only launch the agent (`bash -lc '... exec claude'`, `env K=V claude`). */
const WRAPPER_COMMS = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'env',
  'timeout',
  'script',
  'sudo',
  'su',
  'runuser',
  'setsid',
  'nohup',
  'stdbuf',
  'choom',
  'nice',
  'ionice',
]);

function isTmuxServer(p: ProcInfo): boolean {
  return p.comm === 'tmux: server';
}

/**
 * The long-lived ctl processes. `mcp` is the agent's MCP bridge, which the agent
 * spawns: as protected as the agent, not more. A one-shot `agentbox-ctl
 * claude-state` hook is left as a tool.
 */
const CTL_ROLES = new Map<string, OomRole>([
  ['daemon', 'daemon'],
  ['mcp', 'agent'],
]);

/** What a node process's comm reads as: node >= 22 renames its main thread. */
const NODE_COMMS = new Set(['MainThread', 'node', 'agentbox-ctl']);

function ctlRole(p: ProcInfo): OomRole | undefined {
  // comm cannot tell ctl from any other node process; argv can:
  // `node /usr/local/bin/agentbox-ctl daemon`.
  if (!NODE_COMMS.has(p.comm)) return undefined;
  const i = p.argv.slice(0, 2).findIndex((a) => basename(a) === 'agentbox-ctl');
  return i === -1 ? undefined : CTL_ROLES.get(p.argv[i + 1] ?? '');
}

function isCtlDaemon(p: ProcInfo): boolean {
  return ctlRole(p) === 'daemon';
}

/** The box user's systemd and session bus; the system bus is not ours to move. */
function isSessionDaemon(p: ProcInfo): boolean {
  if (p.comm === 'dbus-daemon') return p.argv.includes('--session');
  if (p.comm.startsWith('dbus-broker')) return p.argv.includes('user');
  return p.comm === 'systemd' && p.pid !== 1 && p.argv.includes('--user');
}

/** `pi` must not match `pip` or `ping`: the id exactly, or the id plus `-`/`.`. */
function namesAgent(name: string, agent: string): boolean {
  return name === agent || name.startsWith(`${agent}-`) || name.startsWith(`${agent}.`);
}

/**
 * The agent id a process is the program of, if any. Only a process that names
 * the agent counts: a wrapper shell's lone child may as well be the `pnpm build`
 * a user typed after the agent exited. codex's npm launcher (`codex.js` under
 * node) runs its native `codex-<target>` binary as a child. Matched on the agent
 * id, never on "same comm as the parent": node-based agents (pi) and a `node
 * build.js` tool share the comm `MainThread`.
 */
function agentProgram(p: ProcInfo, agents: readonly string[]): string | undefined {
  const names = [p.comm, ...p.argv.slice(0, 2).map((a) => basename(a))];
  return agents.find((agent) => names.some((n) => namesAgent(n, agent)));
}

/**
 * The `oom_score_adj` writes that bring the process table to the policy. Pure.
 *
 * - daemon (-900): tmux servers, the agentbox-ctl daemon, the box user's
 *   systemd and session bus.
 * - agent (-500): a process that names an agent, found in a tmux pane (directly
 *   or under launch wrappers, which join the agent role only when they lead to
 *   it) or as a service agent's unit; the agent's own re-execs; ctl's MCP bridge.
 *   Which tmux session it runs in does not matter, so a renamed or
 *   `--session-name` session is found the same way.
 * - tool (>= +500): every other pane process and what runs in it, everything
 *   below an agent or ctl, and (with `boxUid`) every other box-user process not
 *   above the agent's score: orphaned background jobs included.
 *
 * Never raises a protected process that is already lower, and never lowers a
 * tool that is already higher: a value someone set on purpose is kept. The one
 * exception is an agent process at exactly -900, which it inherited from tmux.
 */
export function planOomAdjust(procs: readonly ProcInfo[], policy: OomPolicy): PlannedAdj[] {
  const byPid = new Map<number, ProcInfo>();
  const children = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    byPid.set(p.pid, p);
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  const kids = (pid: number): ProcInfo[] => children.get(pid) ?? [];

  const role = new Map<number, OomRole>();
  for (const p of procs) {
    if (isTmuxServer(p) || isSessionDaemon(p)) role.set(p.pid, 'daemon');
    else {
      const r = ctlRole(p);
      if (r) role.set(p.pid, r);
    }
  }

  const reexecs = (p: ProcInfo, agent: string): void => {
    for (const c of kids(p.pid)) {
      if (role.has(c.pid) || agentProgram(c, [agent]) === undefined) continue;
      role.set(c.pid, 'agent');
      reexecs(c, agent);
    }
  };
  // Marks the agent below `p` and the wrappers leading to it; true when found.
  const findAgent = (p: ProcInfo, agents: readonly string[]): boolean => {
    if (role.has(p.pid)) return false;
    const agent = agentProgram(p, agents);
    if (agent !== undefined) {
      role.set(p.pid, 'agent');
      reexecs(p, agent);
      return true;
    }
    if (!WRAPPER_COMMS.has(p.comm)) return false;
    let found = false;
    for (const c of kids(p.pid)) if (findAgent(c, agents)) found = true;
    if (found) role.set(p.pid, 'agent');
    return found;
  };

  const stack: ProcInfo[] = [];
  for (const svc of policy.services ?? []) {
    const p = byPid.get(svc.pid);
    if (p) findAgent(p, [svc.agent]);
  }
  for (const server of procs) {
    if (!isTmuxServer(server)) continue;
    for (const pane of kids(server.pid)) {
      findAgent(pane, policy.agents);
      // A pane that is not the agent (a shell, a `pnpm dev` window) inherited
      // the server's -900: it is a tool like what runs in it.
      stack.push(pane);
    }
  }
  for (const p of procs) {
    const r = role.get(p.pid);
    if (r === 'agent' || (r === 'daemon' && isCtlDaemon(p))) stack.push(...kids(p.pid));
    else if (r === 'daemon' && isSessionDaemon(p)) {
      // A user unit started after the guard lowered systemd inherits -900;
      // anything the unit set for itself is left as it is.
      for (const c of kids(p.pid)) if (!role.has(c.pid) && c.adj <= OOM_ADJ_DAEMON) stack.push(c);
    }
  }
  while (stack.length > 0) {
    const p = stack.pop()!;
    if (role.has(p.pid)) continue;
    role.set(p.pid, 'tool');
    stack.push(...kids(p.pid));
  }

  // Any other box-user process the agent does not outrank: an orphaned
  // background job, a shell's `&` child after the shell exited. Never PID 1 or
  // an ancestor of a protected process (the container's entrypoint, the shell
  // that started ctl), whose death would take the protected one with it.
  if (policy.boxUid !== undefined) {
    const agentAdjs = procs.filter((p) => role.get(p.pid) === 'agent').map((p) => p.adj);
    const ceiling = agentAdjs.length > 0 ? Math.max(...agentAdjs) : OOM_ADJ_AGENT;
    const keep = new Set<number>([1]);
    for (const p of procs) {
      const r = role.get(p.pid);
      if (r !== 'daemon' && r !== 'agent') continue;
      for (let q = byPid.get(p.ppid); q && !keep.has(q.pid); q = byPid.get(q.ppid)) {
        keep.add(q.pid);
      }
    }
    for (const p of procs) {
      if (role.has(p.pid) || keep.has(p.pid)) continue;
      if (p.uid !== policy.boxUid || !(p.adj <= ceiling)) continue;
      role.set(p.pid, 'tool');
    }
  }

  const out: PlannedAdj[] = [];
  for (const p of procs) {
    const r = role.get(p.pid);
    if (!r || Number.isNaN(p.adj)) continue;
    if (r === 'tool') {
      if (p.adj < OOM_ADJ_TOOL) out.push({ pid: p.pid, adj: OOM_ADJ_TOOL, role: r });
      continue;
    }
    const target = r === 'daemon' ? OOM_ADJ_DAEMON : OOM_ADJ_AGENT;
    // An agent's wrapper forked from tmux inherits -900; bring it up to -500.
    // Otherwise protected processes move only toward their target.
    if (p.adj > target || (r === 'agent' && p.adj === OOM_ADJ_DAEMON)) {
      out.push({ pid: p.pid, adj: target, role: r });
    }
  }
  return out;
}

/** Parse `/proc/<pid>/stat`: comm is between the first `(` and the LAST `)`. */
export function parseProcStat(stat: string): { comm: string; ppid: number } | null {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open === -1 || close === -1 || close < open) return null;
  const rest = stat.slice(close + 2).split(' ');
  const ppid = Number.parseInt(rest[1] ?? '', 10);
  if (!Number.isInteger(ppid)) return null;
  return { comm: stat.slice(open + 1, close), ppid };
}

/**
 * Read the process table from `/proc`. Processes that vanish mid-read are
 * skipped. `argv`, `adj` and `uid` are read on first use, so a sweep reads only
 * what the planner asks for.
 */
export function readProcTable(root = '/proc'): ProcInfo[] {
  const out: ProcInfo[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat: ReturnType<typeof parseProcStat>;
    try {
      stat = parseProcStat(readFileSync(`${root}/${name}/stat`, 'utf8'));
    } catch {
      continue;
    }
    if (!stat) continue;
    const dir = `${root}/${name}`;
    let argv: string[] | undefined;
    let adj: number | undefined;
    let uid: number | undefined;
    out.push({
      pid: Number(name),
      ppid: stat.ppid,
      comm: stat.comm,
      get argv(): readonly string[] {
        if (argv === undefined) {
          try {
            argv = readFileSync(`${dir}/cmdline`, 'utf8').split('\0').filter(Boolean);
          } catch {
            argv = [];
          }
        }
        return argv;
      },
      get uid(): number {
        if (uid === undefined) {
          try {
            const m = /^Uid:\s+(\d+)/m.exec(readFileSync(`${dir}/status`, 'utf8'));
            uid = m ? Number(m[1]) : Number.NaN;
          } catch {
            uid = Number.NaN;
          }
        }
        return uid;
      },
      get adj(): number {
        if (adj === undefined) {
          try {
            adj = Number.parseInt(readFileSync(`${dir}/oom_score_adj`, 'utf8'), 10);
          } catch {
            adj = Number.NaN;
          }
        }
        return adj;
      },
    });
  }
  return out;
}

export type DirectWrite = (pid: number, adj: number) => 'ok' | 'denied' | 'gone';

const writeDirect: DirectWrite = (pid, adj) => {
  try {
    writeFileSync(`/proc/${String(pid)}/oom_score_adj`, String(adj));
    return 'ok';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'denied';
  }
};

/**
 * Apply writes as root through `sudo -n`; answers the pids that failed, or null
 * when sudo itself did not run to completion (retried after a backoff).
 */
export type PrivilegedWrite = (writes: readonly PlannedAdj[]) => Promise<Set<number> | null>;

/** Writes per `sudo` call: one `sh -c` argument must stay under MAX_ARG_STRLEN (128 KiB). */
const SUDO_CHUNK = 500;

interface RunResult {
  status: number | null;
  stdout: string;
  failed: boolean;
}

/** Async, so a slow sudo under memory pressure never blocks the daemon's event loop. */
function run(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs }, (err, stdout) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      const status = e ? (typeof e.code === 'number' ? e.code : null) : 0;
      resolve({ status, stdout: stdout ?? '', failed: !!e && (status === null || !!e.killed) });
    });
  });
}

const writeWithSudo: PrivilegedWrite = async (writes) => {
  const failed = new Set<number>();
  for (let i = 0; i < writes.length; i += SUDO_CHUNK) {
    const chunk = writes.slice(i, i + SUDO_CHUNK);
    // pid and adj are integers we produced, so the script needs no quoting.
    const script = chunk
      .map(
        (w) =>
          `echo ${String(w.adj)} > /proc/${String(w.pid)}/oom_score_adj 2>/dev/null || echo ${String(w.pid)}`,
      )
      .join('; ');
    const r = await run('sudo', ['-n', 'sh', '-c', script], 5000);
    if (r.failed) return null;
    if (r.status !== 0 && !r.stdout) {
      for (const w of chunk) failed.add(w.pid);
      continue;
    }
    for (const l of r.stdout.split('\n')) {
      const n = Number.parseInt(l, 10);
      if (Number.isInteger(n)) failed.add(n);
    }
  }
  return failed;
};

/** true / false when sudo answered, undefined when it could not (timeout, spawn hiccup): ask again later. */
async function hasPasswordlessSudo(): Promise<boolean | undefined> {
  const r = await run('sudo', ['-n', 'true'], 5000);
  if (r.status === 0) return true;
  if (r.failed) return undefined;
  return false; // sudo ran and wants a password, or is not installed
}

export interface OomGuardOptions {
  /** Agent ids to recognise; read on every sweep, so a later setSessions is seen. */
  agents: () => readonly string[];
  /** The running unit processes of service agents (openclaw), which have no tmux pane. */
  agentServices?: () => readonly AgentService[];
  /** Whose orphaned processes are raised; default: ctl's own uid. */
  boxUid?: number;
  intervalMs?: number;
  readProcs?: () => ProcInfo[];
  writeDirect?: DirectWrite;
  /** null: no passwordless sudo, so writes that need root are skipped. */
  writePrivileged?: PrivilegedWrite | null;
  log?: (msg: string) => void;
  /** Clock for the sudo gap and backoff (tests). */
  now?: () => number;
}

/**
 * Gap between two sudo batches. A churning build spawns new node workers (which
 * only root can raise, see the top of the file) all the time: they are collected
 * for one batch rather than a sudo each.
 */
const SUDO_GAP_MS = 3000;
/** Longest wait after sudo failed to run (timed out under memory pressure). */
const SUDO_BACKOFF_MAX_MS = 60_000;

/**
 * The periodic half of {@link planOomAdjust}: reads `/proc`, writes what the
 * plan says. A write that failed is not retried for the same pid and value, so a
 * box without sudo does not spawn one every sweep.
 */
export class OomGuard {
  private readonly opts: OomGuardOptions;
  private readonly intervalMs: number;
  private readonly readProcs: () => ProcInfo[];
  private readonly direct: DirectWrite;
  private readonly boxUid: number | undefined;
  private privileged: PrivilegedWrite | null | undefined;
  private readonly failed = new Map<number, number>();
  /** No sudo batch before this time: the gap after a batch, or a backoff after a failed one. */
  private nextPrivilegedAt = -Infinity;
  private backoffMs = SUDO_GAP_MS;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private warned = false;

  constructor(opts: OomGuardOptions) {
    this.opts = opts;
    this.intervalMs = opts.intervalMs ?? 1000;
    this.readProcs = opts.readProcs ?? (() => readProcTable());
    this.direct = opts.writeDirect ?? writeDirect;
    this.privileged = opts.writePrivileged;
    this.boxUid = opts.boxUid ?? process.getuid?.();
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    // Never let a sweep take the daemon down: it is a protection, not a duty.
    // A sweep waiting on sudo is not overlapped by the next tick.
    const tick = (): void => {
      if (this.running) return;
      this.running = true;
      this.sweep()
        .catch((err: unknown) => {
          if (this.warned) return;
          this.warned = true;
          this.opts.log?.(
            `oom guard: sweep failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          this.running = false;
        });
    };
    tick();
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass; answers the writes that landed. */
  async sweep(): Promise<PlannedAdj[]> {
    const procs = this.readProcs();
    const plan = planOomAdjust(procs, {
      agents: this.opts.agents(),
      services: this.opts.agentServices?.() ?? [],
      ...(this.boxUid !== undefined ? { boxUid: this.boxUid } : {}),
    });
    const live = new Set(procs.map((p) => p.pid));
    for (const pid of this.failed.keys()) if (!live.has(pid)) this.failed.delete(pid);

    const done: PlannedAdj[] = [];
    const needRoot: PlannedAdj[] = [];
    for (const w of plan) {
      if (this.failed.get(w.pid) === w.adj) continue;
      const r = this.direct(w.pid, w.adj);
      if (r === 'ok') done.push(w);
      else if (r === 'denied') needRoot.push(w);
    }
    // What waits for the next batch is re-planned then, not lost.
    if (needRoot.length === 0 || this.now() < this.nextPrivilegedAt) return done;

    const priv = await this.privilegedWriter();
    // null: sudo could not run this time (undecided, timed out): back off.
    const failedPids =
      priv === undefined
        ? null
        : priv === null
          ? new Set(needRoot.map((w) => w.pid))
          : await priv(needRoot);
    if (failedPids === null) {
      this.backoffMs = Math.min(this.backoffMs * 2, SUDO_BACKOFF_MAX_MS);
    } else {
      this.backoffMs = SUDO_GAP_MS;
      for (const w of needRoot) {
        if (failedPids.has(w.pid)) this.failed.set(w.pid, w.adj);
        else done.push(w);
      }
      if (failedPids.size > 0 && !this.warned) {
        this.warned = true;
        this.opts.log?.(
          `oom guard: ${String(failedPids.size)} oom_score_adj write(s) need root and were skipped${priv ? '' : ' (no passwordless sudo)'}`,
        );
      }
    }
    // Stamped after the batch, so a slow sudo does not eat its own gap.
    this.nextPrivilegedAt = this.now() + this.backoffMs;
    return done;
  }

  /** undefined: not known yet (sudo did not answer); asked again next batch. */
  private async privilegedWriter(): Promise<PrivilegedWrite | null | undefined> {
    if (this.privileged !== undefined) return this.privileged;
    const sudo = await hasPasswordlessSudo();
    if (sudo === undefined) return undefined;
    this.privileged = sudo ? writeWithSudo : null;
    return this.privileged;
  }
}
