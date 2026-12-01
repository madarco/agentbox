/**
 * Methods that do work on a box or the host. One box runs them one at a time
 * (they share the in-box bundle path and the host repo, and a vercel checkpoint
 * reboots the box under anything else), except while one waits for an approval.
 * The rest answer from the hub's own state, wait on their own approvals
 * (`mcp.*`), and never hold the box up.
 */
export function usesLane(method: string): boolean {
  return !(
    method === 'agents.list' ||
    method === 'tool.list' ||
    method.startsWith('history.') ||
    method.startsWith('mcp.') ||
    method.startsWith('skills.')
  );
}
