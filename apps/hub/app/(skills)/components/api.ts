// Client-side types and helpers for the skills UI. The library's shapes come
// from the contract (@agentbox/hub-api), type-only, so the client bundle never
// pulls the backend modules (and @agentbox/sandbox-core) in.
import type {
  AddSkillsResult,
  CompareRow,
  CompareStatus,
  Finding,
  PullResult,
  RefreshOutcome,
  SendResult,
  SkillCandidate,
  SkillCompare,
  SkillDiff,
  SkillDiffFile,
  SkillMachine,
  SkillMdRead,
  SkillOrigin,
  SkillPolicy,
  SkillsListing,
  SkillSummary,
} from '@agentbox/hub-api';

export type {
  CompareRow,
  CompareStatus,
  Finding,
  PullResult,
  RefreshOutcome,
  SendResult,
  SkillCandidate,
  SkillCompare,
  SkillDiff,
  SkillDiffFile,
  SkillMachine,
  SkillMdRead,
  SkillOrigin,
  SkillPolicy,
  SkillsListing,
};
export type { BindingMode, ScopeBindings } from '@agentbox/hub-api';

/** One row of `GET /api/v1/skills`. */
export type SkillRow = SkillSummary;

export type AddResult = AddSkillsResult;

/** `GET /api/v1/boxes/{id}/skills`. */
export interface BoxSkills {
  boxId: string;
  recordedAt?: string;
  skills: { name: string; version: string; current?: string; pending?: string; behind: boolean }[];
}

export interface SyncOutcome {
  boxId: string;
  status: 'synced' | 'failed' | 'not-running';
  detail?: string;
}

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const short = (sha: string): string => sha.slice(0, 12);

export function originLabel(o: SkillOrigin | undefined): string {
  if (!o || o.kind === 'upload') return 'upload';
  if (o.kind === 'folder') return `linked folder${o.host ? ` on ${o.host}` : ''}`;
  if (o.kind === 'git')
    return `git ${o.url}${o.path ? `#${o.path}` : ''}${o.ref ? `@${o.ref}` : ''}`;
  return `marketplace ${o.marketplace} · ${o.plugin}`;
}

/** Git and marketplace skills have an upstream a refresh can fetch. */
export const refreshable = (o: SkillOrigin | undefined): boolean =>
  o?.kind === 'git' || o?.kind === 'marketplace';
