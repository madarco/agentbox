import { Command } from 'commander';
import { agentState } from '../client.js';
import {
  appendHistoryBinding,
  clearAgentSessionPointer,
  clearAgentSessionPointerIf,
  recordAgentSessionId,
} from '../session-pointer.js';
import {
  AGENT_ACTIVITY_STATES,
  DEFAULT_SOCKET_PATH,
  type AgentActivityState,
  type AgentPlanPayload,
  type AgentQuestionPayload,
} from '../types.js';
import type { AgentId } from '@agentbox/core';

export interface AgentStateOptions {
  socket: string;
  payloadStdin?: boolean;
  clearPending?: boolean;
  captureSession?: boolean;
  clearSession?: boolean;
  skipUnnamedSubagent?: boolean;
  ack?: boolean;
}

/**
 * Exit code of `--ack` when the daemon did not take the report (EX_TEMPFAIL).
 * Distinct from commander's 1 for an unknown option, so a caller can tell a
 * failed delivery from a ctl too old to know the flag.
 */
export const AGENT_STATE_NOT_DELIVERED = 75;

/**
 * Per-box session pointers, so a box restart can resume the conversation that
 * was actually running. Only an agent that exposes a resumable session id can
 * have one — Claude does (its hooks carry `session_id`), Codex does not (the
 * supervisor drops a presence marker instead), OpenCode has no resume at all.
 * An agent absent from this table accepts the capture flags and has nothing to
 * record, which is the right default for a new agent.
 */

/**
 * The frozen per-agent command names, with the wording each one's help text has
 * always carried. Data, not code: adding an agent does NOT add a row here — a
 * new agent uses `agent-state <id>`. These exist only because hook files already
 * on disk in shared config volumes invoke them by name.
 */
export const LEGACY_AGENT_STATE_COMMANDS: readonly {
  agent: AgentId;
  label: string;
  producer: string;
}[] = [
  { agent: 'claude', label: 'Claude', producer: 'hooks' },
  { agent: 'codex', label: 'Codex', producer: 'hooks' },
  { agent: 'opencode', label: 'OpenCode', producer: 'the plugin' },
];

/**
 * Build a state-reporting command.
 *
 * ONE implementation for every agent. It is exposed twice on purpose:
 *
 *  - `agent-state <agent> <state>` — the generic form. What a new agent uses;
 *    nothing per-agent has to be added to ctl for it to report activity.
 *  - `<agent>-state <state>` — the frozen per-agent names, generated from the
 *    built-in list. These are NOT a courtesy alias: the seeded hook/plugin files
 *    that invoke them live in agent config volumes SHARED BETWEEN BOXES, so a
 *    `hooks.json` written by one box's image can be read by a box running an
 *    older baked ctl. Keeping the names (and leaving the seeded bytes alone)
 *    is what makes that safe in both directions.
 *
 * MUST be non-disruptive: it always exits 0 (even on a bad arg or an
 * unreachable / dead daemon) with a short connect timeout, so an agent's turn is
 * never blocked or failed by a hook.
 *
 * With `--payload-stdin`, also reads the agent's hook JSON from stdin and, for
 * `end-plan` / `question` states, extracts the plan body or the questions array
 * so the host can surface them via `agentbox agent get-plan-question` without
 * scraping the terminal.
 *
 * With `--capture-session`, reads the same hook JSON and records `session_id` to
 * the box's pointer so a restart can resume the exact conversation. Wired onto
 * frequently-firing hooks (SessionStart / Stop) so the pointer tracks `/new` and
 * `/branch`, which mint fresh session ids. `--clear-session` (SessionEnd) drops
 * it synchronously, ahead of the reporter's running->stopped backstop.
 */
