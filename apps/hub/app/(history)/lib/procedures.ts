// The history procedures: recorded sessions, search over their turns, the
// hub-owned agent memory and this machine's host-session watcher. Served at
// /api/v1/history/* and /api/rpc/history/* (lib/orpc-handlers.ts).
//
// Inputs reach the handlers as sent (the contract's `asReturned`): every check below
// is the old route's, in its order and with its message.
import { safeMemoryPath, type TenantFilter } from '@agentbox/core';
import { apiError, type HostSessionsView } from '@agentbox/hub-api';
import { intParam } from '@/lib/int-param';
import { hub } from '@/lib/orpc';
import { redactHostProjectsForRole } from '@/lib/box-redaction';
import type { HistoryService } from './history';
import { parseHostSessionsPatch } from './history-host-patch';
import {
  memoryFileJson,
  memoryKeyOf,
  sessionJson,
  withMemoryUserNames,
  withSessionUserNames,
} from './wire';

/** A query parameter the way `URLSearchParams.get` read it: the first value, or null. */
export function queryParam(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return null;
}

function params(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
}

const withHistory = hub.middleware(async ({ next }) => {
  const history = globalThis.__AGENTBOX_HUB_HISTORY;
  if (!history) throw apiError('backend_unavailable', 'session history is not enabled on this hub');
  return next({ context: { history } });
});

const withMemory = hub.middleware(async ({ next }) => {
  const memory = globalThis.__AGENTBOX_HUB_MEMORY;
  if (!memory) throw apiError('backend_unavailable', 'agent memory is not enabled on this hub');
  return next({ context: { memory } });
});

/** `{ref}` to a session key of the caller's organization, or the 404 / 409. */
export async function resolveSessionRef(
  history: HistoryService,
  ref: string,
  scope: TenantFilter,
): Promise<string> {
  // Next has already decoded the path param; decoding again would turn a
  // literal `%41` into `A`, or throw on a lone `%`.
  const r = await history.resolveSession(ref, scope);
  if (r.ok) return r.key;
  throw r.code === 'ambiguous'
    ? apiError('conflict', `session reference "${ref}" matches several sessions`, {
        candidates: r.candidates,
      })
    : apiError('not_found', `no session matches "${ref}"`);
}

function memoryKey(p: Record<string, unknown>) {
  const key = memoryKeyOf({
    repo: queryParam(p.repo),
    agent: queryParam(p.agent),
    scope: queryParam(p.scope),
  });
  if (typeof key === 'string') throw apiError('invalid_request', key);
  return key;
}

function memoryPath(p: Record<string, unknown>): string {
  const path = safeMemoryPath(queryParam(p.path));
  if (!path) throw apiError('invalid_request', 'path is required: a relative memory file path');
  return path;
}

/** The watcher's view as the contract types it (its rows pass through as the relay writes them). */
function hostView(v: object): HostSessionsView {
  return v as HostSessionsView;
}

const h = hub.history;

