import { beforeAll, describe, expect, it } from 'vitest';

// better-auth's own `/api/auth/organization/*` endpoints are reachable through
// the catch-all, so they must follow the hub's roles (lib/permissions.ts), not
// better-auth's defaults: an admin changes no role and never touches an owner,
// a member manages nothing, nobody deletes the organization.

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-organization-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { teamMembershipKey } = await import('../lib/auth-tenant');
const { eq } = await import('drizzle-orm');

const ORG = 'org_default';
const TEAM = 'team_default';
const cookies: Record<string, string> = {};
const memberIds: Record<string, string> = {};

async function addUser(email: string, role: 'admin' | 'member'): Promise<string> {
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
    password: await ctx.password.hash(`${role}-password-123`),
  });
  const { db, t } = await getAuthDb();
  await db
    .insert(t.member)
    .values({ id: `m-${role}`, organizationId: ORG, userId: user.id, role, createdAt: new Date() });
  await db.insert(t.teamMember).values({
    id: `tm-${role}`,
    teamId: TEAM,
    userId: user.id,
    membershipKey: teamMembershipKey(TEAM, user.id),
    createdAt: new Date(),
  });
  return user.id;
}

async function signIn(email: string, password: string): Promise<string> {
  const auth = await getAuth();
  const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true });
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

async function call(as: string, path: string, body: unknown): Promise<number> {
  const auth = await getAuth();
  const res = await auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method: 'POST',
      headers: {
        cookie: cookies[as]!,
        origin: 'http://localhost:3000',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
  return res.status;
}

beforeAll(async () => {
  await ensureAuthReady();
  await addUser('admin@example.com', 'admin');
  await addUser('member@example.com', 'member');
  cookies.owner = await signIn('owner@example.com', 'owner-password-123');
  cookies.admin = await signIn('admin@example.com', 'admin-password-123');
  cookies.member = await signIn('member@example.com', 'member-password-123');
  const { db, t } = await getAuthDb();
  for (const r of await db.select().from(t.member)) memberIds[r.role] = r.id;
});

describe('organization endpoints follow the hub roles', () => {
  it('an admin cannot change a role, or remove or demote an owner', async () => {
    expect(
      await call('admin', '/organization/update-member-role', {
        memberId: memberIds.member,
        role: 'admin',
      }),
    ).toBe(403);
    expect(
      await call('admin', '/organization/update-member-role', {
        memberId: memberIds.owner,
        role: 'member',
      }),
    ).toBe(403);
    expect(
      await call('admin', '/organization/remove-member', { memberIdOrEmail: memberIds.owner }),
    ).toBeGreaterThanOrEqual(400);
    const { db, t } = await getAuthDb();
    expect(await db.select().from(t.member).where(eq(t.member.id, memberIds.owner!))).toHaveLength(
      1,
    );
  });

  it('a member cannot invite or create a team', async () => {
    expect(
      await call('member', '/organization/invite-member', {
        email: 'x@example.com',
        role: 'member',
      }),
    ).toBe(403);
    expect(await call('member', '/organization/create-team', { name: 'nope' })).toBe(403);
  });

  it('nobody deletes the organization, not even its owner', async () => {
    expect(await call('owner', '/organization/delete', { organizationId: ORG })).not.toBe(200);
    const { db, t } = await getAuthDb();
    expect(await db.select().from(t.organization)).toHaveLength(1);
  });

  it('the owner changes a role, and a removal lowers the team count', async () => {
    expect(
      await call('owner', '/organization/update-member-role', {
        memberId: memberIds.member,
        role: 'admin',
      }),
    ).toBe(200);
    expect(
      await call('owner', '/organization/update-member-role', {
        memberId: memberIds.member,
        role: 'member',
      }),
    ).toBe(200);
    const { db, t } = await getAuthDb();
    await ensureAuthReady(); // recount after the direct inserts above
    const before = (await db.select().from(t.team).where(eq(t.team.id, TEAM)))[0]!.memberCount;
    const memberUser = (
      await db.select().from(t.member).where(eq(t.member.id, memberIds.member))
    )[0]!.userId;
    expect(
      await call('owner', '/organization/remove-team-member', { teamId: TEAM, userId: memberUser }),
    ).toBe(200);
    const after = (await db.select().from(t.team).where(eq(t.team.id, TEAM)))[0]!.memberCount;
    expect(after).toBe(before - 1);
  });
});
