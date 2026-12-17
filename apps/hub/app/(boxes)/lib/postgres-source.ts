import 'server-only';

import { projectNames } from '@agentbox/config';
import type { PostgresStore } from '@agentbox/relay/control-plane';
import { LEGACY_AGENT_STATUS_KEYS, normalizeAgentStatus } from '@agentbox/core';
import type { AgentStatusEntry, AgentStatusMap, TenantFilter } from '@agentbox/core';
import { repoNameFromRegistration } from '../../(projects)/lib/project-name';
import {
  lastUsedFromRegistrations,
  type LastUsedRegistration,
} from '../../(projects)/lib/project-defaults';
import { seedSlugsFor } from '../../(projects)/lib/seed-slug';
import type { Approval, Box, BoxStatus, HubState, Project } from '../../../lib/boxes/types';

/*
 * Hosted (Postgres) box source. Used by the `next start` deploy path (vercel /
 * hetzner-compose), where there is no in-process host backend — box state lives
 * in Postgres, written by the relay routes. Dynamically imports the relay's
 * PostgresStore so `pg` never enters the localhost bundle.
 */

// Loose views over the relay types (kept structural to avoid a runtime import of
// @agentbox/relay just for types in the Next bundle).
interface Registration {
  boxId: string;
  name: string;
  registeredAt: string;
  createdAt?: string;
  kind?: string;
  backend?: string;
  projectIndex?: number;
  worktrees?: { branch?: string }[];
  originUrl?: string;
  /** Custody `projects/<slug>` key (`owner__repo`) the box registered with. */
  projectSlug?: string;
  // Adoption / reconstruction fields (non-secret) carried on the registration.
  sandboxId?: string;
  publicHost?: string;
  sandboxClass?: string;
  image?: string;
  webPort?: number;
  agent?: string;
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
}
type Snapshot = Record<string, unknown>;
type AgentState = AgentStatusEntry;
interface PromptRow {
  ev: {
    id: string;
    message: string;
    detail?: string;
    defaultAnswer?: 'y' | 'n';
    context?: { command?: string; cwd?: string; argv?: string[] };
  };
  createdAt: string;
}

function b64url(s: string): string {
  return Buffer.from(s).toString('base64url');
}

/**
 * A readable project label — the repo's last path segment, matching the local
 * hub's `path.basename(projectRoot)`. Prefers the origin URL, then the custody
 * slug, then the box name. See `project-name.ts` for the shared derivation.
 */
function repoName(r: Registration): string {
  return repoNameFromRegistration({
    originUrl: r.originUrl,
    projectSlug: r.projectSlug,
    name: r.name,
  });
}

/** The name of every project these boxes make, by id (see `projectNames`). */
function projectNamesOf(regs: readonly Registration[]): Map<string, string> {
  return projectNames(
    regs.map((r) => ({ id: projectKey(r), originUrl: r.originUrl, fallback: repoName(r) })),
  );
}

/** Project identity for grouping — the repo (origin) when known, else the box name. */
function projectKey(r: Registration): string {
  return b64url(r.originUrl ?? r.name);
}

/**
 * The snapshot's agents, keyed by id — through the normalizer, so a box whose
 * baked ctl still posts the old named blocks reads like a current one and an
 * agent outside the built-in three is not silently dropped.
 */
function agents(s: Snapshot | undefined): AgentStatusMap {
  return normalizeAgentStatus(s);
}

/** Agents in display order: built-ins first, in their historical precedence. */
function orderedAgents(s: Snapshot | undefined): Array<[string, AgentState]> {
  const rank = (id: string): number => {
    const i = LEGACY_AGENT_STATUS_KEYS.indexOf(id);
    return i === -1 ? LEGACY_AGENT_STATUS_KEYS.length : i;
  };
  return Object.entries(agents(s)).sort(([x], [y]) => rank(x) - rank(y) || x.localeCompare(y));
}

function deriveStatus(s: Snapshot | undefined): BoxStatus {
  if (!s) return 'stopped';
  const all = Object.values(agents(s));
  if (all.some((a) => a.state === 'error')) return 'error';
  return all.some((a) => a.sessionRunning) ? 'running' : 'stopped';
}

