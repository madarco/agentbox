import type { EventKind, EventLine } from '../types';
import { normalizeRemote } from './scope';
import type { HubBox, HubManager, Repo } from './scope';

/** The slice of a `GET /api/v1/workspaces` row this mod reads. */
export type HubWorkspace = {
  id: string;
  root?: string;
  projects?: ReadonlyArray<{ repoUrl?: string | null }>;
  hosts?: Record<string, { root?: string; projectRoots?: Record<string, string> } | undefined>;
};

/** The slice of a workspace timeline item this mod reads. */
export type TimelineItem = {
  id: string;
  type?: string;
  at: string;
  boxId?: string;
  boxName?: string;
  branch?: string;
  managerId?: string;
  projectId?: string;
  additions?: number;
  deletions?: number;
  pr?: { repo?: string; number?: number; title?: string; head?: string };
  lane?: { id?: string };
};

export function findWorkspace(workspaces: readonly HubWorkspace[], repo: Repo): string | null {
  if (!repo) return null;
  const remote = normalizeRemote(repo.remote);
  const hit = workspaces.find(
    (w) =>
      w.root === repo.root ||
      Object.values(w.hosts ?? {}).some(
        (h) => h?.root === repo.root || Object.values(h?.projectRoots ?? {}).includes(repo.root),
      ) ||
      (remote !== null && (w.projects ?? []).some((p) => normalizeRemote(p.repoUrl) === remote)),
  );
  return hit?.id ?? null;
}

/** `github.com/o/r` → `o/r`, the shape a timeline PR's `repo` has. */
function ownerName(remote: string | null): string | null {
  const n = normalizeRemote(remote);
  if (!n) return null;
  const parts = n.split('/');
  return parts.length >= 3 ? parts.slice(-2).join('/') : null;
}

/**
 * The timeline items about this session's or this project's boxes. A workspace
 * spans several repos, so its timeline is filtered down to this one.
 */
export function relevant(
  items: readonly TimelineItem[],
  ctx: {
    boxes: readonly HubBox[];
    managers: readonly HubManager[];
    sessionId: string;
    repo: Repo;
  },
  scopedBoxIds: ReadonlySet<string>,
): TimelineItem[] {
  const manager = ctx.managers.find((m) => m.sessionId === ctx.sessionId);
  const projectIds = new Set(
    ctx.boxes
      .filter((b) => scopedBoxIds.has(b.id) && b.projectId)
      .map((b) => b.projectId as string),
  );
  const repo = ownerName(ctx.repo?.remote ?? null)?.toLowerCase() ?? null;
  return items.filter(
    (i) =>
      (manager !== undefined && i.managerId === manager.id) ||
      (i.boxId !== undefined && scopedBoxIds.has(i.boxId)) ||
      (i.projectId !== undefined && projectIds.has(i.projectId)) ||
      (repo !== null && i.pr?.repo?.toLowerCase() === repo),
  );
}

const KINDS: Record<string, { kind: EventKind; verb: string }> = {
  'git.push': { kind: 'push', verb: 'pushed' },
  'pr.opened': { kind: 'pr', verb: 'opened' },
  'pr.ready': { kind: 'pr', verb: 'ready' },
  'pr.merged': { kind: 'merged', verb: 'merged' },
  'pr.closed': { kind: 'closed', verb: 'closed' },
  'box.created': { kind: 'box', verb: 'created' },
  'box.ready': { kind: 'ready', verb: 'ready' },
  'box.failed': { kind: 'failed', verb: 'failed' },
  'box.paused': { kind: 'box', verb: 'paused' },
  'box.destroyed': { kind: 'box', verb: 'destroyed' },
};

const MAX_TEXT = 56;

type BoxNames = { byId: Map<string, string>; byBranch: Map<string, string> };

/**
 * Box names by id and by branch. A PR event GitHub reports names only its
 * branch, so the box is found through the live boxes, or another timeline
 * item on that branch that names one.
 */
export function boxNames(items: readonly TimelineItem[], boxes: readonly HubBox[]): BoxNames {
  const byId = new Map<string, string>();
  const byBranch = new Map<string, string>();
  for (const i of items) {
    if (!i.boxName) continue;
    if (i.boxId) byId.set(i.boxId, i.boxName);
    if (i.branch && !byBranch.has(i.branch)) byBranch.set(i.branch, i.boxName);
  }
  for (const b of boxes) {
    const name = b.displayName || b.name || b.task;
    if (!name) continue;
    byId.set(b.id, name);
    if (b.branch) byBranch.set(b.branch, name);
    // A box with several repos pushes and opens PRs from each repo's branch.
    for (const r of b.repos ?? [])
      if (r.branch && !byBranch.has(r.branch)) byBranch.set(r.branch, name);
  }
  return { byId, byBranch };
}

function boxOf(item: TimelineItem, names: BoxNames): string | undefined {
  if (item.boxName) return item.boxName;
  const laneBox = item.lane?.id?.startsWith('box:') ? item.lane.id.slice(4) : undefined;
  const id = item.boxId ?? laneBox;
  const branch = item.branch ?? item.pr?.head;
  return (id && names.byId.get(id)) || (branch && names.byBranch.get(branch)) || undefined;
}

export function eventLine(item: TimelineItem, names?: BoxNames): EventLine | null {
  const k = item.type ? KINDS[item.type] : undefined;
  if (!k) return null;
  const box = names ? boxOf(item, names) : item.boxName;
  const branch = item.branch ?? item.pr?.head;
  const who = box || branch || item.boxId || 'box';
  let text: string;
  if (item.type === 'git.push') {
    const delta =
      item.additions !== undefined || item.deletions !== undefined
        ? ` +${item.additions ?? 0} -${item.deletions ?? 0}`
        : '';
    text = `${who} pushed${delta}`;
  } else if (item.type?.startsWith('pr.')) {
    const pr = `PR #${item.pr?.number ?? '?'} ${k.verb}`;
    // A PR opened from the host has no box: its branch is all there is to show.
    text = box ? `${box} · ${pr}` : branch ? `${pr} · ${branch}` : pr;
  } else {
    text = `${who} ${k.verb}`;
  }
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT - 1)}…`;
  return { id: item.id, kind: k.kind, text, at: item.at };
}

/** Newest first, as the hub orders the timeline; unknown types left out. */
export function eventLines(
  items: readonly TimelineItem[],
  boxes: readonly HubBox[] = [],
  context: readonly TimelineItem[] = items,
): EventLine[] {
  const names = boxNames(context, boxes);
  return [...items]
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((i) => eventLine(i, names))
    .filter((l): l is EventLine => l !== null);
}

export function age(at: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
