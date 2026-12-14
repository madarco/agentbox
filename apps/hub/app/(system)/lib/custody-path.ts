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
 * The role a write to `path` needs. A person's own logins are theirs to write:
 * their default login, and a named account's copy (`agents/<agent>/accounts/
 * <machine>/<id>/...`), which the route also checks is the caller's own
 * account ({@link namedAccountOf}). Everything else is hub configuration or
 * another box's material: project secrets and seeds, bake records, the skills
 * library and box keys (written by the hub and the creating PC, which stays an
 * admin until members may create boxes).
 */
export function custodyWriteLevel(path: string): 'member' | 'admin' {
  const [scope] = custodySegments(path);
  if (scope === 'users' || scope === 'agents') return 'member';
  return 'admin';
}

/**
 * The `(agent, machine, id)` of a named account's custody copy
 * (`agents/<agent>/accounts/<machine>/<id>/...`), or null for any other path.
 * Only a copy under the hub's own machine id is that hub row's: one under a
 * PC's machine id is that PC's account of the same name, which may be anyone's.
 */
export function namedAccountOf(
  path: string,
): { agent: string; machine: string; id: string } | null {
  const s = custodySegments(path);
  return s[0] === 'agents' && s[2] === 'accounts' && s[1] && s[3] && s[4]
    ? { agent: s[1], machine: s[3], id: s[4] }
    : null;
}

/**
 * The role reading `path`'s bytes needs. Members read their own logins (a
 * named account's owner check is the route's), the box keys every member uses
 * to reach any box (D1: everyone works on every box), bake records and the
 * skills library. Project secrets are an admin's, and so is the whole MCP
 * library: `mcp/secrets/` and `mcp/oauth/` hold server credentials, and the
 * definitions are read through `/api/v1/mcp/servers`, never as custody bytes.
 */
export function custodyReadLevel(path: string): 'member' | 'admin' {
  const [scope] = custodySegments(path);
  if (scope === 'projects' || scope === 'orgs' || scope === 'mcp') return 'admin';
  return 'member';
}

/**
 * Whether a listing may show a member this entry's metadata. An MCP secret's
 * sha256 would let a member confirm a guessed value, so the scope is not listed
 * to them at all.
 */
export function custodyListableByMember(path: string): boolean {
  return custodySegments(path)[0] !== 'mcp';
}
