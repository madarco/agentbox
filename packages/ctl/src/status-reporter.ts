import type { RelayClient } from './relay-client.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sessionByTitleResolver } from './session-by-title.js';
import { cleanPaneTitle, type PaneTitleRules } from './pane-title.js';
import {
  clearAgentSessionPointer,
  markAgentActive,
  readAgentSessionId,
} from './session-pointer.js';
import type { Supervisor } from './supervisor.js';
import type { ResourceSampler, SampleContext } from './resource-sampler.js';
import { capturePane, probeAgentSession } from './tmux.js';
import { discoverListeningPorts } from './ports.js';
import {
  BOX_STATUS_EVENT,
  BOX_STATUS_SCHEMA,
  type AgentActivityState,
  type AgentPlanPayload,
  type AgentQuestionPayload,
  type AgentStatusEntry,
  type AgentStatusMap,
  type BoxStatus,
  type BoxStatusPort,
} from './types.js';
import { isRemoteControlUrl, legacyAgentStatusFields, type AgentId } from '@agentbox/core';

/** One agent whose tmux session the reporter probes each snapshot. */
export interface WatchedAgentSession {
  agent: AgentId;
  /** tmux session name to probe (`tmux has-session -t <name>`). */
  sessionName: string;
  /** Cleanup rules for the probed pane title, from the host's registry row. */
  paneTitle?: PaneTitleRules;
  /**
   * The line the agent prints its Remote Control link on, link in group 1
   * (`AgentSyncSpec.remoteControlLine`, from the host's registry row).
   */
  remoteControlLine?: RegExp;
}

/**
 * Picks the session on screen when the agent's own report can go stale: given
 * the cleaned pane title and the reported id, answers the id to publish.
 */
export type SessionResolver = (
  paneTitle: string | null,
  reported: string | undefined,
) => string | undefined;

/**
 * Per-agent resolvers, ctl-internal like the scrapers. Only opencode needs one:
 * its TUI switches sessions without any plugin event, while claude, codex and pi
 * report the switch. Its titles are the `session` table of its sqlite db.
 */
const SESSION_RESOLVERS: Readonly<Record<string, SessionResolver>> = {
  opencode: sessionByTitleResolver({
    agent: 'opencode',
    db: join(homedir(), '.local', 'share', 'opencode', 'opencode.db'),
    table: 'session',
    idColumn: 'id',
    titleColumn: 'title',
    updatedColumn: 'time_updated',
    parentColumn: 'parent_id',
  }),
};

/**
 * The list compiled into this binary. Used until (and unless) the host answers
 * `agents.list` with its own — same posture as `WATCHED_CREDENTIALS`: ctl is
 * BAKED into the box image, so its built-in list is frozen at bake time and an
 * agent added later would otherwise never be probed at all.
 */
export const BAKED_AGENT_SESSIONS: readonly WatchedAgentSession[] = [
  { agent: 'claude', sessionName: 'claude' },
  { agent: 'codex', sessionName: 'codex' },
  { agent: 'opencode', sessionName: 'opencode' },
  { agent: 'pi', sessionName: 'pi' },
  { agent: 'antigravity', sessionName: 'antigravity' },
];

/**
 * How often a running session with no Remote Control link yet is captured
 * again: from the first value, doubling after each miss up to the second, and
 * back to the first for a new tmux session. Remote Control is off by default,
 * so most sessions never print one; `/remote-control` can turn it on later.
 */
const REMOTE_CONTROL_RESCAN_MS = 15_000;
const REMOTE_CONTROL_RESCAN_MAX_MS = 5 * 60_000;
/** How often a session's known link is checked for a newer one (agy reconnected). */
const REMOTE_CONTROL_RECHECK_MS = 60_000;

/** What was read from one tmux session's pane: the link, or that there was none at `checkedAt`. */
interface RemoteControlScan {
  tmuxId: string | undefined;
  url: string | null;
  checkedAt: number;
  /** The wait before the next capture while `url` is null. */
  backoffMs: number;
}

