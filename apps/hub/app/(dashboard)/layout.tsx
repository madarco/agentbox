import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { getShellIdentity } from '@/app/(iam)/lib/shell-identity';
import { HubShell } from '@/components/hub-shell';
import { getDashboardData } from '@/lib/boxes/source';

// Read the host box state fresh on every request (relay lifecycle mutates it).
export const dynamic = 'force-dynamic';

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  // A session the gate still trusts from its cache, but that was ended (a removed
  // member) or belongs to no organization, goes back to sign-in.
  const identity = await getShellIdentity();
  if (identity.kind === 'signed-out') redirect('/signin?reason=signed-out');
  const data = await getDashboardData();
  return (
    <HubShell data={data} identity={identity.kind === 'member' ? identity : null}>
      {children}
    </HubShell>
  );
}
