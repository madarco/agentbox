// The history routes' wire shapes and the parameters several of them share.
import { repoKey } from '@agentbox/config';
import { stripUserinfo } from '@/lib/box-redaction';
import { isRoleHigherOrEqual, type MemberRole } from '@/lib/permissions';
import type { HistorySessionRow } from './history';
import type { MemoryFileView, MemoryKey } from './history-memory';

/** The wire shape: epoch-ms fields as ISO strings. */
export function sessionJson(s: HistorySessionRow, role: MemberRole) {
  return {
    id: s.sessionId,
    key: s.key,
    agent: s.agent,
    boxId: s.boxId,
    boxName: s.boxName,
    provider: s.provider,
    hostId: s.hostId,
    // Rows stored before ingest stripped it can hold a credential.
    projectRepoUrl:
      s.projectRepoUrl && !isRoleHigherOrEqual(role, 'admin')
        ? stripUserinfo(s.projectRepoUrl)
        : s.projectRepoUrl,
    account: s.account,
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
