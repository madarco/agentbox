import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { getShellIdentity } from '@/app/(iam)/lib/shell-identity';
import { HubShell } from '@/components/hub-shell';
import { headers } from 'next/headers';
import { redactHubStateForRole } from '@/lib/box-redaction';
import { getDashboardData } from '@/lib/boxes/source';
import { scopeFromHeaders } from '@/lib/request-scope';

// Read the host box state fresh on every request (relay lifecycle mutates it).
export const dynamic = 'force-dynamic';

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  // A session the gate still trusts from its cache, but that was ended (a removed
  // member) or belongs to no organization, goes back to sign-in.
  const identity = await getShellIdentity();
  if (identity.kind === 'signed-out') redirect('/signin?reason=signed-out');
  const { organizationId, teamId, role } = scopeFromHeaders(new Headers(await headers()));
  const data = await getDashboardData({ tenant: { organizationId, teamId } });
  // The state is serialized into the page: a member must not get credentialed URLs.
  return (
    <HubShell
      data={redactHubStateForRole(data, role)}
      identity={identity.kind === 'member' ? identity : null}
    >
      {children}
    </HubShell>
  );
}
