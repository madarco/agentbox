// Whether a repo key names a project the hub knows for an organization
// (docs/mcp-servers-plan.md, Phase 4): a box of that organization with that
// repo (the relay's box store, any state), or a repo project it registered
// (`POST /projects/repo`, what a hub-routed create and `hub project push`
// file). A member may answer MCP requests only for such a project; the repo
// key in a report is whatever the caller sent.
import { repoKey as keyOf } from '@agentbox/config';
import type { TenantScope } from '@agentbox/core';

export interface KnownProjectDeps {
  /** The organization's boxes: their recorded repo key or origin url. */
  boxes(tenant: TenantScope): Promise<{ repoKey?: string; originUrl?: string }[]>;
  /** The organization's registered repo projects. */
  repoProjects(tenant: TenantScope): Promise<{ originUrl: string }[]>;
}

export async function projectKnownTo(
  deps: KnownProjectDeps,
  repoKey: string,
  tenant: TenantScope,
): Promise<boolean> {
  const boxes = await deps.boxes(tenant).catch(() => []);
  if (boxes.some((b) => (b.repoKey ?? keyOf(b.originUrl)) === repoKey)) return true;
  const projects = await deps.repoProjects(tenant).catch(() => []);
  return projects.some((p) => keyOf(p.originUrl) === repoKey);
}
