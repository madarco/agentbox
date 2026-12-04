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
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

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
}

/** Where an agent starts: its tmux session's pane process, or a service agent's unit process. */
export interface AgentPane {
  agent: string;
  panePid: number;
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
 * Whether a process is the agent's own program rather than a tool it runs.
 * Only a process that names the agent counts: a wrapper shell's lone child may
 * as well be the `pnpm build` a user typed after the agent exited.
 * codex's npm launcher (`codex.js` under node) runs its native `codex-<target>`
 * binary as a child. Matched on the agent id, never on "same comm as the
 * parent": node-based agents (pi) and a `node build.js` tool share the comm
 * `MainThread`.
 */
function isAgentProgram(p: ProcInfo, agent: string): boolean {
  if (namesAgent(p.comm, agent)) return true;
  return p.argv.slice(0, 2).some((a) => namesAgent(basename(a), agent));
}

/**
 * The `oom_score_adj` writes that bring the process table to the policy. Pure.
 *
 * - daemon (-900): tmux servers, the agentbox-ctl daemon, the box user's
 *   systemd and session bus.
 * - agent (-500): each agent pane's (or service agent unit's) launch chain
 *   (wrappers down to the agent), the agent's own re-execs, and ctl's MCP bridge.
 * - tool (>= +500): every other descendant of a tmux pane, of ctl, or of an
 *   agent: the agent's commands, ctl's services and tasks, other panes' work.
 *
 * `panes` null means the pane -> session mapping is unknown (tmux did not
 * answer): nothing under a tmux server is touched then, because the agent
 * itself would read as a tool. `services` are the unit processes of service
 * agents (openclaw), children of ctl, protected like a pane. A pane process that is not a watched agent's is
 * never raised either (an agent whose session ctl has not learned yet); only
 * what runs inside it is.
 *
 * Never raises a protected process that is already lower, and never lowers a
 * tool that is already higher: a value someone set on purpose is kept. The one
 * exception is an agent process at exactly -900, which it inherited from tmux.
 */
export function planOomAdjust(
  procs: readonly ProcInfo[],
  panes: readonly AgentPane[] | null,
  services: readonly AgentPane[] = [],
): PlannedAdj[] {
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

  // The agent chain of each watched pane: wrappers stay in it, and a wrapper's
  // non-wrapper child is the agent only when it names the agent. A `bash` pane
  // running `pnpm build` beside (or after) the agent is not the agent.
  for (const { agent, panePid } of [...(panes ?? []), ...services]) {
    const pane = byPid.get(panePid);
    if (!pane || role.has(pane.pid)) continue;
    const chain = (p: ProcInfo): void => {
      role.set(p.pid, 'agent');
      if (!WRAPPER_COMMS.has(p.comm)) {
        reexecs(p);
        return;
      }
      for (const c of kids(p.pid)) {
        if (role.has(c.pid)) continue;
        if (WRAPPER_COMMS.has(c.comm) || isAgentProgram(c, agent)) chain(c);
      }
    };
    const reexecs = (p: ProcInfo): void => {
      for (const c of kids(p.pid)) {
        if (role.has(c.pid) || !isAgentProgram(c, agent)) continue;
        role.set(c.pid, 'agent');
        reexecs(c);
      }
    };
    chain(pane);
  }

  // Everything else under ctl, an agent, or a tmux pane is a tool.
  const stack: ProcInfo[] = [];
  for (const p of procs) {
    const r = role.get(p.pid);
    if (r === 'agent') stack.push(...kids(p.pid));
    else if (r === 'daemon' && isTmuxServer(p)) {
      // Unknown mapping: leave the whole server alone this sweep.
      if (panes === null) continue;
      for (const pane of kids(p.pid)) if (!role.has(pane.pid)) stack.push(...kids(pane.pid));
    } else if (r === 'daemon' && isSessionDaemon(p)) {
      // A user unit started after the guard lowered systemd inherits -900;
      // anything the unit set for itself is left as it is.
      for (const c of kids(p.pid)) if (!role.has(c.pid) && c.adj <= OOM_ADJ_DAEMON) stack.push(c);
    } else if (r === 'daemon' && isCtlDaemon(p)) stack.push(...kids(p.pid));
  }
  while (stack.length > 0) {
    const p = stack.pop()!;
    if (role.has(p.pid)) continue;
    role.set(p.pid, 'tool');
    stack.push(...kids(p.pid));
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
 * skipped. `argv` and `adj` are read on first use: the planner needs them for a
 * few dozen processes, and this runs twice a second.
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
 * Apply writes as root in ONE `sudo -n` call; answers the pids that failed, or
 * null when sudo itself did not run to completion (retried later).
 */
export type PrivilegedWrite = (writes: readonly PlannedAdj[]) => Set<number> | null;

/** Writes per `sudo` call: one `sh -c` argument must stay under MAX_ARG_STRLEN (128 KiB). */
const SUDO_CHUNK = 500;

const writeWithSudo: PrivilegedWrite = (writes) => {
  const failed = new Set<number>();
  for (let i = 0; i < writes.length; i += SUDO_CHUNK) {
    const r = writeChunkWithSudo(writes.slice(i, i + SUDO_CHUNK));
    if (r === null) return null;
    for (const pid of r) failed.add(pid);
  }
  return failed;
};

function writeChunkWithSudo(writes: readonly PlannedAdj[]): Set<number> | null {
  // pid and adj are integers we produced, so the script needs no quoting.
  const script = writes
    .map(
      (w) =>
        `echo ${String(w.adj)} > /proc/${String(w.pid)}/oom_score_adj 2>/dev/null || echo ${String(w.pid)}`,
    )
    .join('; ');
  const r = spawnSync('sudo', ['-n', 'sh', '-c', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 2000,
  });
  if (r.error || r.signal) return null;
  if (r.status !== 0 && !r.stdout) return new Set(writes.map((w) => w.pid));
  return new Set(
    r.stdout
      .split('\n')
      .map((l) => Number.parseInt(l, 10))
      .filter((n) => Number.isInteger(n)),
  );
}

/** true / false when sudo answered, undefined when it could not (timeout, spawn hiccup): ask again later. */
function hasPasswordlessSudo(): boolean | undefined {
  const r = spawnSync('sudo', ['-n', 'true'], { stdio: 'ignore', timeout: 2000 });
  if (r.status === 0) return true;
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false;
  if (r.error || r.signal) return undefined;
  return false; // sudo ran and wants a password
}

export interface OomGuardOptions {
  /** Agent tmux sessions to protect; read on every sweep, so a later setSessions is seen. */
  sessionNames: () => readonly { agent: string; sessionName: string }[];
  /** The running unit processes of service agents (openclaw), which have no tmux pane. */
  agentServices?: () => readonly AgentPane[];
  intervalMs?: number;
  readProcs?: () => ProcInfo[];
  /** `session_name -> pane_pid` rows of every tmux pane, or null when tmux is not up. */
  listPanes?: () => Array<{ session: string; panePid: number }> | null;
  writeDirect?: DirectWrite;
  /** null: no passwordless sudo, so writes that need root are skipped. */
  writePrivileged?: PrivilegedWrite | null;
  log?: (msg: string) => void;
  /** Clock for the sudo rate limit (tests). */
  now?: () => number;
}

const SUDO_MIN_GAP_MS = 2000;

function listTmuxPanes(): Array<{ session: string; panePid: number }> | null {
  const r = spawnSync('tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{pane_pid}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1500,
  });
  if (r.status !== 0) return null;
  const rows: Array<{ session: string; panePid: number }> = [];
  for (const line of r.stdout.split('\n')) {
    const [session, pid] = line.split('\t');
    const panePid = Number.parseInt(pid ?? '', 10);
    if (session && Number.isInteger(panePid)) rows.push({ session, panePid });
  }
  return rows;
}

/**
 * The periodic half of {@link planOomAdjust}: reads `/proc`, writes what the
 * plan says. A write that failed is not retried for the same pid and value, so a
 * box without sudo does not spawn one every sweep.
 */
export class OomGuard {
  private readonly opts: OomGuardOptions;
  private readonly intervalMs: number;
  private readonly readProcs: () => ProcInfo[];
  private readonly listPanes: () => Array<{ session: string; panePid: number }> | null;
  private readonly direct: DirectWrite;
  private privileged: PrivilegedWrite | null | undefined;
  private readonly failed = new Map<number, number>();
  /** When the last `sudo` batch ran: at most one per {@link SUDO_MIN_GAP_MS}. */
  private lastPrivilegedAt = -Infinity;
  private readonly now: () => number;
  /** tmux pane lookup, re-run only when the set of tmux server children changes. */
  private paneCache: { key: string; rows: Array<{ session: string; panePid: number }> } | null =
    null;
  private timer: NodeJS.Timeout | null = null;
  private warned = false;

  constructor(opts: OomGuardOptions) {
    this.opts = opts;
    this.intervalMs = opts.intervalMs ?? 500;
    this.readProcs = opts.readProcs ?? (() => readProcTable());
    this.listPanes = opts.listPanes ?? listTmuxPanes;
    this.direct = opts.writeDirect ?? writeDirect;
    this.privileged = opts.writePrivileged;
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    // Never let a sweep take the daemon down: it is a protection, not a duty.
    const tick = (): void => {
      try {
        this.sweep();
      } catch (err) {
        if (this.warned) return;
        this.warned = true;
        this.opts.log?.(
          `oom guard: sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    tick();
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass; answers the writes that landed (tests, and the daemon's first-sweep log). */
  sweep(): PlannedAdj[] {
    const procs = this.readProcs();
    const plan = planOomAdjust(procs, this.agentPanes(procs), this.opts.agentServices?.() ?? []);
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
    // sudo blocks the daemon's loop, and a long `sudo apt-get` keeps spawning
    // root children that only root can raise: one batch per gap, the rest wait
    // for the next sweep (they are re-planned, not lost).
    if (needRoot.length > 0 && this.now() - this.lastPrivilegedAt >= SUDO_MIN_GAP_MS) {
      this.lastPrivilegedAt = this.now();
      const priv = this.privilegedWriter();
      // null: sudo could not run this time (undecided, timed out): retry later.
      const failedPids =
        priv === undefined
          ? null
          : priv === null
            ? new Set(needRoot.map((w) => w.pid))
            : priv(needRoot);
      if (failedPids) {
        for (const w of needRoot) {
          if (failedPids.has(w.pid)) this.failed.set(w.pid, w.adj);
          else done.push(w);
        }
      }
      if (failedPids && failedPids.size > 0 && !this.warned) {
        this.warned = true;
        this.opts.log?.(
          `oom guard: ${String(failedPids.size)} oom_score_adj write(s) need root and were skipped${priv ? '' : ' (no passwordless sudo)'}`,
        );
      }
    }
    return done;
  }

  /** undefined: not known yet (sudo did not answer); asked again next batch. */
  private privilegedWriter(): PrivilegedWrite | null | undefined {
    if (this.privileged !== undefined) return this.privileged;
    const sudo = hasPasswordlessSudo();
    if (sudo === undefined) return undefined;
    this.privileged = sudo ? writeWithSudo : null;
    return this.privileged;
  }

  /** null when tmux did not answer: then the planner leaves tmux's processes alone. */
  private agentPanes(procs: readonly ProcInfo[]): AgentPane[] | null {
    const servers = new Set(procs.filter(isTmuxServer).map((p) => p.pid));
    if (servers.size === 0) {
      this.paneCache = null;
      return [];
    }
    const key = procs
      .filter((p) => servers.has(p.ppid))
      .map((p) => p.pid)
      .sort((a, b) => a - b)
      .join(',');
    if (this.paneCache?.key !== key) {
      const rows = this.listPanes();
      // A failed answer is not cached: the next sweep asks again.
      if (rows === null) {
        this.paneCache = null;
        return null;
      }
      this.paneCache = { key, rows };
    }
    const byName = new Map(this.opts.sessionNames().map((s) => [s.sessionName, s.agent]));
    const out: AgentPane[] = [];
    for (const row of this.paneCache.rows) {
      const agent = byName.get(row.session);
      if (agent) out.push({ agent, panePid: row.panePid });
    }
    return out;
  }
}