interface AgentRuntimeState {
  state: AgentActivityState;
  updatedAt: string | null;
  plan?: AgentPlanPayload;
  question?: AgentQuestionPayload;
  /** The agent's current session id, as its hooks/plugin last reported it. */
  sessionId?: string;
  /** Whether the first-activity pointer write has already fired. */
  marked: boolean;
}

export interface StatusReporterOptions {
  supervisor: Supervisor;
  /** The same RelayClient the supervisor already pushes service-state on. */
  relay: RelayClient;
  boxId: string;
  /** Override the probed agent list (tests); defaults to {@link BAKED_AGENT_SESSIONS}. */
  sessions?: readonly WatchedAgentSession[];
  /** Coalesce bursty supervisor 'change' events. Default 300ms. */
  debounceMs?: number;
  /** Liveness heartbeat so the host file stays fresh while idle. Default 15000ms. */
  periodicMs?: number;
  /** Override the per-agent session resolvers (tests). */
  sessionResolvers?: Readonly<Record<string, SessionResolver>>;
  /** Override the pane capture the Remote Control link is read from (tests). */
  capturePane?: (target: string) => Promise<string | null>;
  /** The resource sampler whose sample rides each snapshot; absent = no `resources`. */
  sampler?: ResourceSampler;
}

/**
 * Aggregates the box's runtime status (services, tasks, listening ports, agent
 * activity) and pushes it to the host relay, which persists it to disk so the
 * host CLI can read it even when the box is paused/stopped. The daemon is the
 * single aggregator and the relay the single writer — no second channel, no
 * races.
 *
 * Agents are held in a MAP rather than named fields. The three built-ins used to
 * have a field, a setter and a snapshot branch each, which is why a fourth agent
 * could not report activity at all — it had nowhere to put the value.
 */
export class StatusReporter {
  private readonly supervisor: Supervisor;
  private readonly relay: RelayClient;
  private readonly boxId: string;
  private readonly debounceMs: number;
  private readonly periodicMs: number;
  private sessions: readonly WatchedAgentSession[];
  private readonly sessionResolvers: Readonly<Record<string, SessionResolver>>;
  private readonly sampler: ResourceSampler | undefined;
  private readonly agents = new Map<AgentId, AgentRuntimeState>();
  /** Last-seen tmux liveness per agent, for the running->stopped edge. */
  private readonly lastRunning = new Map<AgentId, boolean>();
  /** Each agent's last probed pane title, reused while a probe fails. */
  private readonly lastTitle = new Map<AgentId, string | null>();
  /** Each agent's tmux session id (`$N`), so a renamed session is still found. */
  private readonly lastTmuxId = new Map<AgentId, string>();
  /** Agents whose session was seen to end and has not come back. */
  private readonly ended = new Set<AgentId>();
  /** Per agent, the Remote Control link read from its current tmux session. */
  private readonly remoteControl = new Map<AgentId, RemoteControlScan>();
  private readonly capturePane: (target: string) => Promise<string | null>;
  /** The push in flight, and whether another was asked for meanwhile. */
  private pushing: Promise<void> | null = null;
  private pushAgain = false;
  private debounceTimer: NodeJS.Timeout | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private readonly onChange = (): void => this.schedulePush();

  constructor(opts: StatusReporterOptions) {
    this.supervisor = opts.supervisor;
    this.relay = opts.relay;
    this.boxId = opts.boxId;
    this.sessions = opts.sessions ?? BAKED_AGENT_SESSIONS;
    this.debounceMs = opts.debounceMs ?? 300;
    this.periodicMs = opts.periodicMs ?? 15_000;
    this.sessionResolvers = opts.sessionResolvers ?? SESSION_RESOLVERS;
    this.sampler = opts.sampler;
    this.capturePane = opts.capturePane ?? ((target) => capturePane(target));
  }

