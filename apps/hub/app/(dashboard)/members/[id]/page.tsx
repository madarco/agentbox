// A member's page. It lives in the (user) module; this route keeps it inside the
// dashboard layout (the hub shell) at /members/:id, behind a server-side role check.
import MemberPage from '@/app/(user)/components/member-page';
import { requirePagePermission } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePagePermission('viewMembers');
  return <MemberPage />;
}
