// Invitations to the caller's organization. The hub sends no email: the inviter
// copies the link (`/invite/<token>`) and hands it over. The token is the only
// proof a new invitee needs, so it is long and random, works once, expires, and
// is kept only as a hash: the invitation's id is a handle that registers nothing,
// and the link is shown once, to someone who may make that invitation.
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gt, inArray, lte } from 'drizzle-orm';
import { DEFAULT_TEAM_ID } from '@agentbox/core';
import { apiError, type Invitation, type InvitationPreview } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import {
  getAssignableRoles,
  hasPermission,
  toMemberRole,
  type MemberRole,
} from '@/lib/permissions';
import type { SignedInSession } from './context';
import { addToTeam } from './teams';
import { budgeted } from './two-factor';

const DAY_MS = 24 * 60 * 60 * 1000;

export function invitationPath(token: string): string {
  return `/invite/${encodeURIComponent(token)}`;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): { token: string; tokenHash: string } {
  const token = randomBytes(24).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

type InvitationRow = {
  id: string;
  organizationId: string;
  email: string;
  role: string | null;
  teamId: string | null;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  inviterId: string;
};

function effectiveStatus(row: { status: string; expiresAt: Date }): Invitation['status'] {
  if (row.status === 'pending' && new Date(row.expiresAt).getTime() <= Date.now()) return 'expired';
  // better-auth writes `canceled`; anything unknown reads as canceled too.
  return (
    ['pending', 'accepted', 'rejected', 'canceled'].includes(row.status) ? row.status : 'canceled'
  ) as Invitation['status'];
}

/** `viewerRole` decides `canManage`: an admin never manages an owner invitation. */
export async function listInvitations(
  authDb: AuthDb,
  organizationId: string,
  status: 'pending' | 'accepted' | 'canceled' | 'expired' | 'all' = 'pending',
  viewerRole: MemberRole = 'owner',
): Promise<Invitation[]> {
  const assignable = getAssignableRoles(viewerRole);
  const { db, t } = authDb;
  const now = new Date();
  const conditions = [eq(t.invitation.organizationId, organizationId)];
  if (status === 'pending') {
    conditions.push(eq(t.invitation.status, 'pending'), gt(t.invitation.expiresAt, now));
  } else if (status === 'expired') {
    conditions.push(eq(t.invitation.status, 'pending'), lte(t.invitation.expiresAt, now));
  } else if (status === 'canceled') {
    conditions.push(inArray(t.invitation.status, ['canceled', 'cancelled']));
  } else if (status !== 'all') {
    conditions.push(eq(t.invitation.status, status));
  }
  const rows = await db
    .select({
      id: t.invitation.id,
      email: t.invitation.email,
      role: t.invitation.role,
      status: t.invitation.status,
      teamId: t.invitation.teamId,
      teamName: t.team.name,
      inviterName: t.user.name,
      createdAt: t.invitation.createdAt,
      expiresAt: t.invitation.expiresAt,
    })
    .from(t.invitation)
    .leftJoin(t.team, eq(t.team.id, t.invitation.teamId))
    .leftJoin(t.user, eq(t.user.id, t.invitation.inviterId))
    .where(and(...conditions))
    .orderBy(desc(t.invitation.createdAt));
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    role: toMemberRole(r.role),
    canManage: assignable.includes(toMemberRole(r.role)),
    status: effectiveStatus(r),
    teamId: r.teamId ?? null,
    teamName: r.teamName ?? null,
    inviterName: r.inviterName ?? null,
    createdAt: new Date(r.createdAt).toISOString(),
    expiresAt: new Date(r.expiresAt).toISOString(),
  }));
}

