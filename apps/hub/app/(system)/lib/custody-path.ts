// Custody path validation for the `/api/v1/custody` routes: a clean 400 rather
// than a bad path forwarded to the store, which re-validates as the real
// enforcement. The rules are @agentbox/core's, the same copy the store uses.
//
// The agent ids come from the registry through the server seam
// (`__AGENTBOX_HUB_SYSTEM.custodyAgentIds`), so an agent added with
// `agentbox agent add` passes here as it does in the store. Without the seam
// (a route called directly, as tests do) the agent check is the store's alone.
//
// Lives in `lib/` so the JSON and blob custody routes share ONE copy.
import { custodyPathProblem, custodySegments } from '@agentbox/core';

export type CustodyPathResult = { ok: true; path: string } | { ok: false; message: string };

export function normalizeCustodyPathSegments(segments: string[]): CustodyPathResult {
  const trimmed = custodySegments(segments.filter((s) => s.length > 0).join('/'));
  const agentIds = globalThis.__AGENTBOX_HUB_SYSTEM?.custodyAgentIds?.();
  const problem = custodyPathProblem(trimmed, agentIds ? { agentIds } : {});
  return problem ? { ok: false, message: problem } : { ok: true, path: trimmed.join('/') };
}

/** Validate a listing prefix (a bare scope, or a partial path). */
export function normalizeCustodyPrefix(raw: string): CustodyPathResult {
  const segments = custodySegments(raw);
  const problem = custodyPathProblem(segments, { prefix: true });
  return problem ? { ok: false, message: problem } : { ok: true, path: segments.join('/') };
}

/**
 * The role a write to `path` needs. A person's own default login is theirs to
 * write. Everything else is hub configuration or another box's material:
 * project secrets and seeds, bake records, the skills library, the shared
 * named accounts and box keys (written by the hub and the creating PC, which
 * stays an admin until members may create boxes).
 */
export function custodyWriteLevel(path: string): 'member' | 'admin' {
  const [scope, , third] = custodySegments(path);
  if (scope === 'users') return 'member';
  if (scope === 'agents' && third !== 'accounts') return 'member';
  return 'admin';
}

/**
 * The role reading `path`'s bytes needs. Members read their own login, the box
 * keys every member uses to reach any box (D1: everyone works on every box),
 * bake records and the skills library. Project secrets and the shared named
 * accounts are an admin's.
 */
export function custodyReadLevel(path: string): 'member' | 'admin' {
  const [scope, , third] = custodySegments(path);
  if (scope === 'projects' || scope === 'orgs') return 'admin';
  if (scope === 'agents' && third === 'accounts') return 'admin';
  return 'member';
}
