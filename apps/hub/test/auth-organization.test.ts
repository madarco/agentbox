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

describe('organization endpoints', () => {
  // The hub's own procedures (app/(iam)/lib) are the only way to change the
  // organization: they end a removed member's sessions, cancel their
  // invitations and re-check the inviter, which better-auth's endpoints do not.
  it('refuse every browser call, the owner included', async () => {
    for (const [as, path, body] of [
      ['owner', '/organization/update-member-role', { memberId: memberIds.member, role: 'admin' }],
      ['owner', '/organization/remove-member', { memberIdOrEmail: memberIds.admin }],
      ['owner', '/organization/invite-member', { email: 'x@example.com', role: 'owner' }],
      ['admin', '/organization/cancel-invitation', { invitationId: 'x' }],
      ['member', '/organization/accept-invitation', { invitationId: 'x' }],
      ['owner', '/organization/update', { data: { requireTwoFactor: true } }],
      ['owner', '/organization/delete', { organizationId: ORG }],
      ['member', '/organization/create-team', { name: 'nope' }],
    ] as const) {
      expect(await call(as, path, body), path).toBe(403);
    }
    const { db, t } = await getAuthDb();
    expect(await db.select().from(t.member)).toHaveLength(3);
    expect(await db.select().from(t.organization)).toHaveLength(1);
  });

  it('still enforce the hub roles when the server calls them', async () => {
    const auth = await getAuth();
    await expect(
      auth.api.updateMemberRole({
        headers: new Headers({ cookie: cookies.admin! }),
        body: { memberId: memberIds.member!, role: 'admin' },
      }),
    ).rejects.toThrow();
    const { db, t } = await getAuthDb();
    expect(
      (await db.select().from(t.member).where(eq(t.member.id, memberIds.member!)))[0]!.role,
    ).toBe('member');
  });
});