function mapBox(r: Registration, s: Snapshot | undefined): Box {
  const ordered = orderedAgents(s);
  const map = agents(s);
  const createdAt = Date.parse(r.createdAt ?? r.registeredAt) || Date.now();
  return {
    id: r.boxId,
    projectId: projectKey(r),
    repo: repoName(r),
    branch: r.worktrees?.[0]?.branch ?? '',
    task: ordered.find(([, a]) => a.sessionTitle)?.[1].sessionTitle ?? r.name,
    agent: ordered.find(([, a]) => a.sessionRunning)?.[0] ?? 'claude',
    // This source used to emit NONE of the per-agent fields, unlike the
    // in-process one, so `agentbox list`'s AGENT column silently degraded to `-`
    // against a hosted plane. Same projection as `hub-backend.mapBox`.
    agentStatus: Object.fromEntries(
      ordered.map(([id, a]) => [
        id,
        {
          state: a.state,
          ...(a.sessionTitle ? { sessionTitle: a.sessionTitle } : {}),
          ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        },
      ]),
    ),
    claudeActivity: map.claude?.state,
    codexActivity: map.codex?.state,
    opencodeActivity: map.opencode?.state,
    claudeSessionTitle: map.claude?.sessionTitle,
    codexSessionTitle: map.codex?.sessionTitle,
    opencodeSessionTitle: map.opencode?.sessionTitle,
    status: deriveStatus(s),
    createdAt,
    lastActivity: createdAt,
    host: r.backend ? `${r.kind ?? 'cloud'} · ${r.backend}` : (r.kind ?? 'cloud'),
    // Hosted source never offers host "open in" (remote hub) — value is informational.
    provider: r.kind ?? 'docker',
    commits: null,
    filesTouched: null,
    error:
      deriveStatus(s) === 'error'
        ? (ordered.find(([, a]) => a.sessionTitle)?.[1].sessionTitle ?? 'Agent reported an error')
        : null,
    // Hosted source has no endpoint data yet — cloud preview URLs are a follow-up.
    webUrl: null,
    vncUrl: null,
    // The registration's box name — populated on this topology too (the
    // in-process host source always sets it) so server-side ref resolution
    // (`GET /api/v1/boxes?ref=<name>`) matches by name here, not just by id.
    // `task` above is the display label (a session title when present), so it
    // is not a reliable name key.
    name: r.name,
    // Adoption / reconstruction fields from the registration (non-secret), so a
    // thin CLI can rebuild a drivable record from this payload.
    sandboxId: r.sandboxId,
    originUrl: r.originUrl,
    publicHost: r.publicHost,
    ...(r.sandboxClass ? { sandboxClass: r.sandboxClass } : {}),
    image: r.image,
    webPort: r.webPort,
    lastAgent:
      r.agent === 'claude' ||
      r.agent === 'codex' ||
      r.agent === 'opencode' ||
      r.agent === 'pi' ||
      r.agent === 'antigravity'
        ? r.agent
        : undefined,
    ...(r.ownerUserId ? { ownerUserId: r.ownerUserId } : {}),
    ...(r.createdByUserId ? { createdByUserId: r.createdByUserId } : {}),
    ...(r.triggeredByUserId ? { triggeredByUserId: r.triggeredByUserId } : {}),
    topology: 'control-plane',
  };
}