export async function createInvitation(
  authDb: AuthDb,
  session: SignedInSession,
  input: { email: string; role: MemberRole; teamId?: string; expiresInDays?: number },
): Promise<{ invitation: Invitation; path: string }> {
  if (!hasPermission(session.memberRole, 'inviteMembers')) {
    throw apiError('forbidden', "Your role can't invite people.");
  }
  if (!getAssignableRoles(session.memberRole).includes(input.role)) {
    throw apiError('forbidden', "You can't invite someone with that role.");
  }
  const { db, t } = authDb;
  const { organizationId } = session;
  const email = input.email.trim().toLowerCase();

  const already = await db
    .select({ id: t.member.id })
    .from(t.member)
    .innerJoin(t.user, eq(t.user.id, t.member.userId))
    .where(and(eq(t.member.organizationId, organizationId), eq(t.user.email, email)))
    .limit(1);
  if (already.length > 0) {
    throw apiError('conflict', 'That person is already a member of this organization.');
  }
  const pending = await db
    .select({ id: t.invitation.id })
    .from(t.invitation)
    .where(
      and(
        eq(t.invitation.organizationId, organizationId),
        eq(t.invitation.email, email),
        eq(t.invitation.status, 'pending'),
        gt(t.invitation.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (pending.length > 0) {
    throw apiError(
      'conflict',
      'An invitation for that address is already pending. Revoke it to make a new one.',
    );
  }

  let teamId: string | null = null;
  if (input.teamId) {
    const team = await db
      .select({ id: t.team.id })
      .from(t.team)
      .where(and(eq(t.team.id, input.teamId), eq(t.team.organizationId, organizationId)))
      .limit(1);
    if (team.length === 0) throw apiError('invalid_request', 'No such team in this organization.');
    teamId = input.teamId;
  }

  const id = `inv_${randomBytes(12).toString('hex')}`;
  const { token, tokenHash } = newToken();
  const now = new Date();
  await db.insert(t.invitation).values({
    id,
    tokenHash,
    organizationId,
    email,
    role: input.role,
    teamId,
    status: 'pending',
    expiresAt: new Date(now.getTime() + (input.expiresInDays ?? 7) * DAY_MS),
    createdAt: now,
    inviterId: session.user.id,
  });
  const created = (await listInvitations(authDb, organizationId, 'all', session.memberRole)).find(
    (i) => i.id === id,
  );
  if (!created) throw apiError('internal', 'The invitation was not saved.');
  return { invitation: created, path: invitationPath(token) };
}

/** A new link for a pending invitation; the old one stops working. */
export async function reissueInvitationLink(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<string> {
  const row = await managedPending(authDb, session, id);
  const { db, t } = authDb;
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    throw apiError('conflict', 'This invitation has expired. Invite them again.');
  }
  const { token, tokenHash } = newToken();
  await db.update(t.invitation).set({ tokenHash }).where(eq(t.invitation.id, id));
  return invitationPath(token);
}

/** A pending invitation of this organization the caller may manage (its role is one they could give). */
async function managedPending(authDb: AuthDb, session: SignedInSession, id: string) {
  if (!hasPermission(session.memberRole, 'inviteMembers')) {
    throw apiError('forbidden', "Your role can't manage invitations.");
  }
  const { db, t } = authDb;
  const rows = await db
    .select({
      status: t.invitation.status,
      role: t.invitation.role,
      expiresAt: t.invitation.expiresAt,
    })
    .from(t.invitation)
    .where(and(eq(t.invitation.id, id), eq(t.invitation.organizationId, session.organizationId)))
    .limit(1);
  const row = rows[0];
  if (!row) throw apiError('not_found', 'No such invitation.');
  if (!getAssignableRoles(session.memberRole).includes(toMemberRole(row.role))) {
    throw apiError('forbidden', 'Only an owner can manage an owner invitation.');
  }
  if (row.status !== 'pending') {
    throw apiError('conflict', `This invitation is already ${effectiveStatus(row)}.`);
  }
  return row;
}

/** Cancel the pending invitations addressed to `email` (a person being removed). */
export async function cancelInvitationsTo(
  authDb: AuthDb,
  organizationId: string,
  email: string,
): Promise<number> {
  const { db, t } = authDb;
  const gone = await db
    .update(t.invitation)
    .set({ status: 'canceled' })
    .where(
      and(
        eq(t.invitation.organizationId, organizationId),
        eq(t.invitation.email, email.toLowerCase()),
        eq(t.invitation.status, 'pending'),
      ),
    )
    .returning({ id: t.invitation.id });
  return gone.length;
}

/**
 * Cancel the pending invitations `inviterId` made that their role no longer
 * allows (all of them when `role` is null: they left or were removed).
 */
export async function cancelInvitationsBy(
  authDb: AuthDb,
  organizationId: string,
  inviterId: string,
  role: MemberRole | null,
): Promise<void> {
  const { db, t } = authDb;
  const allowed = role ? getAssignableRoles(role) : [];
  const rows = await db
    .select({ id: t.invitation.id, role: t.invitation.role })
    .from(t.invitation)
    .where(
      and(
        eq(t.invitation.organizationId, organizationId),
        eq(t.invitation.inviterId, inviterId),
        eq(t.invitation.status, 'pending'),
      ),
    );
  for (const r of rows) {
    if (allowed.includes(toMemberRole(r.role))) continue;
    await db.update(t.invitation).set({ status: 'canceled' }).where(eq(t.invitation.id, r.id));
  }
}

export async function revokeInvitation(
  authDb: AuthDb,
  session: SignedInSession,
  id: string,
): Promise<void> {
  await managedPending(authDb, session, id);
  const { db, t } = authDb;
  await db
    .update(t.invitation)
    .set({ status: 'canceled', tokenHash: null })
    .where(eq(t.invitation.id, id));
}

/** A usable invitation, or a 404 that says why not. */
async function usableInvitation(authDb: AuthDb, token: string): Promise<InvitationRow> {
  const { db, t } = authDb;
  const rows = (await db
    .select()
    .from(t.invitation)
    .where(eq(t.invitation.tokenHash, hashToken(token)))
    .limit(1)) as InvitationRow[];
  const row = rows[0];
  if (!row) throw apiError('not_found', "This invitation link doesn't work. Ask for a new one.");
  if (row.status === 'accepted') {
    throw apiError('not_found', 'This invitation was already used. Sign in instead.');
  }
  if (row.status !== 'pending') {
    throw apiError('not_found', 'This invitation was revoked. Ask for a new one.');
  }
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    throw apiError('not_found', 'This invitation has expired. Ask for a new one.');
  }
  return row;
}

async function userByEmail(authDb: AuthDb, email: string) {
  const { db, t } = authDb;
  const rows = await db
    .select({ id: t.user.id })
    .from(t.user)
    .where(eq(t.user.email, email.toLowerCase()))
    .limit(1);
  return rows[0] ?? null;
}

export async function previewInvitation(authDb: AuthDb, token: string): Promise<InvitationPreview> {
  const row = await usableInvitation(authDb, token);
  const { db, t } = authDb;
  const [org, team, inviter, account] = await Promise.all([
    db
      .select({ name: t.organization.name })
      .from(t.organization)
      .where(eq(t.organization.id, row.organizationId))
      .limit(1),
    row.teamId
      ? db.select({ name: t.team.name }).from(t.team).where(eq(t.team.id, row.teamId)).limit(1)
      : Promise.resolve([]),
    db.select({ name: t.user.name }).from(t.user).where(eq(t.user.id, row.inviterId)).limit(1),
    userByEmail(authDb, row.email),
  ]);
  return {
    email: row.email,
    role: toMemberRole(row.role),
    organizationName: org[0]?.name ?? 'this hub',
    teamName: team[0]?.name ?? null,
    inviterName: inviter[0]?.name ?? null,
    expiresAt: new Date(row.expiresAt).toISOString(),
    accountExists: account !== null,
  };
}

/**
 * Mark the invitation used and make the user a member. The claim is an UPDATE
 * that matches only while the invitation is pending, so two clicks in flight
 * cannot both join.
 */
async function claim(
  authDb: AuthDb,
  row: InvitationRow,
  userId: string,
): Promise<{ organizationId: string; role: MemberRole }> {
  const { db, t } = authDb;
  // An invitation is only as good as its inviter's standing now: someone
  // removed or demoted since must not get back in through a link they made.
  const inviter = await db
    .select({ role: t.member.role })
    .from(t.member)
    .where(and(eq(t.member.userId, row.inviterId), eq(t.member.organizationId, row.organizationId)))
    .limit(1);
  const inviterRole = inviter[0] ? toMemberRole(inviter[0].role) : null;
  if (!inviterRole || !getAssignableRoles(inviterRole).includes(toMemberRole(row.role))) {
    throw apiError('not_found', 'This invitation is no longer valid. Ask for a new one.');
  }
  const claimed = await db
    .update(t.invitation)
    .set({ status: 'accepted', tokenHash: null })
    .where(
      and(
        eq(t.invitation.id, row.id),
        eq(t.invitation.status, 'pending'),
        gt(t.invitation.expiresAt, new Date()),
      ),
    )
    .returning({ id: t.invitation.id });
  if (claimed.length === 0) {
    throw apiError('conflict', 'This invitation was used or revoked a moment ago.');
  }
  const role = toMemberRole(row.role);
  const existing = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(and(eq(t.member.userId, userId), eq(t.member.organizationId, row.organizationId)))
    .limit(1);
  if (existing.length === 0) {
    await db.insert(t.member).values({
      id: `member_${randomBytes(12).toString('hex')}`,
      organizationId: row.organizationId,
      userId,
      role,
      createdAt: new Date(),
    });
  }
  let teamId = row.teamId;
  if (!teamId) {
    const fallback = await db
      .select({ id: t.team.id })
      .from(t.team)
      .where(and(eq(t.team.id, DEFAULT_TEAM_ID), eq(t.team.organizationId, row.organizationId)))
      .limit(1);
    teamId = fallback[0]?.id ?? null;
  }
  if (teamId) await addToTeam(authDb, teamId, userId);
  // A new invitation is how a removed person comes back: an owner's explicit act.
  // An unfinished removal of theirs is over: its retries must not reach them.
  await db.update(t.user).set({ deactivatedAt: null }).where(eq(t.user.id, userId));
  await globalThis.__AGENTBOX_HUB_BACKEND?.supersedeRemoval(userId).catch(() => undefined);
  return { organizationId: row.organizationId, role };
}

/**
 * Join with an existing account: a signed-in session of the invited address,
 * or, signed out, that account's password. The second is how someone who was
 * removed comes back: with no membership they cannot get a session at all.
 */
export async function acceptInvitation(
  authDb: AuthDb,
  token: string,
  who: { user: { id: string; email: string } } | { password: string },
): Promise<{ organizationId: string; role: MemberRole }> {
  const row = await usableInvitation(authDb, token);
  if ('user' in who) {
    if (row.email.toLowerCase() !== who.user.email.toLowerCase()) {
      throw apiError(
        'forbidden',
        `This invitation is for ${row.email}. Sign out and open the link again.`,
      );
    }
    return claim(authDb, row, who.user.id);
  }
  const { db, t } = authDb;
  const rows = await db
    .select({ userId: t.user.id, hash: t.account.password })
    .from(t.user)
    .innerJoin(
      t.account,
      and(eq(t.account.userId, t.user.id), eq(t.account.providerId, 'credential')),
    )
    .where(eq(t.user.email, row.email.toLowerCase()))
    .limit(1);
  const account = rows[0];
  const { getAuth } = await import('@/lib/auth');
  const ctx = await (await getAuth()).$context;
  // Budgeted per invitation: the token is the only thing a guesser holds.
  const ok = await budgeted(
    authDb,
    `invitation-accept:${row.id}`,
    async () =>
      account?.hash != null &&
      (await ctx.password.verify({ hash: account.hash, password: who.password })),
  );
  if (!account || !ok) throw apiError('unauthorized', "That password isn't right.");
  return claim(authDb, row, account.userId);
}

/**
 * Create the invited address an account with the name and password the
 * invitee chose, and join it. The same three writes better-auth's sign-up
 * makes (hash, user, credential account), which stays off for everyone else.
 */
export async function registerFromInvitation(
  authDb: AuthDb,
  input: { token: string; name: string; password: string },
): Promise<{ email: string }> {
  const row = await usableInvitation(authDb, input.token);
  if (await userByEmail(authDb, row.email)) {
    throw apiError('conflict', 'This address already has an account. Sign in to accept.');
  }
  const { getAuth } = await import('@/lib/auth');
  const ctx = await (await getAuth()).$context;
  const hash = await ctx.password.hash(input.password);
  let user: { id: string };
  try {
    user = await ctx.internalAdapter.createUser(
      { email: row.email.toLowerCase(), name: input.name, emailVerified: true },
      { method: 'invitation' },
    );
  } catch {
    // Two registrations racing on one link: the unique email decides.
    if (await userByEmail(authDb, row.email)) {
      throw apiError('conflict', 'This address already has an account. Sign in to accept.');
    }
    throw apiError('internal', 'The account was not created. Try again.');
  }
  try {
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: hash,
    });
    await claim(authDb, row, user.id);
  } catch (e) {
    const { db, t } = authDb;
    await db.delete(t.account).where(eq(t.account.userId, user.id));
    await db.delete(t.user).where(eq(t.user.id, user.id));
    throw e;
  }
  return { email: row.email };
}
