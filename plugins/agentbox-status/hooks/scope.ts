import type { BoxStatus, BoxSummary, Scope, Snapshot } from '../types';

/** The slice of the hub's `GET /api/v1/boxes` row this mod reads. */
export type HubBox = {
  id: string;
  name?: string | null;
  displayName?: string | null;
  task?: string | null;
  branch?: string | null;
  /** Present only on a box with several repos: each repo's branch. */
  repos?: { path?: string; branch?: string | null }[];
  state?: string | null;
  status?: string | null;
  agent?: string | null;
  lastAgent?: string | null;
  agentStatus?: Record<string, { state?: string } | undefined>;
  managerId?: string;
  projectId?: string;
  projectRoot?: string;
  originUrl?: string;
};

export type HubManager = {
  id: string;
  sessionId?: string;
  boxIds?: readonly string[];
};
export type HubApproval = { id: string; boxId: string; message?: string };
export type Repo = { root: string; remote: string | null } | null;

/** ctl's agent states (`AgentActivityState` in @agentbox/core), as the band counts them. */
const AGENT_STATES: Record<string, BoxStatus> = {
  working: 'working',
  compacting: 'working',
  waiting: 'waiting',
  question: 'waiting',
  'end-plan': 'waiting',
  idle: 'idle',
  error: 'error',
};

/** `git@github.com:o/r.git`, `https://github.com/o/r` and `ssh://…` compare equal. */
export function normalizeRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  let s = url.trim().toLowerCase();
  s = s.replace(/^[a-z+]+:\/\//, '').replace(/^[^@/]+@/, '');
  s = s.replace(/^([^/:]+):(?!\d)/, '$1/');
  s = s.replace(/\.git$/, '').replace(/\/+$/, '');
  return s || null;
}

export function boxStatus(box: HubBox, approvalBoxIds: ReadonlySet<string>): BoxStatus {
  if (approvalBoxIds.has(box.id)) return 'approval';
  const state = (box.state ?? box.status ?? '').toLowerCase();
  if (state === 'paused') return 'paused';
  if (state === 'stopped' || state === 'exited' || state === 'destroyed') return 'stopped';
  if (state === 'creating' || state === 'starting') return 'creating';
  if (state === 'error') return 'error';
  // The box's own agent speaks for it, else the only one that reported, as the
  // tray reads it. No report is not idle: the box runs and its agent is unknown.
  const status = box.agentStatus ?? {};
  const own = box.agent ?? box.lastAgent;
  const reported = Object.keys(status).filter((k) => status[k]?.state);
  const agent = own && status[own]?.state ? own : reported.length === 1 ? reported[0] : undefined;
  const agentState = agent ? status[agent]?.state : undefined;
  return (agentState && AGENT_STATES[agentState]) || 'running';
}

function summary(box: HubBox, approvals: ReadonlySet<string>): BoxSummary {
  return {
    id: box.id,
    name: box.displayName || box.name || box.task || box.id,
    status: boxStatus(box, approvals),
  };
}

export function inProject(box: HubBox, repo: Repo): boolean {
  if (!repo) return false;
  if (box.projectRoot === repo.root) return true;
  // A box a remote hub created has the hub's own clone as its root, so the
  // origin is what ties it to this checkout.
  const remote = normalizeRemote(repo.remote);
  return remote !== null && normalizeRemote(box.originUrl) === remote;
}

export function snapshot(
  input: {
    boxes: readonly HubBox[];
    managers: readonly HubManager[];
    approvals: readonly HubApproval[];
  },
  sessionId: string,
  repo: Repo,
): Snapshot {
  const approvalIds = new Set(input.approvals.map((a) => a.boxId));
  const manager = input.managers.find((m) => m.sessionId === sessionId);
  const managed = new Set(manager?.boxIds ?? []);
  const isSession = (b: HubBox) =>
    manager !== undefined && (b.managerId === manager.id || managed.has(b.id));

  const session = input.boxes.filter(isSession);
  const project = input.boxes.filter((b) => !isSession(b) && inProject(b, repo));
  const scoped = new Set([...session, ...project].map((b) => b.id));
  const other = input.boxes.filter((b) => !scoped.has(b.id));

  return {
    session: session.map((b) => summary(b, approvalIds)),
    project: project.map((b) => summary(b, approvalIds)),
    other: other.map((b) => summary(b, approvalIds)),
  };
}

const ORDER: readonly BoxStatus[] = [
  'approval',
  'working',
  'waiting',
  'error',
  'running',
  'idle',
  'creating',
  'paused',
  'stopped',
];

/** `[['working', 2], ['approval', 1]]` in ORDER, zero counts left out. */
export function counts(boxes: readonly BoxSummary[]): Array<[BoxStatus, number]> {
  const by = new Map<BoxStatus, number>();
  for (const b of boxes) by.set(b.status, (by.get(b.status) ?? 0) + 1);
  return ORDER.filter((s) => by.has(s)).map((s) => [s, by.get(s)!]);
}

export function expandHome(path: string, home: string | undefined): string {
  return home && (path === '~' || path.startsWith('~/')) ? home + path.slice(1) : path;
}

const CYCLE: readonly Exclude<Scope, 'auto'>[] = ['session', 'project', 'all'];

export function effectiveScope(scope: Scope, snap: Snapshot): Exclude<Scope, 'auto'> {
  if (scope !== 'auto') return scope;
  return snap.session.length > 0 ? 'session' : 'project';
}

export function nextScope(current: Exclude<Scope, 'auto'>): Exclude<Scope, 'auto'> {
  return CYCLE[(CYCLE.indexOf(current) + 1) % CYCLE.length]!;
}

/** The session's boxes are the project's too, so each wider scope adds to the last. */
export function boxesIn(scope: Exclude<Scope, 'auto'>, snap: Snapshot): readonly BoxSummary[] {
  if (scope === 'session') return snap.session;
  if (scope === 'project') return [...snap.session, ...snap.project];
  return [...snap.session, ...snap.project, ...snap.other];
}
