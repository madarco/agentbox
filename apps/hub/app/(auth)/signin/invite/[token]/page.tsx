// The same invitation page under /signin, from before the gate left `/invite/*`
// open: a link that went through the sign-in redirect keeps working.
import { notFound } from 'next/navigation';
import { authMode } from '@/lib/auth-config';
import { AuthCard } from '../../../components/auth-card';
import { InviteAccept } from '../../../components/invite-accept';

export const dynamic = 'force-dynamic';

export default async function SignedOutInvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  if (authMode() !== 'password') notFound();
  const { token } = await params;
  return (
    <AuthCard subtitle="Accept your invitation">
      <InviteAccept token={token} signedInEmail={null} />
    </AuthCard>
  );
}
