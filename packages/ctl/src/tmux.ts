import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import type { AgentSessionStatus } from './types.js';

/** Hard cap so a pathological terminal title can't bloat the status snapshot. */
const MAX_TITLE_LEN = 120;

/**
 * Normalize a raw tmux `#{pane_title}`. tmux defaults the pane title to the
 * container hostname until an application sets it via an OSC title escape;
 * Claude Code does set a meaningful one. Returns null for the default/empty
 * cases (so the dashboard shows nothing rather than a noisy hostname) and a
 * trimmed, length-capped string otherwise. Pure — unit-tested.
 */
export function sanitizePaneTitle(
  raw: string,
  ctx: { hostname?: string; sessionName?: string },
): string | null {
  const t = raw.trim();
  if (t.length === 0) return null;
  const lower = t.toLowerCase();
  if (ctx.hostname && lower === ctx.hostname.toLowerCase()) return null;
  if (ctx.sessionName && lower === ctx.sessionName.toLowerCase()) return null;
  if (['bash', '-bash', 'sh', '-sh', 'zsh', '-zsh', 'tmux'].includes(lower)) return null;
  return t.length > MAX_TITLE_LEN ? t.slice(0, MAX_TITLE_LEN) : t;
}

/**
 * Whether a failed `tmux has-session` means the session is really gone: tmux
 * ran and said there is no such session, or no server to ask. A spawn failure
 * (127) or any other answer under, say, memory pressure proves nothing.
 */
export function isSessionGone(exitCode: number, stderr: string): boolean {
  if (exitCode !== 1) return false;
  return /can't find session|no server running|error connecting to/i.test(stderr);
}

interface ToolResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runTool(cmd: string, args: string[]): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
    child.on('error', () => resolve({ exitCode: 127, stdout, stderr }));
    child.on('close', (code) => resolve({ exitCode: code ?? -1, stdout, stderr }));
  });
}

/**
 * Probe an in-box agent tmux session (claude / codex / opencode) by name. The
 * daemon runs as `vscode` inside the box, the same user that owns the tmux
 * server socket under /tmp/tmux-1000/. A missing tmux server, missing session,
 * or tmux-not-installed all surface uniformly as `running: false`.
 *
 * Shared by the `agent-session` wire op (socket.ts) and the status reporter
 * so both report the same thing.
 */
export async function probeAgentSession(
  sessionName: string,
  knownSessionId?: string,
): Promise<AgentSessionStatus> {
  let target = sessionName;
  let has = await runTool('tmux', ['has-session', '-t', target]);
  // A `rename-session` makes the name miss while the agent runs on: the
  // session's id ($N) is rename-proof, so ask by the id seen last time.
  if (has.exitCode !== 0 && knownSessionId && isSessionGone(has.exitCode, has.stderr)) {
    const byId = await runTool('tmux', ['has-session', '-t', knownSessionId]);
    if (byId.exitCode === 0) {
      target = knownSessionId;
      has = byId;
    }
  }
  if (has.exitCode !== 0) {
    return {
      running: false,
      sessionName,
      startedAt: null,
      title: null,
      ...(isSessionGone(has.exitCode, has.stderr) ? {} : { probeFailed: true as const }),
    };
  }
  const ts = await runTool('tmux', [
    'display-message',
    '-p',
    '-t',
    target,
    '#{session_created}\t#{session_id}',
  ]);
  let startedAt: string | null = null;
  let tmuxSessionId: string | undefined;
  if (ts.exitCode === 0) {
    const [created, id] = ts.stdout.trim().split('\t');
    const secs = Number.parseInt(created ?? '', 10);
    if (Number.isFinite(secs) && secs > 0) startedAt = new Date(secs * 1000).toISOString();
    if (id?.startsWith('$')) tmuxSessionId = id;
  }
  const pt = await runTool('tmux', ['display-message', '-p', '-t', target, '#{pane_title}']);
  const title =
    pt.exitCode === 0 ? sanitizePaneTitle(pt.stdout, { hostname: hostname(), sessionName }) : null;
  return {
    running: true,
    sessionName,
    startedAt,
    title,
    ...(tmuxSessionId ? { tmuxSessionId } : {}),
  };
}

/**
 * The last `lines` lines of a session's pane, wrapped lines joined (`-J`), or
 * null when tmux fails. `target` is a session name or its `$N` id.
 */
export async function capturePane(target: string, lines = 200): Promise<string | null> {
  const r = await runTool('tmux', ['capture-pane', '-p', '-J', '-S', `-${lines}`, '-t', target]);
  return r.exitCode === 0 ? r.stdout : null;
}
