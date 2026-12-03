// A device belongs to the person who approved it, acts with that person's
// current role, and stops working the moment they leave the organization.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_SCOPE } from '@agentbox/core';
import {
  createDeviceService,
  createMemoryDeviceRepo,
  type DeviceApprover,
  type DeviceService,
} from '../app/(devices)/lib/devices';
import { openSqliteDeviceRepo } from '../lib/devices-sqlite';

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-device-owners-0123456789';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const ID_A = '0123456789abcdef0123456789abcdef';
const ID_B = 'fedcba9876543210fedcba9876543210';
const ORG = DEFAULT_TENANT_SCOPE.organizationId;

function enroll(svc: DeviceService, id: string, owner: DeviceApprover | null): string {
  const started = svc.startCode({ deviceId: id, label: id.slice(0, 4) });
  if (!started.ok) throw new Error(started.message);
  const approved = svc.approve(started.userCode, DEFAULT_TENANT_SCOPE, owner);
  if (!approved.ok) throw new Error(approved.error);
  const claimed = svc.claim(started.deviceCode);
  if (claimed.status !== 'approved') throw new Error(claimed.status);
  return claimed.token;
}

describe('device service', () => {
  it('stamps the approver as the owner and acts with their role', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const token = enroll(svc, ID_A, { userId: 'u_b', role: 'member' });
    const d = svc.verifyToken(token);
    expect(d).toMatchObject({ id: ID_A, userId: 'u_b' });
    expect(svc.roleOf(d!)).toBe('member');
    // Promoted: the next request carries the new role.
    svc.setOwnerRole('u_b', ORG, 'admin');
    expect(svc.roleOf(svc.verifyToken(token)!)).toBe('admin');
  });

  it('refuses a device whose owner is no longer a member', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const token = enroll(svc, ID_A, { userId: 'u_b', role: 'member' });
    svc.setOwnerRole('u_b', ORG, null);
    expect(svc.verifyToken(token)).toBeNull();
    // Unknown to a fresh role table (a restart before the reload): refused too.
    svc.replaceOwnerRoles([], svc.ownerRolesGeneration());
    svc.setOwnerRole('u_b', ORG, 'member');
    expect(svc.verifyToken(token)).not.toBeNull();
    svc.replaceOwnerRoles([], svc.ownerRolesGeneration());
    expect(svc.verifyToken(token)).toBeNull();
  });

  it('keeps a device with no owner working as an admin', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const token = enroll(svc, ID_A, null);
    const d = svc.verifyToken(token);
    expect(d?.userId).toBeNull();
    expect(svc.roleOf(d!)).toBe('admin');
  });

  it('drops a reload that a recorded change overtook', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const token = enroll(svc, ID_A, { userId: 'u_b', role: 'admin' });
    const seen = svc.ownerRolesGeneration();
    // The demotion lands while the reload's query is in flight with the old role.
    svc.setOwnerRole('u_b', ORG, 'member');
    expect(
      svc.replaceOwnerRoles([{ userId: 'u_b', organizationId: ORG, role: 'admin' }], seen),
    ).toBe(false);
    expect(svc.roleOf(svc.verifyToken(token)!)).toBe('member');
  });

  it('refuses to enroll a computer another person holds until it is revoked', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    enroll(svc, ID_A, { userId: 'u_a', role: 'owner' });
    const c = svc.startCode({ deviceId: ID_A, label: 'stolen' });
    if (!c.ok) throw new Error('start');
    const refused = svc.approve(c.userCode, DEFAULT_TENANT_SCOPE, {
      userId: 'u_b',
      role: 'member',
    });
    expect(refused).toMatchObject({ ok: false, code: 'conflict' });
    // Its own person re-enrolls freely.
    expect(svc.approve(c.userCode, DEFAULT_TENANT_SCOPE, { userId: 'u_a', role: 'owner' }).ok).toBe(
      true,
    );
    expect(svc.claim(c.deviceCode).status).toBe('approved');
    // Revoked, it can change hands.
    svc.revoke(ID_A);
    const token = enroll(svc, ID_A, { userId: 'u_b', role: 'member' });
    expect(svc.verifyToken(token)?.userId).toBe('u_b');
  });

  it('refuses the poll when another person enrolled the computer in between', () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const c = svc.startCode({ deviceId: ID_A, label: 'a', sourceIp: '10.0.0.1' });
    if (!c.ok) throw new Error('start');
    svc.approve(c.userCode, DEFAULT_TENANT_SCOPE, { userId: 'u_b', role: 'member' });
    enroll(svc, ID_A, { userId: 'u_a', role: 'owner' });
    expect(svc.claim(c.deviceCode)).toEqual({ status: 'access_denied' });
  });

  it("revokes all of one person's devices and closes their streams", () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const a = enroll(svc, ID_A, { userId: 'u_a', role: 'owner' });
    const b = enroll(svc, ID_B, { userId: 'u_b', role: 'member' });
    const closed: string[] = [];
    svc.onRevoked((id) => closed.push(id));
    expect(svc.revokeUser('u_b', ORG)).toEqual([ID_B]);
    expect(closed).toEqual([ID_B]);
    expect(svc.verifyToken(b)).toBeNull();
    expect(svc.verifyToken(a)).not.toBeNull();
    expect(svc.revokeUser('u_b', ORG)).toEqual([]);
  });
});

