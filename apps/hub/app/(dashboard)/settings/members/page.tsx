// Members. The page lives in the (iam) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/members, behind a server-side role check.
import MembersPage from '@/app/(iam)/components/members-page';
import { requirePagePermission } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePagePermission('viewMembers');
  return <MembersPage />;
}
