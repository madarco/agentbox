import { organizationOf, type TenantFilter } from '@agentbox/core';
import { eq, type Column, type SQL } from 'drizzle-orm';

/** The organization condition of a query, or undefined (no condition) for every organization. */
export function tenantWhere(column: Column, filter: TenantFilter): SQL | undefined {
  const org = organizationOf(filter);
  return org === null ? undefined : eq(column, org);
}