describe('sqlite devices', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'devices-owner-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps the owner across a restart and assigns old devices once', async () => {
    const path = join(dir, 'devices.db');
    const repo = await openSqliteDeviceRepo(path);
    repo.enroll({
      id: ID_A,
      label: 'old',
      tokenHash: 'h1',
      now: 1,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: null,
    });
    repo.enroll({
      id: ID_B,
      label: 'new',
      tokenHash: 'h2',
      now: 2,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: 'u_b',
    });
    // A device of an organization with no owner to give it keeps none.
    repo.enroll({
      id: 'dddddddddddddddd',
      label: 'elsewhere',
      tokenHash: 'h5',
      now: 2,
      tenant: { organizationId: 'org_other', teamId: null },
      userId: null,
    });
    const first = new Map([[ORG, { userId: 'u_first', unconfirmed: true }]]);
    expect(repo.backfillOwners(first)).toBe(1);
    expect(repo.get('dddddddddddddddd')?.userId).toBeNull();
    // Not done until every organization got its owner.
    expect(
      repo.backfillOwners(new Map([['org_other', { userId: 'u_other', unconfirmed: false }]])),
    ).toBe(1);
    expect(repo.get('dddddddddddddddd')?.userId).toBe('u_other');
    const again = await openSqliteDeviceRepo(path);
    expect(again.get(ID_A)).toMatchObject({ userId: 'u_first', ownerUnconfirmed: true });
    expect(again.get(ID_B)).toMatchObject({ userId: 'u_b', ownerUnconfirmed: false });
    // Once per database: a device enrolled later without an owner stays so.
    again.enroll({
      id: 'cccccccccccccccc',
      label: 'x',
      tokenHash: 'h3',
      now: 3,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: null,
    });
    expect(again.backfillOwners(first)).toBeNull();
    expect(again.get('cccccccccccccccc')?.userId).toBeNull();
    expect(again.confirmOwner(ID_A)).toBe(true);
    expect(again.get(ID_A)?.ownerUnconfirmed).toBe(false);
    // A re-enroll is a fresh approval: the new owner, confirmed.
    again.enroll({
      id: ID_A,
      label: 'old',
      tokenHash: 'h4',
      now: 4,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: 'u_b',
    });
    expect(again.get(ID_A)).toMatchObject({ userId: 'u_b', revokedAt: null });
  });
});

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { teamMembershipKey } = await import('../lib/auth-tenant');
const { removeMember, updateMemberRole, leaveOrganization } =
  await import('../app/(iam)/lib/members');
const { firstOwner, prepareDeviceOwners, reloadOwnerRoles } =
  await import('../app/(devices)/lib/device-owners');
const { eq } = await import('drizzle-orm');