export const historyRouter = hub.history.router({
  sessions: h.sessions.use(withHistory).handler(async ({ context, input }) => {
    const p = params(input);
    const limit = intParam(queryParam(p.limit), 50, 1);
    if (limit === null) throw apiError('invalid_request', 'limit must be a positive integer');
    const since = queryParam(p.since);
    const sinceMs = since ? Date.parse(since) : undefined;
    if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
      throw apiError('invalid_request', 'since must be an ISO-8601 timestamp');
    }
    const str = (k: string): string | undefined => queryParam(p[k])?.trim() || undefined;
    const sessions = await context.history.listSessions(
      {
        ...(str('agent') ? { agent: str('agent') } : {}),
        ...(str('box') ? { box: str('box') } : {}),
        ...(str('project') ? { project: str('project') } : {}),
        ...(str('host') ? { host: str('host') } : {}),
        ...(str('user') ? { user: str('user') } : {}),
        ...(str('q') ? { q: str('q') } : {}),
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        limit,
      },
      context.tenant,
    );
    return { sessions: await withSessionUserNames(sessions.map(sessionJson)) };
  }),

  session: h.session.use(withHistory).handler(async ({ context, input }) => {
    const key = await resolveSessionRef(
      context.history,
      queryParam(params(input).ref) ?? '',
      context.tenant,
    );
    const d = await context.history.sessionDetail(key, context.tenant);
    if (!d) throw apiError('not_found', 'session not found');
    return {
      session: (await withSessionUserNames([sessionJson(d.session)]))[0]!,
      files: d.files,
      turns: d.turns,
      tools: d.tools,
      firstPrompt: d.firstPrompt,
      lastReply: d.lastReply,
    };
  }),

  turns: h.turns.use(withHistory).handler(async ({ context, input }) => {
    const p = params(input);
    const key = await resolveSessionRef(context.history, queryParam(p.ref) ?? '', context.tenant);
    const from = intParam(queryParam(p.from), 0);
    const to = intParam(queryParam(p.to), (from ?? 0) + 199);
    if (from === null || to === null || to < from) {
      throw apiError('invalid_request', 'from/to must be non-negative integers with to >= from');
    }
    return {
      turns: await context.history.sessionTurns(key, from, to - from + 1, context.tenant),
    };
  }),

  search: h.search.use(withHistory).handler(async ({ context, input }) => {
    const p = params(input);
    const q = queryParam(p.q)?.trim() ?? '';
    if (!q) throw apiError('invalid_request', 'q is required');
    const limit = intParam(queryParam(p.limit), 20, 1);
    if (limit === null) throw apiError('invalid_request', 'limit must be a positive integer');
    const { history, tenant } = context;
    const hits = await history.search(q, limit, tenant);
    const sessions = new Map<string, Record<string, unknown>>();
    for (const hit of hits) {
      if (sessions.has(hit.sessionKey)) continue;
      const s = await history.repo.getSession(hit.sessionKey, tenant);
      if (s) {
        sessions.set(hit.sessionKey, {
          id: s.sessionId,
          agent: s.agent,
          boxName: s.boxName,
          title: s.title,
        });
      }
    }
    return {
      hits: hits.map((hit) => ({
        session: sessions.get(hit.sessionKey) ?? { key: hit.sessionKey },
        role: hit.role,
        ts: hit.ts,
        snippet: hit.snippet,
      })),
    };
  }),

  memory: h.memory.use(withMemory).handler(async ({ context, input }) => {
    const p = params(input);
    const key = memoryKey(p);
    const deleted = queryParam(p.deleted);
    const includeDeleted = deleted === '1' || deleted === 'true';
    return {
      ...key,
      files: await withMemoryUserNames(
        (await context.memory.list(key, context.tenant, { includeDeleted })).map(memoryFileJson),
      ),
    };
  }),

  memoryRepos: h.memoryRepos.use(withMemory).handler(async ({ context }) => ({
    sets: (await context.memory.sets(context.tenant)).map((s) => ({
      ...s,
      updatedAt: new Date(s.updatedAt).toISOString(),
    })),
  })),

  memoryVersions: h.memoryVersions.use(withMemory).handler(async ({ context, input }) => {
    const p = params(input);
    const key = memoryKey(p);
    const path = memoryPath(p);
    const versions = await context.memory.versions(key, path, context.tenant);
    if (versions.length === 0) throw apiError('not_found', `no memory file ${path}`);
    return { ...key, path, versions: await withMemoryUserNames(versions.map(memoryFileJson)) };
  }),

  memoryFile: h.memoryFile.use(withMemory).handler(async ({ context, input }) => {
    const p = params(input);
    const key = memoryKey(p);
    const path = memoryPath(p);
    const rawVersion = queryParam(p.version);
    const version = rawVersion ? intParam(rawVersion, 0, 1) : undefined;
    if (version === null) throw apiError('invalid_request', 'version must be a positive integer');
    const hit = await context.memory.file(key, path, version, context.tenant);
    if (!hit) {
      throw apiError(
        'not_found',
        version === undefined
          ? `no live memory file ${path}`
          : `no version ${String(version)} of ${path}`,
      );
    }
    return {
      ...key,
      file: (await withMemoryUserNames([memoryFileJson(hit.view)]))[0]!,
      content: hit.bytes.toString('base64'),
    };
  }),

  // The watcher and its setting are this machine's (files under ~/.agentbox):
  // not scoped by organization.
  host: h.host.handler(async ({ context }) => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) {
      throw apiError('backend_unavailable', 'host sessions need the in-process hub backend');
    }
    return redactHostProjectsForRole(hostView(await backend.hostSessionsView()), context.role);
  }),

  setHost: h.setHost.handler(async ({ context, input }) => {
    // The setting decides what this machine's transcripts the hub ingests, and
    // writing a project key registers the folder: the owner's call, not an
    // enrolled PC's.
    if (context.actor.kind === 'device') {
      throw apiError('forbidden', "only the hub owner can change this machine's host sessions");
    }
    if (context.invalidJsonBody) throw apiError('invalid_request', 'body is not valid JSON');
    // An empty body was `{}` to the old route.
    const patch = parseHostSessionsPatch(input === undefined ? {} : input);
    if (!patch.ok) throw apiError('invalid_request', patch.message);
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) {
      throw apiError('backend_unavailable', 'host sessions need the in-process hub backend');
    }
    try {
      return hostView(await backend.updateHostSessions(patch.value));
    } catch (e) {
      throw apiError('invalid_request', e instanceof Error ? e.message : String(e));
    }
  }),
});