export function buildAgentStateCommand(
  spec: { kind: 'generic' } | { kind: 'agent'; agent: AgentId; label: string; producer: string },
): Command {
  const generic = spec.kind === 'generic';
  const cmd = new Command(generic ? 'agent-state' : `${spec.agent}-state`).description(
    generic
      ? 'Report an agent activity state to the box supervisor (used by hooks)'
      : `Report ${spec.label} activity state to the box supervisor (used by ${spec.producer})`,
  );
  if (generic) cmd.argument('<agent>', 'agent id (claude, codex, opencode, ...)');
  cmd
    .argument('<state>', `one of: ${AGENT_ACTIVITY_STATES.join(', ')}`)
    .option('--socket <path>', 'unix socket path', DEFAULT_SOCKET_PATH)
    .option('--payload-stdin', "parse the agent's hook JSON from stdin (pre-tool plan/question)")
    .option('--clear-pending', 'force-clear a sticky end-plan/question state (post-tool cleanup)')
    .option('--capture-session', "record the hook's session_id to the box's session pointer")
    .option(
      '--clear-session',
      "drop the box's session pointer (SessionEnd); only if it still holds the stdin payload's session_id when one is piped",
    )
    .option(
      '--ack',
      `exit ${String(AGENT_STATE_NOT_DELIVERED)} when the daemon did not take the report (default: always exit 0)`,
    )
    .option(
      '--skip-unnamed-subagent',
      "report nothing when the stdin payload's agent_type is empty (claude's hidden prompt-suggestion fork)",
    )
    .action(async (...argv: unknown[]) => {
      // commander passes (…args, options, command); the arg count differs
      // between the two forms, so read positionally from the front.
      const agent = generic ? (argv[0] as string) : spec.agent;
      const state = (generic ? argv[1] : argv[0]) as string;
      const opts = (generic ? argv[2] : argv[1]) as AgentStateOptions;
      const delivered = await reportAgentState(agent, state, opts);
      process.exit(opts.ack && !delivered ? AGENT_STATE_NOT_DELIVERED : 0);
    });
  return cmd;
}

/**
 * The command body, split out so it is reachable from a unit test. Answers
 * whether the daemon took the report; a bad argument counts as taken (there is
 * nothing to retry).
 */
export async function reportAgentState(
  agent: string,
  state: string,
  opts: AgentStateOptions,
): Promise<boolean> {
  try {
    if (agent.length === 0) return true;
    if (!AGENT_ACTIVITY_STATES.includes(state as AgentActivityState)) return true;
    // Read stdin at most once, shared by every consumer. A backgrounded hook
    // (`cmd &`) has /dev/null for stdin, which ends at once: no wait.
    const raw =
      opts.payloadStdin || opts.captureSession || opts.clearSession || opts.skipUnnamedSubagent
        ? await readStdinJson()
        : null;
    await applyAgentStateReport(agent, state as AgentActivityState, opts, raw);
    return true;
  } catch {
    // Fire-and-forget: a missing/late daemon must never break an agent hook.
    return false;
  }
}

/** The report itself, given the hook payload already read. Split out for unit tests. */
export async function applyAgentStateReport(
  agent: string,
  typedState: AgentActivityState,
  opts: AgentStateOptions,
  raw: HookPayload | null,
): Promise<void> {
  // About 0.5s after every Stop, claude runs a hidden prompt-suggestion fork
  // that fires SubagentStop with `agent_type: ""`; reporting it as `working`
  // held the box `working` until the idle_prompt notification a minute later.
  if (opts.skipUnnamedSubagent && raw?.agent_type === '') return;
  const sessionId = typeof raw?.session_id === 'string' ? raw.session_id : undefined;
  if (opts.clearSession) {
    if (sessionId) clearAgentSessionPointerIf(agent, sessionId);
    else clearAgentSessionPointer(agent);
  }
  if (opts.captureSession && sessionId) {
    recordAgentSessionId(agent, sessionId);
    // The history binding is appended, never cleared (`--clear-session` only
    // drops the resume pointer above).
    appendHistoryBinding(
      agent,
      sessionId,
      typeof raw?.transcript_path === 'string' ? raw.transcript_path : undefined,
    );
  }
  const extracted = opts.payloadStdin ? extractPayload(typedState, raw) : undefined;
  const payload: AgentStatePayload = { ...(extracted ?? {}) };
  if (opts.clearPending) payload.clearPending = true;
  if (opts.captureSession && sessionId && isSessionIdToken(sessionId)) {
    payload.sessionId = sessionId;
  }
  if (opts.clearSession && sessionId && isSessionIdToken(sessionId)) {
    payload.endSessionId = sessionId;
  }
  const hasField = Object.values(payload).some((v) => v !== undefined);
  await agentState(
    { socketPath: opts.socket, timeoutMs: 1500 },
    agent,
    typedState,
    hasField ? payload : undefined,
  );
}