describe('membership changes reach the devices', () => {
  const users: Record<string, string> = {};
  let ownerSession: Parameters<typeof removeMember>[1];

  async function addUser(email: string, role: 'admin' | 'member' | 'owner'): Promise<string> {
    const auth = await getAuth();
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email, name: email.split('@')[0]!, emailVerified: false },
      { method: 'admin' },
    );
    const { db, t } = await getAuthDb();
    await db.insert(t.member).values({
      id: `m-${user.id}`,
      organizationId: ORG,
      userId: user.id,
      role,
      createdAt: new Date(Date.now() + 1000),
    });
    await db.insert(t.teamMember).values({
      id: `tm-${user.id}`,
      teamId: DEFAULT_TENANT_SCOPE.teamId!,
      userId: user.id,
      membershipKey: teamMembershipKey(DEFAULT_TENANT_SCOPE.teamId!, user.id),
      createdAt: new Date(),
    });
    await ctx.internalAdapter.createSession(user.id);
    return user.id;
  }

  async function sessionsOf(userId: string): Promise<number> {
    const { db, t } = await getAuthDb();
    return (await db.select().from(t.session).where(eq(t.session.userId, userId))).length;
  }

  beforeAll(async () => {
    await ensureAuthReady();
    const { db, t } = await getAuthDb();
    const owner = (await db.select().from(t.user).where(eq(t.user.email, 'owner@example.com')))[0]!;
    users.owner = owner.id;
    users.b = await addUser('b@example.com', 'member');
    users.c = await addUser('c@example.com', 'admin');
    ownerSession = {
      user: { id: owner.id, name: 'owner', email: 'owner@example.com' },
      organizationId: ORG,
      memberRole: 'owner',
      teamIds: [],
      teamId: null,
    } as unknown as typeof ownerSession;
  });
  afterAll(() => {
    delete globalThis.__AGENTBOX_HUB_DEVICES;
  });

  async function memberIdOf(userId: string): Promise<string> {
    const { db, t } = await getAuthDb();
    return (await db.select().from(t.member).where(eq(t.member.userId, userId)))[0]!.id;
  }

  it('gives devices enrolled before owners to the first owner, then loads every role', async () => {
    const repo = createMemoryDeviceRepo();
    repo.enroll({
      id: ID_A,
      label: 'old',
      tokenHash: 'x',
      now: 1,
      tenant: DEFAULT_TENANT_SCOPE,
      userId: null,
    });
    const svc = createDeviceService({ repo });
    expect(await firstOwner(await getAuthDb())).toEqual({ userId: users.owner, owners: 1 });
    await prepareDeviceOwners(svc, repo, await getAuthDb(), () => {});
    const d = repo.get(ID_A)!;
    expect(d).toMatchObject({ userId: users.owner, ownerUnconfirmed: false });
    expect(svc.roleOf(d)).toBe('owner');
    expect(svc.roleOf({ ...d, userId: users.b! })).toBe('member');
  });

  it('demoting an admin gives their device the member role on its next call', async () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    globalThis.__AGENTBOX_HUB_DEVICES = svc;
    const token = enroll(svc, ID_A, { userId: users.c!, role: 'admin' });
    await updateMemberRole(await getAuthDb(), ownerSession, await memberIdOf(users.c!), 'member');
    expect(svc.roleOf(svc.verifyToken(token)!)).toBe('member');
  });

  it('removing a member revokes their devices before their sessions end', async () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    globalThis.__AGENTBOX_HUB_DEVICES = svc;
    const mine = enroll(svc, ID_A, { userId: users.owner!, role: 'owner' });
    const theirs = enroll(svc, ID_B, { userId: users.b!, role: 'member' });
    expect(await sessionsOf(users.b!)).toBeGreaterThan(0);
    const sessionsAtRevoke: number[] = [];
    svc.onRevoked(() => {
      void sessionsOf(users.b!).then((n) => sessionsAtRevoke.push(n));
    });
    await removeMember(await getAuthDb(), ownerSession, await memberIdOf(users.b!));
    expect(svc.verifyToken(theirs)).toBeNull();
    expect(svc.list().find((d) => d.id === ID_B)?.revokedAt).not.toBeNull();
    expect(svc.verifyToken(mine)).not.toBeNull();
    expect(await sessionsOf(users.b!)).toBe(0);
    // The listener ran while the sessions still existed.
    expect(sessionsAtRevoke[0]).toBeGreaterThan(0);
  });

  it('the periodic reload revokes a device whose owner left by another path', async () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    const closed: string[] = [];
    svc.onRevoked((id) => closed.push(id));
    const token = enroll(svc, ID_A, { userId: 'u_gone', role: 'member' });
    const mine = enroll(svc, ID_B, { userId: users.owner!, role: 'owner' });
    await reloadOwnerRoles(svc, await getAuthDb());
    expect(closed).toEqual([ID_A]);
    expect(svc.verifyToken(token)).toBeNull();
    // Back as a member later, the old token stays dead.
    svc.setOwnerRole('u_gone', ORG, 'member');
    expect(svc.verifyToken(token)).toBeNull();
    expect(svc.verifyToken(mine)).not.toBeNull();
  });

  it('leaving does the same', async () => {
    const svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    globalThis.__AGENTBOX_HUB_DEVICES = svc;
    const token = enroll(svc, ID_B, { userId: users.c!, role: 'member' });
    const { db, t } = await getAuthDb();
    const c = (await db.select().from(t.user).where(eq(t.user.id, users.c!)))[0]!;
    await leaveOrganization(await getAuthDb(), {
      user: { id: c.id, name: c.name, email: c.email },
      organizationId: ORG,
      memberRole: 'member',
      teamIds: [],
      teamId: null,
    } as unknown as typeof ownerSession);
    expect(svc.verifyToken(token)).toBeNull();
  });
});

