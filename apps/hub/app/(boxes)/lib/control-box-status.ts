// What the control box knows about a box this hub lists but does not hear from.
//
// A box created while this machine has a control box reports its status, history
// and skills THERE, whichever hub built it and whichever hub the clients have
// selected (`hub use local`). Without this, such a box lists here with no agent
// state, title or tokens, and its Skills card reads "never pulled".
import type { ControlBoxTarget } from '@agentbox/relay';
import type { AgentStatusWire, Box } from '../../../lib/boxes/types';
import { firstSessionTitle } from './box-view';
import type { BoxSkillsStatus } from '../../(skills)/lib/skill-boxes';

/** Never waited on by a listing, so this only bounds a hung connection. */
const LIST_FETCH_MS = 10_000;
/** Sits on a click. */
const SKILLS_FETCH_MS = 5000;
/** Refresh period while clients are listing boxes, and once they went quiet. */
export const ACTIVE_REFRESH_MS = 10_000;
export const IDLE_REFRESH_MS = 60_000;
const ACTIVE_FOR_MS = 5 * 60_000;
/** Past this without an answer, "working" may be long over: show nothing instead. */
export const STALE_AFTER_MS = 3 * 60_000;

type AgentStatusRows = Map<string, Record<string, AgentStatusWire>>;

export interface ControlBoxStatusDeps {
  /** The configured control box, or null (none, or this process is one). */
  target: () => Promise<ControlBoxTarget | null>;
  /** The hub's change notifier (SSE refetch signal). */
  notify: () => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface ControlBoxStatus {
  /** The box with the agent status the control box last gave for it. Never waits. */
  apply(box: Box): Box;
  /** The served skill set as the control box records it, or null when it cannot say. */
  skills(boxId: string): Promise<BoxSkillsStatus | null>;
  /** Fetch now (tests); a listing schedules this by itself. */
  refresh(): Promise<void>;
  stop(): void;
}

function rowsOf(body: unknown): AgentStatusRows | null {
  const boxes = Array.isArray(body) ? body : (body as { boxes?: unknown } | null)?.boxes;
  if (!Array.isArray(boxes)) return null;
  const rows: AgentStatusRows = new Map();
  for (const b of boxes as Array<{ id?: unknown; agentStatus?: unknown } | null>) {
    if (typeof b?.id !== 'string' || !b.agentStatus || typeof b.agentStatus !== 'object') continue;
    const entries = Object.entries(b.agentStatus as Record<string, unknown>).filter(
      (e): e is [string, AgentStatusWire] =>
        typeof (e[1] as { state?: unknown } | null)?.state === 'string',
    );
    if (entries.length > 0) rows.set(b.id, Object.fromEntries(entries));
  }
  return rows;
}

/** What a change is judged on; a newer report of the same state is not one. */
function fingerprint(rows: AgentStatusRows): string {
  return JSON.stringify([...rows], (k, v: unknown) => (k === 'updatedAt' ? undefined : v));
}

/** `box` with `entries` as its agents' status, and the fields derived from it. */
export function withAgentStatus(box: Box, entries: Record<string, AgentStatusWire>): Box {
  const agentStatus = { ...box.agentStatus, ...entries };
  const title = firstSessionTitle({ agentStatus });
  const errored =
    box.status === 'running' && Object.values(agentStatus).some((a) => a.state === 'error');
  return {
    ...box,
    agentStatus,
    claudeSessionTitle: agentStatus.claude?.sessionTitle,
    codexSessionTitle: agentStatus.codex?.sessionTitle,
    opencodeSessionTitle: agentStatus.opencode?.sessionTitle,
    claudeActivity: agentStatus.claude?.state,
    codexActivity: agentStatus.codex?.state,
    opencodeActivity: agentStatus.opencode?.state,
    ...(title && !box.displayName ? { task: title } : {}),
    ...(errored ? { status: 'error' as const, error: title ?? 'Agent reported an error' } : {}),
  };
}

export function createControlBoxStatus(deps: ControlBoxStatusDeps): ControlBoxStatus {
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  let rows: AgentStatusRows = new Map();
  let answeredAt = -Infinity;
  let listedAt = -Infinity;
  let inFlight: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;

  const get = async (path: string, ms: number): Promise<unknown> => {
    const target = await deps.target().catch(() => null);
    if (!target) return undefined;
    try {
      const res = await fetchImpl(`${target.url}/api/v1${path}`, {
        headers: { Authorization: `Bearer ${target.apiKey}` },
        signal: AbortSignal.timeout(ms),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };

  const fetchRows = async (): Promise<void> => {
    const body = await get('/boxes', LIST_FETCH_MS);
    // No control box: nothing to follow until a later listing asks again.
    if (body === undefined) return;
    const next = rowsOf(body);
    const before = fingerprint(rows);
    if (next) {
      rows = next;
      answeredAt = now();
    } else if (now() - answeredAt > STALE_AFTER_MS) {
      rows = new Map();
    }
    if (fingerprint(rows) !== before) deps.notify();
    schedule();
  };

  const refresh = (): Promise<void> => {
    inFlight ??= fetchRows().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  // The browser refetches only when it is notified, so a listing alone cannot
  // drive this: once a box here needs it, it keeps itself going.
  function schedule(): void {
    if (timer) clearTimeout(timer);
    const wait = now() - listedAt < ACTIVE_FOR_MS ? ACTIVE_REFRESH_MS : IDLE_REFRESH_MS;
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, wait);
    timer.unref?.();
  }

  return {
    apply(box) {
      if (box.topology !== 'control-plane') return box;
      const idle = now() - listedAt >= ACTIVE_FOR_MS;
      listedAt = now();
      if (idle || (!timer && !inFlight)) void refresh();
      const entries = rows.get(box.id);
      return entries ? withAgentStatus(box, entries) : box;
    },
    async skills(boxId) {
      const body = (await get(`/boxes/${encodeURIComponent(boxId)}/skills`, SKILLS_FETCH_MS)) as
        | BoxSkillsStatus
        | null
        | undefined;
      return body && Array.isArray(body.skills) ? { ...body, boxId } : null;
    },
    refresh,
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