  start(): void {
    this.sampler?.prime();
    this.supervisor.on('change', this.onChange);
    this.periodicTimer = setInterval(() => void this.push(), this.periodicMs);
    this.periodicTimer.unref();
    void this.push();
  }

  stop(): void {
    this.supervisor.off('change', this.onChange);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  /**
   * Swap the probed agent list while running — the daemon starts on the BAKED
   * list so activity reporting is never off, then calls this once the host
   * answers `agents.list`. Exactly {@link CredentialsWatcher.setFiles}'s
   * contract, and for the same reason: awaiting the host here would put a
   * network round-trip on the daemon's critical path.
   *
   * Safe mid-flight — the state and liveness maps are keyed by agent id, so a
   * carried-over agent keeps its history and a dropped one just leaves an unread
   * key behind.
   */
  setSessions(sessions: readonly WatchedAgentSession[]): void {
    if (sessions.length === 0) return;
    this.sessions = sessions;
    this.schedulePush();
  }

  /** The agents currently probed; exposed for the daemon's logs and tests. */
  watchedSessions(): readonly WatchedAgentSession[] {
    return this.sessions;
  }

  /**
   * Record an agent's activity. Fed by the agent's own hooks/plugin through
   * `agentbox-ctl <agent>-state`, and by the in-box tmux scrapers.
   *
   * Sticky end-plan/question handling. Two pressures:
   *   1. The pre-tool ExitPlanMode|AskUserQuestion hook races with the catchall
   *      pre-tool hook ('working'). The catchall must not win.
   *   2. AskUserQuestion ALSO triggers a permission-prompt notification
   *      ('waiting'), so the question payload must survive the question ->
   *      waiting hop. Same for end-plan and the post-approval idle/Stop.
   *
   * Semantics:
   *   - 'working' while currently end-plan/question: swallow unless
   *     clearPending is set (post-tool cleanup).
   *   - Any other state: accept, but DON'T auto-clear the plan/question payload
   *     — only clearPending=true clears them, or a fresh pre-tool hook
   *     overwrites with new content.
   */
  setAgentState(
    agent: AgentId,
    state: AgentActivityState,
    payload?: {
      plan?: AgentPlanPayload;
      question?: AgentQuestionPayload;
      clearPending?: boolean;
      /** The session the report came from; becomes the current one. */
      sessionId?: string;
      /** A session that ended; forgotten only while it is still the current one. */
      endSessionId?: string;
    },
  ): void {
    const cur = this.agentState(agent);
    // Session bookkeeping first: a swallowed state (below) still names the
    // session it came from.
    let sessionChanged = false;
    if (payload?.endSessionId && cur.sessionId === payload.endSessionId) {
      cur.sessionId = undefined;
      sessionChanged = true;
    }
    if (payload?.sessionId && payload.sessionId !== cur.sessionId) {
      cur.sessionId = payload.sessionId;
      sessionChanged = true;
    }
    const sticky = cur.state === 'end-plan' || cur.state === 'question';
    if (state === 'working' && sticky && !payload?.clearPending) {
      if (sessionChanged) this.schedulePush();
      return;
    }

    cur.state = state;
    cur.updatedAt = new Date().toISOString();

    if (payload?.clearPending) {
      cur.plan = undefined;
      cur.question = undefined;
    }
    if (state === 'end-plan' && payload?.plan) cur.plan = payload.plan;
    if (state === 'question' && payload?.question) cur.question = payload.question;

    if (!cur.marked) {
      cur.marked = true;
      // No-op unless this agent has a presence-only pointer.
      markAgentActive(agent);
    }
    this.schedulePush();
  }

  /**
   * Screen-scraper safety net: promote a *stuck* `working` to `waiting` when the
   * agent's tmux pane shows a prompt the hooks missed (MCP tool dialogs have no
   * hook; a permission-prompt notification can fire late or drop).
   * Deliberately promote-ONLY — it acts solely when the current state is
   * `working`, so it never clobbers the richer hook-driven `end-plan`/`question`
   * (sticky) or `idle`/`compacting`/`error`. The next real hook overwrites
   * `waiting`->`working` when the agent resumes, so no demote path is needed.
   * Returns true if it promoted.
   */
  markScreenWaiting(agent: AgentId): boolean {
    const cur = this.agents.get(agent);
    if (!cur || cur.state !== 'working') return false;
    cur.state = 'waiting';
    cur.updatedAt = new Date().toISOString();
    this.schedulePush();
    return true;
  }

  /**
   * Each agent's last reported state, for the in-box `status` op. In-memory
   * only: no tmux probe, so it is cheap enough for a launch check to poll.
   */
  agentStates(): Record<AgentId, { state: AgentActivityState; updatedAt: string | null }> {
    const out: Record<AgentId, { state: AgentActivityState; updatedAt: string | null }> = {};
    for (const [agent, cur] of this.agents) {
      out[agent] = { state: cur.state, updatedAt: cur.updatedAt };
    }
    return out;
  }

  /** Forced immediate push (used on shutdown). */
  flush(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    void this.push();
  }

  private agentState(agent: AgentId): AgentRuntimeState {
    let cur = this.agents.get(agent);
    if (!cur) {
      cur = { state: 'unknown', updatedAt: null, marked: false };
      this.agents.set(agent, cur);
    }
    return cur;
  }

  private schedulePush(): void {
    if (this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.push();
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  /**
   * One push at a time: two overlapping probe passes could otherwise apply a
   * running->gone edge out of order and wipe a live agent's state. A push
   * asked for while one runs is coalesced into one more afterwards.
   */
  private push(): Promise<void> {
    if (this.pushing) {
      this.pushAgain = true;
      return this.pushing;
    }
    this.pushing = (async () => {
      try {
        do {
          this.pushAgain = false;
          await this.pushOnce();
        } while (this.pushAgain);
      } finally {
        this.pushing = null;
      }
    })();
    return this.pushing;
  }

  private async pushOnce(): Promise<void> {
    if (!this.relay.enabled) return;
    try {
      const snapshot = await this.snapshot();
      void this.relay.post(BOX_STATUS_EVENT, snapshot);
    } catch {
      // Best-effort, exactly like the relay client itself — a status push
      // failure must never disturb the supervisor.
    }
  }

  private async snapshot(): Promise<BoxStatus> {
    const probePorts = this.supervisor.serviceProbePorts(); // serviceName -> port
    const probed = this.supervisor.probedServices(); // serviceName (port OR log_match)
    const exposes = this.supervisor.serviceExposes(); // serviceName -> expose
    const services = this.supervisor.list().map((s) => ({
      name: s.name,
      state: s.state,
      port: probePorts.get(s.name) ?? null,
      ...(probed.has(s.name) ? { probed: true } : {}),
      ...(exposes.has(s.name) ? { expose: exposes.get(s.name) } : {}),
    }));
    const tasks = this.supervisor.listTasks().map((t) => ({ name: t.name, state: t.state }));

    const ports = await collectPorts(this.supervisor);
    const agents = await this.agentStatusMap();
    const resources = this.sampleResources(agents);

    return {
      schema: BOX_STATUS_SCHEMA,
      boxId: this.boxId,
      timestamp: new Date().toISOString(),
      webProxy: this.supervisor.webProxyState(),
      services,
      tasks,
      ports,
      agents,
      // The legacy mirror, DERIVED — see BoxStatus.claude for why it is still
      // written. Never assemble these by hand.
      ...legacyAgentStatusFields(agents),
      ...(resources ? { resources } : {}),
    };
  }

  /** Best-effort: a sampler failure costs the snapshot its `resources`, never the push. */
  private sampleResources(agents: AgentStatusMap): BoxStatus['resources'] {
    if (!this.sampler) return undefined;
    try {
      const ctx = {
        ...resourceContext(this.supervisor.bootState(), agents),
        ...(this.supervisor.serviceTrouble() ? { serviceTrouble: true } : {}),
      };
      return this.sampler.sample(ctx) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Probe every watched agent's tmux session and fold it together with the
   * reported activity.
   *
   * An agent is included only when there is something to report — its session is
   * up, or it has reported a state — so a claude-only box's snapshot carries one
   * entry, exactly as the named fields used to be omitted.
   */
  private async agentStatusMap(): Promise<AgentStatusMap> {
    const out: AgentStatusMap = {};
    for (const { agent, sessionName, paneTitle, remoteControlLine } of this.sessions) {
      const probeStart = Date.now();
      const probe = await probeAgentSession(sessionName, this.lastTmuxId.get(agent));

      // Clear the per-box session pointer/marker when an agent's tmux session
      // ends (running -> not running). This keeps a box restart from resuming an
      // agent the user already exited — restore should only bring back what was
      // actually running when the box went down. A fresh daemon starts from
      // `false`, so a just-restored agent (rising edge) is never cleared.
      //
      // The reported state goes too. An agent that dies without a last hook (an
      // OOM kill of its tmux server, a crash) would otherwise keep its final
      // `working` forever; reset to `unknown`, an entry with no running session
      // drops out of the snapshot, exactly like an agent that never started.
      // A probe that failed says nothing either way: keep the last answer, and
      // never take the edge on it (a timeout under memory pressure must not
      // erase a pending question).
      const running = probe.probeFailed ? (this.lastRunning.get(agent) ?? false) : probe.running;
      //
      // After the edge, while the session stays gone, a state that arrived is a
      // late hook from the dying agent (its Stop hook racing the kill): it goes
      // at the next probe too, or it would stick with no session to clear it.
      // Only a state set BEFORE this probe started is reset: a hook that landed
      // while the probe ran may come from an agent that is already back.
      if (!probe.probeFailed) {
        if (this.lastRunning.get(agent) && !running) {
          clearAgentSessionPointer(agent);
          this.ended.add(agent);
        }
        if (running) this.ended.delete(agent);
        const cur = this.agents.get(agent);
        const setAt = cur?.updatedAt ? Date.parse(cur.updatedAt) : -Infinity;
        if (this.ended.has(agent) && cur && cur.state !== 'unknown' && setAt < probeStart) {
          this.agents.set(agent, {
            state: 'unknown',
            updatedAt: new Date().toISOString(),
            marked: false,
          });
        }
        this.lastRunning.set(agent, running);
        this.lastTitle.set(agent, probe.title);
        if (probe.tmuxSessionId) this.lastTmuxId.set(agent, probe.tmuxSessionId);
        else if (!running) this.lastTmuxId.delete(agent);
      }

      if (!running) this.remoteControl.delete(agent);
      const cur = this.agents.get(agent);
      if (!running && (!cur || cur.state === 'unknown')) continue;

      // A failed probe has no title either: keep the last one, so the title and
      // the session id resolved from it do not flicker.
      const rawTitle = probe.probeFailed ? (this.lastTitle.get(agent) ?? null) : probe.title;
      const title = rawTitle ? cleanPaneTitle(rawTitle, paneTitle) : null;
      const sessionId = this.currentSessionId(agent, cur?.sessionId, title, running);
      const rcUrl = running
        ? await this.remoteControlUrl(agent, sessionName, remoteControlLine, probe.probeFailed)
        : null;
      const entry: AgentStatusEntry = {
        state: cur?.state ?? 'unknown',
        updatedAt: cur?.updatedAt ?? null,
        sessionRunning: running,
        ...(title ? { sessionTitle: title } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(rcUrl ? { remoteControlUrl: rcUrl } : {}),
        ...(cur?.plan ? { plan: cur.plan } : {}),
        ...(cur?.question ? { question: cur.question } : {}),
      };
      out[agent] = entry;
    }
    return out;
  }

  /**
   * The Remote Control link the agent printed in its running session, or null.
   * Read from the pane, since the agent reports it nowhere else, and only off
   * the line the agent prints it on (`line`, the link in group 1), so a link in
   * a file or page the agent showed does not pass for it; the newest such line
   * wins. Kept per tmux session (`$N`) once found, because it scrolls away as
   * the conversation grows, and checked again every
   * {@link REMOTE_CONTROL_RECHECK_MS} for a newer one. A session with no link
   * yet backs off from {@link REMOTE_CONTROL_RESCAN_MS}. A failed probe keeps
   * the last answer.
   */
  private async remoteControlUrl(
    agent: AgentId,
    sessionName: string,
    line: RegExp | undefined,
    probeFailed: boolean | undefined,
  ): Promise<string | null> {
    if (!line) return null;
    const last = this.remoteControl.get(agent);
    const tmuxId = this.lastTmuxId.get(agent);
    if (probeFailed) return last?.url ?? null;
    const same = last !== undefined && last.tmuxId === tmuxId;
    if (
      same &&
      Date.now() - last.checkedAt < (last.url ? REMOTE_CONTROL_RECHECK_MS : last.backoffMs)
    ) {
      return last.url;
    }
    let screen: string | null = null;
    try {
      screen = await this.capturePane(tmuxId ?? sessionName);
    } catch {
      // Best-effort: no link this time, the next scan tries again.
    }
    const global = line.flags.includes('g') ? line : new RegExp(line.source, `${line.flags}g`);
    const found = screen ? ([...screen.matchAll(global)].at(-1)?.[1] ?? null) : null;
    // A link that scrolled out of the capture is still the session's.
    const url = found && isRemoteControlUrl(found) ? found : same ? last.url : null;
    const backoffMs =
      url || !same
        ? REMOTE_CONTROL_RESCAN_MS
        : Math.min(last.backoffMs * 2, REMOTE_CONTROL_RESCAN_MAX_MS);
    this.remoteControl.set(agent, { tmuxId, url, checkedAt: Date.now(), backoffMs });
    return url;
  }

  /**
   * The session id to publish: the agent's own report, else (after a daemon
   * restart, before the next hook) its resume pointer, then refined by the
   * agent's resolver when it has one. Best-effort: a resolver failure keeps the
   * reported id.
   */
  private currentSessionId(
    agent: AgentId,
    reported: string | undefined,
    title: string | null,
    running: boolean,
  ): string | undefined {
    const base = reported ?? readAgentSessionId(agent) ?? undefined;
    const resolve = this.sessionResolvers[agent];
    if (!resolve || !running) return base;
    try {
      return resolve(title, base) ?? base;
    } catch {
      return base;
    }
  }
}

/**
 * What the box is doing beside a resource sample: the supervisor's own answer
 * (`Supervisor.bootState`, which knows the dependency graph) and whether an
 * agent is working. `agent` is `none` when no agent session is running.
 */
export function resourceContext(
  tasks: SampleContext['tasks'],
  agents: AgentStatusMap,
): SampleContext {
  const entries = Object.values(agents);
  const working = entries.some((a) => a?.state === 'working' || a?.state === 'compacting');
  const running = entries.some((a) => a?.sessionRunning);
  return { tasks, agent: working ? 'working' : running ? 'idle' : 'none' };
}

/**
 * Live-discover listening ports and attribute each to the service whose
 * `ready_when.port` probe matches it (else null — an ad-hoc port). Shared by
 * the periodic snapshot pushed to the relay and the on-demand `status` wire op.
 */
export async function collectPorts(supervisor: Supervisor): Promise<BoxStatusPort[]> {
  const probePorts = supervisor.serviceProbePorts(); // serviceName -> port
  const portToService = new Map<number, string>();
  for (const [name, port] of probePorts) {
    if (!portToService.has(port)) portToService.set(port, name);
  }
  return (await discoverListeningPorts()).map((port) => ({
    port,
    service: portToService.get(port) ?? null,
  }));
}
