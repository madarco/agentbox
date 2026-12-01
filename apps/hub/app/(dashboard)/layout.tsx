import type { ReactNode } from 'react';
import { HubShell } from '@/components/hub-shell';
import { headers } from 'next/headers';
import { redactHubStateForRole } from '@/lib/box-redaction';
import { getDashboardData } from '@/lib/boxes/source';
import { scopeFromHeaders } from '@/lib/request-scope';

// Read the host box state fresh on every request (relay lifecycle mutates it).
export const dynamic = 'force-dynamic';

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const { organizationId, teamId, role } = scopeFromHeaders(new Headers(await headers()));
  const data = await getDashboardData({ tenant: { organizationId, teamId } });
  // The state is serialized into the page: a member must not get credentialed URLs.
  return <HubShell data={redactHubStateForRole(data, role)}>{children}</HubShell>;
}