const { dispatchDevices } = await import('./_devices-dispatch');

describe('the devices procedures with users', () => {
  let svc: DeviceService;
  let d: string;

  const call = (
    userId: string,
    role: 'owner' | 'admin' | 'member',
    method: string,
    path: string,
    body?: unknown,
  ) =>
    dispatchDevices(
      new Request(`http://hub.test/api/v1${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-agentbox-actor': 'session',
          'x-agentbox-organization': ORG,
          'x-agentbox-role': role,
          'x-agentbox-user': userId,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  beforeAll(async () => {
    await ensureAuthReady();
    svc = createDeviceService({ repo: createMemoryDeviceRepo() });
    globalThis.__AGENTBOX_HUB_DEVICES = svc;
    const auth = await getAuth();
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser(
      { email: 'd@example.com', name: 'Dana', emailVerified: false },
      { method: 'admin' },
    );
    d = user.id;
    const { db, t } = await getAuthDb();
    await db.insert(t.member).values({
      id: `m-${d}`,
      organizationId: ORG,
      userId: d,
      role: 'member',
      createdAt: new Date(),
    });
  });
  afterAll(() => {
    delete globalThis.__AGENTBOX_HUB_DEVICES;
  });

  it('shows a member the waiting computers but not their codes', async () => {
    const c = svc.startCode({ deviceId: ID_B, label: 'someone', sourceIp: '10.1.1.1' });
    if (!c.ok) throw new Error('start');
    const asMember = (await (await call(d, 'member', 'GET', '/devices/pending')).json()) as {
      pending: { userCode: string; label: string }[];
    };
    expect(asMember.pending.map((p) => [p.label, p.userCode])).toEqual([['someone', '']]);
    const asOwner = (await (await call('u_other', 'owner', 'GET', '/devices/pending')).json()) as {
      pending: { userCode: string }[];
    };
    expect(asOwner.pending[0]?.userCode).toBe(c.userCode);
    svc.clearPending();
  });

  it('a member approves a code for themselves, and the list names them', async () => {
    const c = svc.startCode({ deviceId: ID_A, label: 'dana-pc' });
    if (!c.ok) throw new Error('start');
    const res = await call(d, 'member', 'POST', '/devices/approve', { userCode: c.userCode });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { device: unknown }).device).toMatchObject({
      userId: d,
      user: { id: d, name: 'Dana' },
    });
    expect(svc.claim(c.deviceCode).status).toBe('approved');
    const list = (await (await call(d, 'member', 'GET', '/devices')).json()) as {
      devices: { id: string; user?: { name: string } }[];
    };
    expect(list.devices.find((x) => x.id === ID_A)?.user?.name).toBe('Dana');
  });

  it("a member revokes their own device and not someone else's; an owner any", async () => {
    enroll(svc, ID_B, { userId: 'u_other', role: 'owner' });
    // Someone else's device answers like an unknown one.
    expect((await call(d, 'member', 'POST', `/devices/${ID_B}/revoke`)).status).toBe(404);
    expect((await call(d, 'member', 'PATCH', `/devices/${ID_B}`, { label: 'x' })).status).toBe(404);
    expect((await call(d, 'member', 'POST', `/devices/${ID_A}/revoke`)).status).toBe(200);
    expect((await call('u_other', 'owner', 'POST', `/devices/${ID_B}/revoke`)).status).toBe(200);
    // Clearing every code and confirming owners stay an owner's.
    expect((await call(d, 'member', 'DELETE', '/devices/pending')).status).toBe(403);
    expect((await call(d, 'member', 'POST', `/devices/${ID_B}/confirm-owner`)).status).toBe(403);
    expect((await call('u_other', 'owner', 'POST', `/devices/${ID_B}/confirm-owner`)).status).toBe(
      200,
    );
  });

  it('refuses a member who owes the two-step rule', async () => {
    const { db, t } = await getAuthDb();
    await db
      .update(t.organization)
      .set({ requireTwoFactor: true })
      .where(eq(t.organization.id, ORG));
    try {
      const c = svc.startCode({ deviceId: ID_A, label: 'dana-pc', sourceIp: '10.0.0.9' });
      if (!c.ok) throw new Error('start');
      const res = await call(d, 'member', 'POST', '/devices/approve', { userCode: c.userCode });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('two-step');
    } finally {
      await db
        .update(t.organization)
        .set({ requireTwoFactor: false })
        .where(eq(t.organization.id, ORG));
    }
  });
});
