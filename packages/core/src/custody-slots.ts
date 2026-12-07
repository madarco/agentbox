/**
 * Custody paths: what a client names versus where the bytes live.
 *
 * Clients keep naming the paths they always have (`agents/claude/.credentials.json`,
 * `projects/<slug>/seed/...`). On a hub with users, the store files them by
 * person and by organization:
 *
 *   agents/<agent>/<file...>            -> users/<userId>/agents/<agent>/<file...>
 *   projects/<slug>/...                 -> projects/<slug>/...                  (default organization)
 *                                          orgs/<orgId>/projects/<slug>/...     (any other organization)
 *
 * so each person's agent logins sit in their own slot, and a refresh never
 * writes another person's file. The default organization keeps the unprefixed
 * project paths, the same way the tenant columns default to it: nothing moves
 * on a hub with one organization.
 *
 * Pure, so the relay, the hub routes (which cannot import the relay) and the
 * hub worker share one copy of the rules.
 */

import { DEFAULT_ORGANIZATION_ID } from './tenant.js';

/** Top-level scopes. `users` and `orgs` hold the per-person and per-organization slots. */
export const CUSTODY_SCOPES = [
  'agents',
  'projects',
  'boxes',
  'prepared',
  'skills',
  'mcp',
  'users',
  'orgs',
] as const;
export type CustodyScope = (typeof CUSTODY_SCOPES)[number];

/**
 * `users/<u>/agents/<agent>/<file>` is 5, a plugin's credential path may hold a
 * `/`, and `orgs/<o>/projects/<slug>/seed/<file>` is 6.
 */
export const CUSTODY_MAX_SEGMENTS = 8;
/** Room for a user id on top of the paths clients already send. */
export const CUSTODY_MAX_PATH_LENGTH = 320;

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Named LLM accounts (`agents/<agent>/accounts/...`) are not moved into a
 * person's slot: account ids are unique across the hub and the owner is on the
 * account's row (`LlmAccount.ownerUserId`), so the hub's custody route checks
 * that row before it reads or writes the copy. Only an agent's own default
 * login moves to a person's slot.
 */
const SHARED_AGENT_SEGMENT = 'accounts';

/** Who a custody request acts for. */
export interface CustodySlotScope {
  /**
   * The person whose slot `agents/...` resolves to. Null on a hub without users:
   * paths are then stored as named.
   */
  userId: string | null;
  organizationId: string;
  /**
   * No person is behind the request (the API key, the admin token, the hub
   * token). It may address any slot by its stored path; `userId` is then the
   * hub's first owner, whose slot the old shared login became.
   */
  operator?: boolean;
}

/** The scope of a hub without users: every path is stored as named. */
export const UNSLOTTED_CUSTODY_SCOPE: CustodySlotScope = {
  userId: null,
  organizationId: DEFAULT_ORGANIZATION_ID,
  operator: true,
};

/**
 * Why `segments` is not a custody path (or, with `prefix`, a listing prefix),
 * or null when it is. `agentIds`, when given, are the only agents accepted.
 */
export function custodyPathProblem(
  segments: readonly string[],
  opts: { prefix?: boolean; agentIds?: readonly string[] } = {},
): string | null {
  const what = opts.prefix ? 'custody prefix' : 'custody path';
  if (segments.length === 0 || (segments.length === 1 && segments[0] === '')) {
    return opts.prefix ? null : 'empty custody path';
  }
  if (segments.join('/').length > CUSTODY_MAX_PATH_LENGTH) {
    return `${what} too long (max ${String(CUSTODY_MAX_PATH_LENGTH)} chars)`;
  }
  if (!opts.prefix && segments.length < 2) return `${what} needs a scope and a name`;
  if (segments.length > CUSTODY_MAX_SEGMENTS) {
    return `${what} too deep (max ${String(CUSTODY_MAX_SEGMENTS)} segments)`;
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..' || !SEGMENT_RE.test(seg)) {
      return `illegal ${what} segment: '${seg}'`;
    }
  }
  const scope = segments[0] as CustodyScope;
  if (!CUSTODY_SCOPES.includes(scope)) {
    return `unknown custody scope '${scope}' (expected ${CUSTODY_SCOPES.join(' | ')})`;
  }
  const full = !opts.prefix;
  const agentProblem = (agent: string | undefined): string | null =>
    agent !== undefined && opts.agentIds && !opts.agentIds.includes(agent)
      ? `unknown agent '${agent}' (expected ${opts.agentIds.join(' | ')})`
      : null;
  if (scope === 'agents') return agentProblem(segments[1]);
  if (scope === 'users') {
    // users/<userId>/agents/<agent>/<file...>
    if (full && segments.length < 5) {
      return 'a person slot is users/<userId>/agents/<agent>/<file>';
    }
    if (segments.length > 2 && segments[2] !== 'agents') {
      return `a person slot holds agent logins only (users/<userId>/agents/...)`;
    }
    if (segments.length > 4 && segments[4] === SHARED_AGENT_SEGMENT) {
      return 'named accounts are not kept in a person slot (agents/<agent>/accounts/... is shared)';
    }
    return agentProblem(segments[3]);
  }
  if (scope === 'orgs') {
    // orgs/<orgId>/projects/<slug>/...
    if (full && segments.length < 5) {
      return 'an organization slot is orgs/<orgId>/projects/<slug>/<file>';
    }
    if (segments.length > 1 && segments[1] === DEFAULT_ORGANIZATION_ID) {
      return `the default organization's projects live under projects/, not orgs/${DEFAULT_ORGANIZATION_ID}/`;
    }
    if (segments.length > 2 && segments[2] !== 'projects') {
      return 'an organization slot holds project files only (orgs/<orgId>/projects/...)';
    }
  }
  return null;
}

