// Removing a person end to end (multi-user D5): their access ends at once,
// their subscriptions go, their boxes are stopped and left unassigned, and a
// box the provider cannot reach is retried by a second run (here after a
// restart of the job's backend) that finishes it. Leaving does the same.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TENANT_SCOPE, type AccountsFile, type BoxRecord } from '@agentbox/core';
import { createDeviceService, createMemoryDeviceRepo } from '../app/(devices)/lib/devices';

process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = 'test-secret-for-removal-0123456789abcdef';
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'owner@example.com';
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'owner-password-123';

const ORG = DEFAULT_TENANT_SCOPE.organizationId;

const { ensureAuthReady, getAuth } = await import('../lib/auth');
const { getAuthDb } = await import('../lib/db/index');
const { ensureDefaultTenant, teamMembershipKey } = await import('../lib/auth-tenant');
const { assertMaySignIn } = await import('../lib/auth-guards');
const { acceptInvitation, createInvitation } = await import('../app/(iam)/lib/invitations');
const { createRemovalBackend, fileRemovalStore, RemovalConflictError } =
  await import('../app/(iam)/lib/removal');
const { accessRemovalStep } = await import('../app/(iam)/lib/removal-access');
const { subscriptionsRemovalStep } =
  await import('../app/(subscriptions)/lib/subscription-removal');
const { boxLoginsRemovalStep, boxesRemovalStep, clearPendingLogins } =
  await import('../app/(boxes)/lib/box-removal');
const { githubRemovalStep } = await import('../app/(user)/lib/github-removal');
const { managersRemovalStep } = await import('../app/(workspaces)/lib/manager-removal');
const { eq } = await import('drizzle-orm');

/** A small world of boxes and accounts, and a provider that can be made to fail. */
function world() {
  const state = {
    accounts: { version: 1, accounts: [] } as AccountsFile,
    removedAccounts: [] as string[],
    boxes: new Map<
      string,
      {
        id: string;
        name: string;
        ownerUserId?: string;
        provider: 'docker' | 'e2b';
        running: boolean;
        agents: string[];
        accounts: Record<string, string>;
        login: boolean;
      }
    >(),
    marks: new Map<string, string[]>(),
    failStop: new Set<string>(),
    custody: new Set<string>(),
  };
  const record = (id: string) => {
    const b = state.boxes.get(id);
    return b
      ? ({ id: b.id, name: b.name, provider: b.provider } as unknown as BoxRecord)
      : undefined;
  };
  const clearLogin = async (_p: unknown, r: BoxRecord) => {
    const b = state.boxes.get(r.id)!;
    if (b.provider === 'docker') {
      b.login = false;
      return 'cleared' as const;
    }
    if (!b.running) return 'not-running' as const;
    b.login = false;
    return 'cleared' as const;
  };
  const marks = {
    of: async (id: string) => state.marks.get(id) ?? [],
    add: async (id: string, agent: string) => {
      state.marks.set(id, [...new Set([...(state.marks.get(id) ?? []), agent])]);
    },
    drop: async (id: string, agent: string) => {
      const left = (state.marks.get(id) ?? []).filter((a) => a !== agent);
      if (left.length) state.marks.set(id, left);
      else state.marks.delete(id);
    },
  };
  const boxDeps = {
    boxes: async () =>
      [...state.boxes.values()].map((b) => ({
        id: b.id,
        name: b.name,
        ...(b.ownerUserId ? { ownerUserId: b.ownerUserId } : {}),
        agents: b.agents,
        accounts: b.accounts,
      })),
    accounts: async () => state.accounts,
    record: async (id: string) => record(id),
    provider: async () => ({}) as never,
    clearLogin,
    start: async (id: string) => {
      state.boxes.get(id)!.running = true;
      return { ok: true };
    },
    stop: async (id: string) => {
      if (state.failStop.has(id)) return { ok: false, error: 'e2b: sandbox not reachable' };
      state.boxes.get(id)!.running = false;
      return { ok: true };
    },
    probe: async (r: BoxRecord) => (state.boxes.get(r.id)!.running ? 'running' : 'stopped'),
    clearOwner: async (id: string) => {
      delete state.boxes.get(id)!.ownerUserId;
    },
    pendingApprovals: async () => [],
    hasCredential: (agent: string) => agent === 'claude',
    credentialAgents: () => ['claude'],
    allAgents: () => ['claude'],
    consumersOf: () => [],
    stopAgent: async () => {},
    marks,
  };
  const subscriptionDeps = {
    accounts: async () => state.accounts,
    removeAccount: async (agent: string, id: string) => {
      state.removedAccounts.push(`${agent}/${id}`);
      state.accounts.accounts = state.accounts.accounts.filter(
        (a) => !(a.agent === agent && a.id === id),
      );
      return { ok: true as const };
    },
    defaultBackups: async () => ({}),
    custodyList: async (prefix: string) => [...state.custody].filter((p) => p.startsWith(prefix)),
    custodyDelete: async (p: string) => void state.custody.delete(p),
    forgetChoices: async () => false,
    stateDir: '/nonexistent',
    removeFile: async () => {},
  };
  return { state, boxDeps, subscriptionDeps, marks, clearLogin };
}

