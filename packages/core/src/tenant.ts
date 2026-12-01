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
