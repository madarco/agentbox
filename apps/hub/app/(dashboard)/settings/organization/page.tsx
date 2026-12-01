// Organization settings. The page lives in the (iam) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/organization, behind a server-side role check.
import OrganizationPage from '@/app/(iam)/components/organization-page';
import { requirePagePermission } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePagePermission('viewOrganizationSettings');
  return <OrganizationPage />;
}
