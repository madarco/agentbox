/**
 * Server-side guards for the pages of a hub with users. Pages call these
 * before rendering; the client never decides what a role may see.
 */
import { notFound, redirect } from 'next/navigation';
import { authMode } from './auth-config';
import { hasPermission, type Permission } from './permissions';
import { getSession, type HubSession, type HubSessionUser } from './session';

export type SignedInPageSession = HubSession & { user: HubSessionUser };

/**
 * The signed-in member, or a redirect to sign-in. A hub without users
 * (localhost) has none of these pages: 404.
 */
export async function requirePageSession(): Promise<SignedInPageSession> {
  if (authMode() !== 'password') notFound();
  const session = await getSession();
  if (!session?.user) redirect('/signin?reason=signed-out');
  return session as SignedInPageSession;
}

/** As {@link requirePageSession}, and the role must hold `permission`, else 404. */
export async function requirePagePermission(permission: Permission): Promise<SignedInPageSession> {
  const session = await requirePageSession();
  if (!hasPermission(session.memberRole, permission)) notFound();
  return session;
}