function deriveProjects(regs: Registration[], names: Map<string, string>): Project[] {
  const byKey = new Map<
    string,
    {
      key: string;
      name: string;
      createdAt: number;
      originUrl?: string;
      projectSlug?: string;
    }
  >();
  // This surface has no local project registry to read the create defaults from,
  // so they come from the registrations themselves — newest per project wins.
  const regsByKey = new Map<string, LastUsedRegistration[]>();
  for (const r of regs) {
    const key = projectKey(r);
    const createdAt = Date.parse(r.createdAt ?? r.registeredAt) || Date.now();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        name: repoName(r),
        createdAt,
        originUrl: r.originUrl,
        projectSlug: r.projectSlug,
      });
    } else {
      if (createdAt < existing.createdAt) existing.createdAt = createdAt;
      // A later registration may carry the git identity an earlier one lacked.
      existing.originUrl ??= r.originUrl;
      existing.projectSlug ??= r.projectSlug;
    }
    const bucket = regsByKey.get(key);
    if (bucket) bucket.push(r);
    else regsByKey.set(key, [r]);
  }
  return [...byKey.values()]
    .map((p) => ({
      id: p.key,
      name: names.get(p.key) ?? p.name,
      repo: p.name,
      defaultBranch: 'main',
      provider: 'cloud',
      createdAt: p.createdAt,
      originUrl: p.originUrl ?? null,
      projectSlug: p.projectSlug ?? null,
      custodySlugs: seedSlugsFor(p),
      ...lastUsedFromRegistrations(regsByKey.get(p.key) ?? []),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function mapApproval(boxId: string, row: PromptRow): Approval {
  return {
    id: row.ev.id,
    boxId,
    message: row.ev.message,
    detail: row.ev.detail,
    command: row.ev.context?.command,
    cwd: row.ev.context?.cwd,
    argv: row.ev.context?.argv,
    defaultAnswer: row.ev.defaultAnswer ?? 'n',
    createdAt: Date.parse(row.createdAt) || Date.now(),
  };
}

/** True when a hosted Postgres source should back the dashboard. */
export function hasPostgresSource(): boolean {
  return Boolean(process.env.POSTGRES_URL ?? process.env.RELAY_STORE_URL);
}

// One Postgres pool (+ one migrate) per server instance, not per dashboard load —
// PostgresStore creates its pool lazily on first query, so a new store per render
// would leak pools until the connection limit is hit. Mirrors lib/plane.ts.
let storePromise: Promise<PostgresStore> | null = null;
function getStore(url: string): Promise<PostgresStore> {
  if (!storePromise) {
    storePromise = (async () => {
      const { PostgresStore } = await import('@agentbox/relay/control-plane');
      const store = new PostgresStore({ connectionString: url });
      await store.migrate();
      return store;
    })().catch((err: unknown) => {
      storePromise = null; // let the next request retry (e.g. transient DB outage)
      throw err;
    });
  }
  return storePromise;
}

/** The poll-mode approvals of one organization's boxes (`GET /api/v1/approvals` on this path). */
export async function getPostgresApprovals(filter: TenantFilter): Promise<Approval[]> {
  const url = process.env.POSTGRES_URL ?? process.env.RELAY_STORE_URL;
  if (!url) throw new Error('hub: POSTGRES_URL required for the hosted source');
  const store = await getStore(url);
  const approvals: Approval[] = [];
  for (const r of await store.listBoxes(filter)) {
    const pending = (await store.listPendingPrompts(r.boxId, filter)) as unknown as PromptRow[];
    for (const row of pending) approvals.push(mapApproval(r.boxId, row));
  }
  return approvals;
}

export async function getPostgresDashboardData(
  filter: TenantFilter,
): Promise<Omit<HubState, 'authMode'>> {
  const url = process.env.POSTGRES_URL ?? process.env.RELAY_STORE_URL;
  if (!url) throw new Error('hub: POSTGRES_URL required for the hosted source');
  const store = await getStore(url);

  const regs = (await store.listBoxes(filter)) as unknown as Registration[];
  const statuses = await store.listStatuses(filter);
  const statusByBox = new Map(statuses.map((s) => [s.boxId, s.status as Snapshot]));

  // Poll-mode approvals live in Postgres, one query per box (backlog is small).
  const approvals: Approval[] = [];
  for (const r of regs) {
    const pending = (await store.listPendingPrompts(r.boxId, filter)) as unknown as PromptRow[];
    for (const row of pending) approvals.push(mapApproval(r.boxId, row));
  }

  const names = projectNamesOf(regs);
  return {
    user: { login: 'hub', name: 'hub' },
    // Workspaces (and their tasks) are host-machine state: the hosted DB view
    // holds none, and an empty list is the honest answer, not a missing field.
    workspaces: [],
    projects: deriveProjects(regs, names),
    boxes: regs.map((r) => ({
      ...mapBox(r, statusByBox.get(r.boxId)),
      projectName: names.get(projectKey(r)),
    })),
    approvals,
    // The hosted control box IS the control plane — it doesn't operate through
    // another one.
    controlPlane: null,
    // Provider readiness is host-local; the hosted/Postgres path has no create
    // host to probe (hosted create is a documented follow-up). Empty → the modal
    // falls back to docker-only.
    providers: [],
  };
}
