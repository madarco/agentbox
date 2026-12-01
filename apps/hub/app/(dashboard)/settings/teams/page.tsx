// Teams. The page lives in the (iam) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/teams, behind a server-side role check.
import TeamsPage from '@/app/(iam)/components/teams-page';
import { requirePagePermission } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePagePermission('viewTeams');
  return <TeamsPage />;
}
