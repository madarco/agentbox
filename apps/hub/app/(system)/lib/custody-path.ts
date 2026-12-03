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
 * The role a write to `path` needs. A person's own login is theirs to write,
 * and a box's keys belong to whoever works on the box (any member). Project
 * secrets, bake records, the skills library and the shared named accounts are
 * hub configuration: admin.
 */
export function custodyWriteLevel(path: string): 'member' | 'admin' {
  const [scope, , third] = custodySegments(path);
  if (scope === 'users' || scope === 'boxes') return 'member';
  if (scope === 'agents' && third !== 'accounts') return 'member';
  return 'admin';
}
