// The history routes' wire shapes and the parameters several of them share.
import { repoKey } from '@agentbox/config';
import type { HistorySessionRow } from './history';
import type { MemoryFileView, MemoryKey } from './history-memory';
import { userNames } from '../../(iam)/lib/people';

/** The wire shape: epoch-ms fields as ISO strings. */
export function sessionJson(s: HistorySessionRow) {
  return {
    id: s.sessionId,
    key: s.key,
    agent: s.agent,
    boxId: s.boxId,
    boxName: s.boxName,
    provider: s.provider,
    hostId: s.hostId,
    projectRepoUrl: s.projectRepoUrl,
    account: s.account,
    // The name is the id until `withSessionUserNames` resolves it.
    ...(s.userId ? { user: { id: s.userId, name: s.userId } } : {}),
    parentSessionId: s.parentSessionId,
    title: s.title,
    firstTs: s.firstTs,
    lastTs: s.lastTs,
    turns: s.turns,
    inputTokens: s.inputTokens,
    outputTokens: s.outputTokens,
    createdAt: new Date(s.createdAt).toISOString(),
    updatedAt: new Date(s.updatedAt).toISOString(),
  };
}

export function memoryFileJson(v: MemoryFileView) {
  return { ...v, updatedAt: new Date(v.updatedAt).toISOString() };
}

/**
 * `repo` in any spelling (`git@github.com:o/r.git`, `https://github.com/o/r`,
 * the key itself, or a `local:<machine>:<path>` key) plus `agent` (default
 * `claude`) and `scope` (default `project`); a string is the refusal.
 */
export function memoryKeyOf(p: {
  repo: string | null;
  agent: string | null;
  scope: string | null;
}): MemoryKey | string {
  const raw = p.repo?.trim() ?? '';
  const key = raw.startsWith('local:') ? raw : repoKey(raw);
  if (!key) return 'repo is required: a git remote URL or a repo key';
  const scope = p.scope ?? 'project';
  if (scope !== 'project' && scope !== 'global') return 'scope must be project or global';
  return { repoKey: key, agent: p.agent || 'claude', scope };
}

/** `rows` with each person's display name in place of the id. */
export async function withSessionUserNames<T extends { user?: { id: string; name: string } }>(
  rows: readonly T[],
): Promise<T[]> {
  const ids = new Set<string>();
  for (const r of rows) if (r.user) ids.add(r.user.id);
  if (ids.size === 0) return [...rows];
  const names = await userNames(ids).catch(() => new Map<string, string>());
  return rows.map((r) =>
    r.user ? { ...r, user: { id: r.user.id, name: names.get(r.user.id) ?? r.user.id } } : r,
  );
}

/** Memory file views with each writer's display name in place of the id. */
export async function withMemoryUserNames<
  T extends { origin: { user?: { id: string; name: string } } },
>(rows: readonly T[]): Promise<T[]> {
  const named = await withSessionUserNames(rows.map((r) => ({ user: r.origin.user })));
  return rows.map((r, i) =>
    r.origin.user ? { ...r, origin: { ...r.origin, user: named[i]!.user } } : r,
  );
}
