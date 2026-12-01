// An invitation link. The gate leaves `/invite/*` open (proxy.ts matcher): a
// signed-out visitor sets a password or enters theirs, a signed-in one accepts.
// The token is the only proof; every procedure behind the page checks it.
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { currentUser } from '@/app/(iam)/lib/context';
import { authMode } from '@/lib/auth-config';
import { AuthCard } from '../../components/auth-card';
import { InviteAccept } from '../../components/invite-accept';

export const dynamic = 'force-dynamic';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  if (authMode() !== 'password') notFound();
  const { token } = await params;
  const user = await currentUser(new Headers(await headers()));
  return (
    <AuthCard subtitle="Accept your invitation">
      <InviteAccept token={token} signedInEmail={user?.email ?? null} />
    </AuthCard>
  );
}
