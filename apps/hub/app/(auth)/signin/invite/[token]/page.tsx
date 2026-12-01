// An invitation link opened signed out. Lives under /signin because the gate
// lets only those pages through without a session; `/invite/<id>` lands here
// by way of the sign-in redirect.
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
