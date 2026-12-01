// Security: your second factors. The page lives in the (iam) module; this route keeps it in the dashboard
// layout (the hub shell) at /settings/security, behind a server-side sign-in check.
import SecurityPage from '@/app/(iam)/components/security-page';
import { requirePageSession } from '@/lib/page-guard';

export const dynamic = 'force-dynamic';

export default async function Page() {
  await requirePageSession();
  return <SecurityPage />;
}
