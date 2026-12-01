// My profile. The page lives in the (user) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/profile, behind a server-side sign-in check.
import ProfilePage from '@/app/(user)/components/profile-page';
import { requirePageSession } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePageSession();
  return <ProfilePage />;
}