/** Split a path or prefix into its segments, without leading or trailing slashes. */
export function custodySegments(raw: string): string[] {
  const trimmed = raw.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed.length === 0 ? [] : trimmed.split('/');
}

/** A path under `agents/` that is one agent's own default login, not a named account. */
function isPersonAgentPath(segments: readonly string[]): boolean {
  return segments[0] === 'agents' && segments[2] !== SHARED_AGENT_SEGMENT;
}

/**
 * Project files kept per organization: seeds and secrets. The `cp/` cache and
 * the `cp-out/` outbox are keyed by box and drained by the relay from the
 * stored path, so they stay where they are for every organization.
 */
const UNKEYED_PROJECT_HEADS = new Set(['cp', 'cp-out']);

function isOrgKeyedProjectPath(segments: readonly string[]): boolean {
  return segments[0] === 'projects' && !UNKEYED_PROJECT_HEADS.has(segments[2] ?? '');
}

/**
 * Where a path (or listing prefix) a client names is stored for `scope`.
 * Expects a validated path.
 */
export function custodyStoragePath(logical: string, scope: CustodySlotScope): string {
  const segments = custodySegments(logical);
  if (segments.length === 0) return '';
  if (scope.userId && isPersonAgentPath(segments)) {
    return ['users', scope.userId, ...segments].join('/');
  }
  if (isOrgKeyedProjectPath(segments) && scope.organizationId !== DEFAULT_ORGANIZATION_ID) {
    return ['orgs', scope.organizationId, ...segments].join('/');
  }
  return segments.join('/');
}

/**
 * The path a stored entry shows as to `scope`: its own slots come back under the
 * names the client uses. Null for an entry that the client's own names would
 * otherwise collide with: an unmigrated shared login on a hub with users, or
 * the default organization's projects as seen from another organization.
 * Another organization's `orgs/` slot is hidden from everyone but an operator.
 * Everything else (another person's slot, `boxes/`, `prepared/`) shows as stored.
 */
export function custodyLogicalPath(physical: string, scope: CustodySlotScope): string | null {
  const segments = custodySegments(physical);
  if (segments[0] === 'users' && segments[1] === scope.userId && scope.userId) {
    return segments.slice(2).join('/');
  }
  if (segments[0] === 'orgs' && segments[1] === scope.organizationId) {
    return segments.slice(2).join('/');
  }
  // Another organization's project files are not listed to a person.
  if (segments[0] === 'orgs' && !scope.operator) return null;
  if (scope.userId && isPersonAgentPath(segments)) return null;
  if (isOrgKeyedProjectPath(segments) && scope.organizationId !== DEFAULT_ORGANIZATION_ID) {
    return null;
  }
  return segments.join('/');
}

/** The stored prefixes a listing of `logicalPrefix` must read, for {@link custodyLogicalPath} to map back. */
export function custodyListPrefixes(logicalPrefix: string, scope: CustodySlotScope): string[] {
  const named = custodySegments(logicalPrefix).join('/');
  const stored = custodyStoragePath(named, scope);
  // `agents` alone also covers the shared named accounts, which stay unmapped.
  return stored === named ? [named] : [stored, named];
}