/** What a state report may carry to the daemon beyond the state itself. */
type AgentStatePayload = {
  plan?: AgentPlanPayload;
  question?: AgentQuestionPayload;
  clearPending?: boolean;
  sessionId?: string;
  endSessionId?: string;
};

/** A session id fit to show in the status snapshot: an opaque, bounded token. */
export function isSessionIdToken(id: string): boolean {
  return /^[0-9A-Za-z][0-9A-Za-z_.-]{3,127}$/.test(id);
}

export interface HookPayload {
  /** Claude's SubagentStart/SubagentStop; empty for the hidden prompt-suggestion fork. */
  agent_type?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  /** Agents pass the active session id on every hook's stdin JSON. */
  session_id?: string;
  transcript_path?: string;
}

/**
 * Pull the relevant slice out of the agent's hook JSON. Intentionally
 * defensive — a future schema change should silently degrade to "state-only,
 * no payload" rather than crash the hook chain.
 */
function extractPayload(
  state: AgentActivityState,
  raw: HookPayload | null,
): { plan?: AgentPlanPayload; question?: AgentQuestionPayload } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const tool = raw.tool_input ?? {};
  const capturedAt = new Date().toISOString();

  if (state === 'end-plan' && typeof tool.plan === 'string') {
    const plan: AgentPlanPayload = { plan: tool.plan, capturedAt };
    return { plan };
  }
  if (state === 'question' && Array.isArray(tool.questions)) {
    const questions = (tool.questions as unknown[])
      .map((q) => normalizeQuestion(q))
      .filter((q): q is NonNullable<ReturnType<typeof normalizeQuestion>> => q !== null);
    if (questions.length === 0) return undefined;
    const question: AgentQuestionPayload = { questions, capturedAt };
    return { question };
  }
  return undefined;
}

function normalizeQuestion(raw: unknown): {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  if (typeof q.question !== 'string') return null;
  const opts = Array.isArray(q.options) ? (q.options as unknown[]) : [];
  const options = opts
    .map((o) => {
      if (!o || typeof o !== 'object') return null;
      const oo = o as Record<string, unknown>;
      if (typeof oo.label !== 'string') return null;
      const entry: { label: string; description?: string } = { label: oo.label };
      if (typeof oo.description === 'string') entry.description = oo.description;
      return entry;
    })
    .filter((o): o is { label: string; description?: string } => o !== null);
  const out: ReturnType<typeof normalizeQuestion> = { question: q.question, options };
  if (typeof q.header === 'string') out!.header = q.header;
  if (typeof q.multiSelect === 'boolean') out!.multiSelect = q.multiSelect;
  return out;
}

/**
 * Read stdin to EOF with a small wall-clock cap (1s). When stdin is a TTY or
 * empty (some hooks fire without a payload), resolve with null instead of
 * blocking forever.
 */
function readStdinJson(): Promise<HookPayload | null> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    const cap = setTimeout(() => {
      process.stdin.removeAllListeners();
      resolve(null);
    }, 1000);
    cap.unref();
    process.stdin.on('data', (b: Buffer) => chunks.push(b));
    process.stdin.on('end', () => {
      clearTimeout(cap);
      if (chunks.length === 0) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as HookPayload);
      } catch {
        resolve(null);
      }
    });
    process.stdin.on('error', () => {
      clearTimeout(cap);
      resolve(null);
    });
  });
}
