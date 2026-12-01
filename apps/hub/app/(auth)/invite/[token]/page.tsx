// An invitation link opened by someone already signed in. A signed-out visitor
// never reaches this page: the gate sends them to sign-in, which forwards them
// to /signin/invite/<id>.
import { headers } from 'next/headers';
import { notFound, redirect } from 'next/navigation';
import { currentUser } from '@/app/(iam)/lib/context';
import { authMode } from '@/lib/auth-config';
import { AuthCard } from '../../components/auth-card';
import { InviteAccept } from '../../components/invite-accept';

export const dynamic = 'force-dynamic';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  if (authMode() !== 'password') notFound();
  const { token } = await params;
  const user = await currentUser(new Headers(await headers()));
  if (!user) redirect(`/signin/invite/${encodeURIComponent(token)}`);
  return (
    <AuthCard subtitle="Accept your invitation">
      <InviteAccept token={token} signedInEmail={user.email} />
    </AuthCard>
  );
}
