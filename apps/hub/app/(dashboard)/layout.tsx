import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { withApprovalOwners } from '@/app/(approvals)/lib/approval-owners';
import { withOwnerViews } from '@/app/(boxes)/lib/box-owner';
import { withReassignState } from '@/app/(boxes)/lib/reassign-view';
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
  const { actor, organizationId, teamId, role, userId } = scopeFromHeaders(
    new Headers(await headers()),
  );
  const state = await getDashboardData({ tenant: { organizationId, teamId } });
  const data = {
    ...state,
    // Nobody attaches while a reassign is moving the box or after one that did
    // not finish, as `GET /boxes` says.
    boxes: await withReassignState(
      await withOwnerViews(state.boxes, { actor, role, userId, organizationId }, { access: true }),
      { actor, role, userId, organizationId },
      globalThis.__AGENTBOX_HUB_BACKEND,
    ),
    // Whose box each approval is: the page lists the viewer's own first.
    approvals: await withApprovalOwners(state.approvals, state.boxes, userId),
  };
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
