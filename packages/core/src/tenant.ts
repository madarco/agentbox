/**
 * The organization and team every hub has from the start. A hub is one tenant:
 * rows, devices and callers without a user belong to these two. The ids are
 * opaque text, so a managing service can later give a hub its own organization
 * id and rewrite the rows once.
 */
export const DEFAULT_ORGANIZATION_ID = 'org_default';
export const DEFAULT_TEAM_ID = 'team_default';

/** Which organization (and team, when one is known) a read or write is for. */
export interface TenantScope {
  organizationId: string;
  teamId: string | null;
}

export const DEFAULT_TENANT_SCOPE: TenantScope = {
  organizationId: DEFAULT_ORGANIZATION_ID,
  teamId: DEFAULT_TEAM_ID,
};

/** `scope` when it differs from the default one, which no record needs to spell out. */
export function explicitTenant(scope: TenantScope | undefined): TenantScope | undefined {
  return !scope ||
    (scope.organizationId === DEFAULT_ORGANIZATION_ID && scope.teamId === DEFAULT_TEAM_ID)
    ? undefined
    : scope;
}

/**
 * A read that spans every organization. Only the hub's own machinery uses it
 * (the create-queue claim, retention sweeps, boot-time hydration, history
 * shipping): a request is always for one organization.
 */
export const ALL_ORGANIZATIONS = 'all-organizations';

/** Which rows a read, update or delete may touch. */
export type TenantFilter = TenantScope | typeof ALL_ORGANIZATIONS;

/** The organization a filter restricts rows to, or null for every organization. */
export function organizationOf(filter: TenantFilter): string | null {
  return filter === ALL_ORGANIZATIONS ? null : filter.organizationId;
}
