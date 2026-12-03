import { beforeAll, describe, expect, it } from 'vitest';

// `/api/auth/hub-scope` is what the gate stamps a session's organization and
// role from. The session may come from the 5-minute cookie cache; the
// membership must not, or a removed member keeps access until it lapses.

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-hub-scope-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { teamMembershipKey } = await import('../lib/auth-tenant');
const { eq } = await import('drizzle-orm');

const ORG = 'org_default';
const TEAM = 'team_default';

async function addUser(email: string, role: 'admin' | 'member'): Promise<void> {
  const auth = await getAuth();
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser(
    { email, name: email.split('@')[0]!, emailVerified: false },
    { method: 'admin' },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: 'credential',
    accountId: user.id,
    password: await ctx.password.hash('user-password-123'),
  });
  const { db, t } = await getAuthDb();
  await db.insert(t.member).values({
    id: `m-${email}`,
    organizationId: ORG,
    userId: user.id,
    role,
    createdAt: new Date(),
  });
  await db.insert(t.teamMember).values({
    id: `tm-${email}`,
    teamId: TEAM,
    userId: user.id,
    membershipKey: teamMembershipKey(TEAM, user.id),
    createdAt: new Date(),
  });
}

async function signIn(email: string, password: string): Promise<string> {
  const auth = await getAuth();
  const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

async function scope(cookie: string): Promise<{ status: number; body: unknown }> {
  const auth = await getAuth();
  const res = await auth.handler(
    new Request('http://localhost:3000/api/auth/hub-scope', { headers: { cookie } }),
  );
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

const cookies: Record<string, string> = {};

beforeAll(async () => {
  await ensureAuthReady();
  await addUser('admin@example.com', 'admin');
  await addUser('member@example.com', 'member');
  cookies.owner = await signIn('owner@example.com', 'owner-password-123');
  cookies.admin = await signIn('admin@example.com', 'user-password-123');
  cookies.member = await signIn('member@example.com', 'user-password-123');
});

describe('/api/auth/hub-scope', () => {
  it('answers the user, organization, team and role of each user', async () => {
    const auth = await getAuth();
    const idOf = async (cookie: string): Promise<string> =>
      (await auth.api.getSession({ headers: new Headers({ cookie }) }))!.user.id;
    expect(await scope(cookies.owner!)).toEqual({
      status: 200,
      body: {
        userId: await idOf(cookies.owner!),
        organizationId: ORG,
        teamId: TEAM,
        role: 'owner',
        twoFactorOwed: false,
      },
    });
    const admin = await idOf(cookies.admin!);
    const member = await idOf(cookies.member!);
    expect(admin).not.toBe(member);
    expect((await scope(cookies.admin!)).body).toMatchObject({ role: 'admin', userId: admin });
    expect((await scope(cookies.member!)).body).toMatchObject({ role: 'member', userId: member });
  });

  it('says when the organization requires a second factor the user lacks, at once', async () => {
    const { db, t } = await getAuthDb();
    await db
      .update(t.organization)
      .set({ requireTwoFactor: true })
      .where(eq(t.organization.id, ORG));
    try {
      expect((await scope(cookies.owner!)).body).toMatchObject({ twoFactorOwed: true });
    } finally {
      await db
        .update(t.organization)
        .set({ requireTwoFactor: false })
        .where(eq(t.organization.id, ORG));
    }
    expect((await scope(cookies.owner!)).body).toMatchObject({ twoFactorOwed: false });
  });

  it('refuses a caller with no session', async () => {
    expect((await scope('')).status).toBe(401);
  });

  it('sees a demotion and a removal on the next call, inside the cookie cache', async () => {
    const { db, t } = await getAuthDb();
    await db.update(t.member).set({ role: 'member' }).where(eq(t.member.id, 'm-admin@example.com'));
    expect((await scope(cookies.admin!)).body).toMatchObject({ role: 'member' });

    await db.delete(t.member).where(eq(t.member.id, 'm-member@example.com'));
    expect(await scope(cookies.member!)).toEqual({ status: 200, body: null });
  });
});