describe('removing a person', () => {
  const users: Record<string, string> = {};
  let dir: string;
  const devices = createDeviceService({ repo: createMemoryDeviceRepo() });
  let keys = 'keys-1';
  const w = world();

  async function addUser(email: string, role: 'admin' | 'member' | 'owner'): Promise<string> {
    const ctx = await (await getAuth()).$context;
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

  const sessionsOf = async (userId: string) => {
    const { db, t } = await getAuthDb();
    return (await db.select().from(t.session).where(eq(t.session.userId, userId))).length;
  };

  function enroll(id: string, userId: string): string {
    const c = devices.startCode({ deviceId: id, label: id.slice(0, 4) });
    if (!c.ok) throw new Error(c.message);
    devices.approve(c.userCode, DEFAULT_TENANT_SCOPE, { userId, role: 'member' });
    const claimed = devices.claim(c.deviceCode);
    if (claimed.status !== 'approved') throw new Error(claimed.status);
    return claimed.token;
  }

  function backend() {
    const steps = [
      accessRemovalStep({
        authDb: () => getAuthDb(),
        devices: (userId, org) =>
          devices
            .list()
            .filter((d) => d.userId === userId && d.organizationId === org && !d.revokedAt)
            .map((d) => ({ id: d.id, label: d.label })),
      }),
      subscriptionsRemovalStep(w.subscriptionDeps),
      boxLoginsRemovalStep(w.boxDeps),
      githubRemovalStep({
        hasLink: async () => false,
        removeLink: async () => false,
        gitAccounts: async () => [],
        removeGitAccount: async () => ({ ok: true }),
      }),
      boxesRemovalStep(w.boxDeps),
      managersRemovalStep({
        managers: async () => [],
        stop: async () => ({ ok: true }),
        clearOwner: async () => {},
        openTasks: async () => [],
      }),
    ];
    return createRemovalBackend({
      store: fileRemovalStore(dir),
      keysFingerprint: () => keys,
      rotateCommand: 'agentbox hub update --rotate-keys',
      steps: () => steps,
    });
  }

  async function target(userId: string, self = false) {
    const { db, t } = await getAuthDb();
    const m = (await db.select().from(t.member).where(eq(t.member.userId, userId)))[0]!;
    const u = (await db.select().from(t.user).where(eq(t.user.id, userId)))[0]!;
    return {
      userId,
      memberId: m.id,
      organizationId: ORG,
      name: u.name,
      email: u.email,
      ...(self ? { self: true } : {}),
      firstOwnerId: users.owner!,
    };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'removals-'));
    globalThis.__AGENTBOX_HUB_DEVICES = devices;
    await ensureAuthReady();
    const { db, t } = await getAuthDb();
    users.owner = (
      await db.select().from(t.user).where(eq(t.user.email, 'owner@example.com'))
    )[0]!.id;
    users.b = await addUser('b@example.com', 'member');
    users.c = await addUser('c@example.com', 'member');
    users.d = await addUser('d@example.com', 'owner');
    devices.setOwnerRole(users.b, ORG, 'member');
    devices.setOwnerRole(users.c, ORG, 'member');
  });
  afterAll(() => {
    delete globalThis.__AGENTBOX_HUB_DEVICES;
    rmSync(dir, { recursive: true, force: true });
  });

  it('lists everything first, and changes nothing', async () => {
    w.state.accounts.accounts = [
      {
        agent: 'claude',
        id: 'b_default',
        kind: 'login',
        createdAt: '2026-12-01T00:00:00Z',
        ownerUserId: users.b!,
        personalDefault: true,
      },
      { agent: 'claude', id: 'work', kind: 'login', createdAt: '2026-12-01T00:00:00Z' },
    ];
    const preview = await backend().preview(await target(users.b!), false);
    expect(preview.status).toBe('preview');
    const subs = preview.steps.find((s) => s.name === 'subscriptions')!;
    // The owner-less `work` is the first owner's, not B's.
    expect(subs.items.map((i) => i.id)).toEqual([
      'account:claude/b_default',
      'custody',
      'choices',
      'copies',
    ]);
    expect(w.state.removedAccounts).toEqual([]);
    expect(preview.notes.join(' ')).toMatch(/rotate/);
  });

  it('a provider that fails mid-job leaves a retry; a second run after a restart finishes', async () => {
    const token = enroll('0123456789abcdef0123456789abcdef', users.b!);
    w.state.custody.add(`users/${users.b}/agents/claude/credentials.json`);
    w.state.boxes.set('b1', {
      id: 'b1',
      name: 'b-docker',
      ownerUserId: users.b!,
      provider: 'docker',
      running: true,
      agents: ['claude'],
      accounts: { claude: 'b_default' },
      login: true,
    });
    w.state.boxes.set('b2', {
      id: 'b2',
      name: 'b-cloud',
      ownerUserId: users.b!,
      provider: 'e2b',
      running: false,
      agents: ['claude'],
      accounts: { claude: 'b_default' },
      login: true,
    });
    w.state.failStop.add('b1');

    const first = backend();
    const started = await first.start(await target(users.b!), { self: false, by: users.owner });
    // The access step has finished before the call returns.
    expect(devices.verifyToken(token)).toBeNull();
    expect(await sessionsOf(users.b!)).toBe(0);
    await expect(assertMaySignIn(await getAuthDb(), users.b!, '/sign-in/email')).rejects.toThrow(
      /removed/,
    );
    expect(started.steps[0]!.status).toBe('done');
    await first.settled(users.b!);

    const after = (await first.get(users.b!))!;
    expect(after.status).toBe('retry');
    // Subscriptions went before any box was touched.
    expect(w.state.removedAccounts).toEqual(['claude/b_default']);
    expect(w.state.custody.size).toBe(0);
    // Both boxes are unassigned; the docker login is gone; the stopped cloud
    // box's login waits on a mark; b1's stop failed.
    expect(w.state.boxes.get('b1')!.ownerUserId).toBeUndefined();
    expect(w.state.boxes.get('b2')!.ownerUserId).toBeUndefined();
    expect(w.state.boxes.get('b1')!.login).toBe(false);
    expect(w.state.boxes.get('b2')!.login).toBe(true);
    expect(w.state.marks.get('b2')).toEqual(['claude']);
    const boxes = after.steps.find((s) => s.name === 'boxes')!;
    expect(boxes.items.find((i) => i.id === 'box:b1')).toMatchObject({ status: 'retry' });
    expect(boxes.items.find((i) => i.id === 'box:b2')).toMatchObject({ status: 'done' });

    // The box comes back through the hub's start path: the login goes first.
    w.state.boxes.get('b2')!.running = true;
    await clearPendingLogins({ id: 'b2', name: 'b-cloud' } as BoxRecord, {} as never, {
      clearLogin: w.clearLogin,
      marks: w.marks,
      hasCredential: () => true,
      stopAgent: async () => {},
    });
    expect(w.state.boxes.get('b2')!.login).toBe(false);
    expect(w.state.marks.has('b2')).toBe(false);
    // ... and it is stopped again before the job's next run.
    w.state.boxes.get('b2')!.running = false;

    // A restart: a new backend over the same files. The provider answers now.
    w.state.failStop.delete('b1');
    const second = backend();
    await second.retry(users.b!);
    await second.settled(users.b!);
    const done = (await second.get(users.b!))!;
    expect(done.steps.find((s) => s.name === 'boxes')!.status).toBe('done');
    expect(done.steps.find((s) => s.name === 'box-logins')!.items[1]).toMatchObject({
      status: 'done',
      note: 'deleted when the box started',
    });
    expect(w.state.boxes.get('b1')!.running).toBe(false);
    // Only the key rotation is left, and it is not taken on the remover's word.
    expect(done.status).toBe('awaiting-rotation');
    await expect(second.confirmRotation(users.b!)).rejects.toBeInstanceOf(RemovalConflictError);
    keys = 'keys-2';
    expect((await second.confirmRotation(users.b!))!.status).toBe('done');
    // The subscriptions were not deleted twice.
    expect(w.state.removedAccounts).toEqual(['claude/b_default']);
  });

  it('leaving runs the same job, with the same retry', async () => {
    keys = 'keys-3';
    w.state.boxes.set('c1', {
      id: 'c1',
      name: 'c-box',
      ownerUserId: users.c!,
      provider: 'docker',
      running: true,
      agents: [],
      accounts: {},
      login: false,
    });
    w.state.failStop.add('c1');
    const first = backend();
    await first.start(await target(users.c!, true), { self: true, by: users.c });
    await first.settled(users.c!);
    expect((await first.get(users.c!))!).toMatchObject({ status: 'retry', self: true });
    expect(w.state.boxes.get('c1')!.ownerUserId).toBeUndefined();
    w.state.failStop.delete('c1');
    const second = backend();
    await second.sweep();
    await second.settled(users.c!);
    expect((await second.get(users.c!))!.status).toBe('awaiting-rotation');
  });

  it("a member's removal does not wait on a key rotation; an admin's does", async () => {
    const e = await addUser('role-member@example.com', 'member');
    const f = await addUser('role-admin@example.com', 'admin');
    const b = backend();
    const asMember = { ...(await target(e)), role: 'member' as const };
    const preview = await b.preview(asMember, false);
    expect(preview.rotateCommand).toBeUndefined();
    expect(preview.notes.join(' ')).toMatch(/As a member they could not read the shared hub keys/);
    await b.start(asMember, { self: false, by: users.owner });
    await b.settled(e);
    const done = (await b.get(e))!;
    expect(done.status).toBe('done');
    expect(done.rotateCommand).toBeUndefined();

    const asAdmin = { ...(await target(f)), role: 'admin' as const };
    expect((await b.preview(asAdmin, false)).rotateCommand).toBe(
      'agentbox hub update --rotate-keys',
    );
    await b.start(asAdmin, { self: false, by: users.owner });
    await b.settled(f);
    expect((await b.get(f))!.status).toBe('awaiting-rotation');
  });

  it('the last owner cannot leave, and nothing is kept of the attempt', async () => {
    const b = backend();
    // D removes the env admin first, so D is the last owner.
    await b.start(await target(users.owner!), { self: false, by: users.d });
    await b.settled(users.owner!);
    await expect(
      b.start(await target(users.d!, true), { self: true, by: users.d }),
    ).rejects.toThrow(/last owner/);
    expect(await b.get(users.d!)).toBeNull();
  });

  it('a removed env admin is not made an owner again at the next boot', async () => {
    const authDb = await getAuthDb();
    await ensureDefaultTenant(authDb, { adminUserId: users.owner! });
    const { db, t } = authDb;
    const back = await db.select().from(t.member).where(eq(t.member.userId, users.owner!));
    expect(back).toEqual([]);
  });

  it('a new invitation brings a removed person back', async () => {
    const authDb = await getAuthDb();
    const session = {
      user: { id: users.d!, name: 'd', email: 'd@example.com' },
      organizationId: ORG,
      memberRole: 'owner',
      teamIds: [],
      teamId: null,
    } as unknown as Parameters<typeof createInvitation>[1];
    const { path } = await createInvitation(authDb, session, {
      email: 'b@example.com',
      role: 'member',
    });
    const token = decodeURIComponent(path.slice('/invite/'.length));
    await acceptInvitation(authDb, token, { user: { id: users.b!, email: 'b@example.com' } });
    await expect(assertMaySignIn(authDb, users.b!, '/sign-in/email')).resolves.toBeUndefined();
  });

  it('a person invited back while their removal waits can be removed again', async () => {
    const authDb = await getAuthDb();
    const session = {
      user: { id: users.d!, name: 'd', email: 'd@example.com' },
      organizationId: ORG,
      memberRole: 'owner',
      teamIds: [],
      teamId: null,
    } as unknown as Parameters<typeof createInvitation>[1];
    // C left earlier; that job still waits for the key rotation.
    const b = backend();
    expect((await b.get(users.c!))!.status).toBe('awaiting-rotation');
    const { path } = await createInvitation(authDb, session, {
      email: 'c@example.com',
      role: 'member',
    });
    await acceptInvitation(authDb, decodeURIComponent(path.slice('/invite/'.length)), {
      user: { id: users.c!, email: 'c@example.com' },
    });
    const again = await b.start(await target(users.c!), { self: false, by: users.d });
    expect(again.memberId).not.toBe(`m-${users.c}`);
    await b.settled(users.c!);
    expect((await b.get(users.c!))!.self).toBe(false);
  });

  it('closes the ways back in before the membership goes, so a failed removal can be sent again', async () => {
    const authDb = await getAuthDb();
    const { db, t } = authDb;
    const e = await addUser('e@example.com', 'member');
    const m = (await db.select().from(t.member).where(eq(t.member.userId, e)))[0]!;
    // A pending invitation addressed to them (from another organization's flow, say).
    await db.insert(t.invitation).values({
      id: 'inv_to_e',
      organizationId: ORG,
      email: 'e@example.com',
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
      inviterId: users.d!,
    });
    const tg = { ...(await target(e)), memberId: m.id };
    const failing = accessRemovalStep({
      authDb: () => getAuthDb(),
      devices: () => [],
      cancelInvitationsTo: async () => {
        throw new Error('database is locked');
      },
    });
    await expect(
      failing.run!(tg, { id: 'membership', label: '' }, { wake: false }),
    ).rejects.toThrow(/locked/);
    // Nothing went: the same request can be sent again.
    expect(await db.select().from(t.member).where(eq(t.member.id, m.id))).toHaveLength(1);
    const ok = accessRemovalStep({ authDb: () => getAuthDb(), devices: () => [] });
    await ok.run!(tg, { id: 'membership', label: '' }, { wake: false });
    expect(await db.select().from(t.member).where(eq(t.member.id, m.id))).toHaveLength(0);
    const inv = (await db.select().from(t.invitation).where(eq(t.invitation.id, 'inv_to_e')))[0]!;
    expect(inv.status).toBe('canceled');
    await expect(assertMaySignIn(authDb, e, '/sign-in/email')).rejects.toThrow(/removed/);
  });
});
