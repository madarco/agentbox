// Who may answer a project's MCP requests (docs/mcp-servers-plan.md, Phase 4),
// shared by the request routes and the approvals answer route.
import { isRoleHigherOrEqual } from '@/lib/permissions';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { projectKnownTo, type KnownProjectDeps } from './known-projects';

const knownProjects: KnownProjectDeps = {
  async boxes(tenant) {
    const store = globalThis.__AGENTBOX_BOX_SOURCE;
    return store ? store.listBoxes(tenant) : [];
  },
  // Read straight from the projects domain's file (`repo-project-store.ts`):
  // its module pulls @agentbox/relay, which a route bundle must not load.
  async repoProjects(tenant) {
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(STATE_DIR, 'hub', 'repo-projects.json'), 'utf8'));
    } catch {
      return [];
    }
    const list = (raw as { projects?: unknown } | null)?.projects;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (r): r is { originUrl: string } =>
        !!r &&
        typeof r === 'object' &&
        typeof (r as { originUrl?: unknown }).originUrl === 'string' &&
        (r as { organizationId?: unknown }).organizationId === tenant.organizationId,
    );
  },
};

/**
 * Who may answer a project's MCP requests: an admin, or a member for a project
 * the hub knows in their organization (a box of it, or a registered repo
 * project). The repo key in a report is the caller's word, so a member cannot
 * bind a server to another organization's project by naming it.
 */
export function mayAnswerFor(context: {
  role: Parameters<typeof isRoleHigherOrEqual>[0];
  tenant: { organizationId: string; teamId: string | null };
}): (repoKey: string) => Promise<boolean> {
  return async (repoKey) =>
    isRoleHigherOrEqual(context.role, 'admin') ||
    projectKnownTo(knownProjects, repoKey, context.tenant);
}