/** `path` is `prefix` or below it, on segment boundaries. */
export function custodyUnderPrefix(path: string, prefix: string): boolean {
  return prefix.length === 0 || path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Why `scope` may not address the stored path `path` directly, or null. A
 * person may name their own `users/<id>/...` slot and their own organization's
 * `orgs/<id>/...`; only an operator (no person) may name anyone's.
 */
export function custodyAddressProblem(path: string, scope: CustodySlotScope): string | null {
  if (scope.operator) return null;
  const segments = custodySegments(path);
  if (segments[0] === 'users' && segments.length > 1 && segments[1] !== scope.userId) {
    return "another person's login slot; each person reads and writes their own (agents/<agent>/...)";
  }
  if (segments[0] === 'orgs' && segments.length > 1 && segments[1] !== scope.organizationId) {
    return "another organization's project files";
  }
  return null;
}

/**
 * Why the stored form of `logical` is not a valid custody path, or null. The
 * slot prefix adds segments and length, so a name at the limit can be
 * refused once it is filed under a person or an organization.
 */
export function custodyStoredPathProblem(logical: string, scope: CustodySlotScope): string | null {
  const stored = custodyStoragePath(logical, scope);
  if (stored === custodySegments(logical).join('/')) return null;
  return custodyPathProblem(custodySegments(stored));
}

/** The person a stored path belongs to (`users/<id>/...`), or null for a shared path. */
export function custodySlotOwner(physical: string): string | null {
  const segments = custodySegments(physical);
  return segments[0] === 'users' && segments[1] ? segments[1] : null;
}

/**
 * The stored path of an agent's default login that predates person slots
 * (`agents/<agent>/<file...>`, not a named account), moved to the first owner's
 * slot by the one-time upgrade.
 */
export function isUnslottedAgentLogin(physical: string): boolean {
  const segments = custodySegments(physical);
  return segments.length >= 3 && isPersonAgentPath(segments);
}

interface SlotEntry {
  path: string;
}

/**
 * The custody store methods {@link slotCustody} wraps. Structural, so core needs
 * no store type: the relay's `CustodyStore` and the hub's global one both fit.
 */
export interface SlotCustodyStore {
  put(path: string, data: unknown): Promise<SlotEntry>;
  get(path: string): Promise<{ entry: SlotEntry; data: unknown } | null>;
  stat?(path: string): Promise<SlotEntry | null>;
  list(prefix?: string): Promise<SlotEntry[]>;
  delete(path: string): Promise<boolean>;
  putStream(path: string, body: unknown, opts?: unknown): Promise<SlotEntry>;
  getStream(path: string): Promise<{ entry: SlotEntry; data: unknown } | null>;
  readRange?(path: string, offset: number, length: number): Promise<unknown>;
}

/**
 * `store` as `scope` sees it: every path is one the client names, stored in
 * that scope's slots, and entries come back under the names the client used.
 * Paths are not validated here; callers validate the name they were given.
 */
export function slotCustody<S extends SlotCustodyStore>(store: S, scope: CustodySlotScope): S {
  const to = (path: string): string => custodyStoragePath(path, scope);
  const back = <E extends SlotEntry>(entry: E, named: string): E => ({ ...entry, path: named });
  const view: SlotCustodyStore = {
    put: async (path, data) => back(await store.put(to(path), data), path),
    get: async (path) => {
      const found = await store.get(to(path));
      return found ? { ...found, entry: back(found.entry, path) } : null;
    },
    list: async (prefix) => {
      const named = custodySegments(prefix ?? '').join('/');
      const seen = new Map<string, SlotEntry>();
      const prefixes = custodyListPrefixes(named, scope);
      let remapped = false;
      for (const stored of prefixes) {
        for (const entry of await store.list(stored.length > 0 ? stored : undefined)) {
          const logical = custodyLogicalPath(entry.path, scope);
          if (logical === null || !custodyUnderPrefix(logical, named)) continue;
          if (logical !== entry.path) remapped = true;
          // The person's own slot wins over a stored path that maps to the same name.
          if (!seen.has(logical) || entry.path !== logical) seen.set(logical, back(entry, logical));
        }
      }
      const entries = [...seen.values()];
      // Entries shown as stored keep the store's own order; once any is renamed
      // (or two listings merge) they are re-sorted the way the store sorts.
      return remapped || prefixes.length > 1
        ? entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        : entries;
    },
    delete: (path) => store.delete(to(path)),
    putStream: async (path, body, opts) => back(await store.putStream(to(path), body, opts), path),
    getStream: async (path) => {
      const found = await store.getStream(to(path));
      return found ? { ...found, entry: back(found.entry, path) } : null;
    },
    ...(store.stat
      ? {
          stat: async (path: string) => {
            const entry = await store.stat!(to(path));
            return entry ? back(entry, path) : null;
          },
        }
      : {}),
    ...(store.readRange
      ? {
          readRange: (path: string, offset: number, length: number) =>
            store.readRange!(to(path), offset, length),
        }
      : {}),
  };
  return view as unknown as S;
}
