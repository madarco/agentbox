// Client-side types and helpers for the skills UI. The library's shapes come
// from the contract (@agentbox/hub-api), type-only, so the client bundle never
// pulls the backend modules (and @agentbox/sandbox-core) in. `api()` remains
// for the box routes the box page's skills panel calls.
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

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** `fetch` an `/api/v1` path and unwrap the envelope's error. */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`/api/v1${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const body = (await r.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
  };
  if (!r.ok) {
    throw new ApiError(
      body.error?.code ?? String(r.status),
      body.error?.message ?? `request failed (${String(r.status)})`,
    );
  }
  return body as T;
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
