// Invitations. The page lives in the (iam) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/invitations, behind a server-side role check.
import InvitationsPage from '@/app/(iam)/components/invitations-page';
import { requirePagePermission } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePagePermission('inviteMembers');
  return <InvitationsPage />;
}
