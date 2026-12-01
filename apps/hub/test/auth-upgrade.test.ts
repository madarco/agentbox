import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// An existing hetzner hub's auth.db, exactly as better-auth 1.6's migrator left
// it, upgraded in place by the new boot: users, passwords and live sessions
// survive, one organization and one team appear, everybody already there owns
// it, and a second boot changes nothing.

const SECRET = 'test-secret-for-the-upgrade-0123456789';
process.env.AGENTBOX_HUB_PROFILE = 'hetzner';
process.env.BETTER_AUTH_SECRET = SECRET;
process.env.AGENTBOX_HUB_ADMIN_EMAIL = 'admin@example.com';
// Different from the stored one: the boot must never rotate a password.
process.env.AGENTBOX_HUB_ADMIN_PASSWORD = 'a-new-env-password-999';

const { AUTH_DB_PATH } = await import('../lib/auth-config');
const { hashPassword } = await import('better-auth/crypto');

/** The four tables and three indexes better-auth 1.6 created on SQLite. */
const AUTH_16_DDL = `
CREATE TABLE "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
CREATE TABLE "session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "user" ("id") on delete cascade);
CREATE TABLE "account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);
CREATE TABLE "verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);
CREATE INDEX "session_userId_idx" on "session" ("userId");
CREATE INDEX "account_userId_idx" on "account" ("userId");
CREATE INDEX "verification_identifier_idx" on "verification" ("identifier");
`;

const USERS = [
  { id: 'u-admin', email: 'admin@example.com', password: 'the-old-password-1' },
  { id: 'u-second', email: 'second@example.com', password: 'second-password-2' },
];
const OLD_TOKEN = 'old-session-token-from-1-6';

interface Raw {
  exec(sql: string): void;
  prepare(sql: string): { run(...p: unknown[]): unknown; all(...p: unknown[]): unknown[] };
  close(): void;
}

function openRaw(): Raw {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite',
  ) as typeof import('node:sqlite');
  return new DatabaseSync(AUTH_DB_PATH) as unknown as Raw;
}

/** better-call's signed cookie: `<value>.<base64 HMAC-SHA256>`, URL-encoded. */
function signedSessionCookie(token: string): string {
  const sig = createHmac('sha256', SECRET).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function count(raw: Raw, table: string): number {
  return (raw.prepare(`select count(*) as n from "${table}"`).all()[0] as { n: number }).n;
}

beforeAll(async () => {
  mkdirSync(dirname(AUTH_DB_PATH), { recursive: true });
  const raw = openRaw();
  raw.exec(AUTH_16_DDL);
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 7 * 864e5).toISOString();
  for (const u of USERS) {
    raw
      .prepare('insert into "user" values (?, ?, ?, 0, null, ?, ?)')
      .run(u.id, u.email.split('@')[0], u.email, now, now);
    raw
      .prepare(
        'insert into "account" (id, accountId, providerId, userId, password, createdAt, updatedAt) values (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(`acc-${u.id}`, u.id, 'credential', u.id, await hashPassword(u.password), now, now);
  }
  raw
    .prepare('insert into "session" values (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('s-old', expires, OLD_TOKEN, now, now, '', '', 'u-admin');
  raw.close();
});

describe('upgrading a 1.6 auth.db in place', () => {
  it('keeps users, passwords and sessions, and adds one organization and team', async () => {
    const { ensureAuthReady, getAuth } = await import('../lib/auth');
    await ensureAuthReady();

    const raw = openRaw();
    expect(count(raw, 'user')).toBe(2);
    const orgs = raw.prepare('select id, name from organization').all();
    expect(orgs).toEqual([{ id: 'org_default', name: 'Default' }]);
    expect(raw.prepare('select id, organizationId, memberCount from team').all()).toEqual([
      { id: 'team_default', organizationId: 'org_default', memberCount: 2 },
    ]);
    const members = raw
      .prepare('select userId, role, organizationId from member order by userId')
      .all();
    expect(members).toEqual([
      { userId: 'u-admin', role: 'owner', organizationId: 'org_default' },
      { userId: 'u-second', role: 'owner', organizationId: 'org_default' },
    ]);
    expect(count(raw, 'teamMember')).toBe(2);
    expect(raw.prepare('select activeOrganizationId, activeTeamId from session').all()).toEqual([
      { activeOrganizationId: 'org_default', activeTeamId: 'team_default' },
    ]);
    raw.close();

    const auth = await getAuth();
    // The session cookie a browser held before the upgrade still works.
    const old = await auth.api.getSession({
      headers: new Headers({ cookie: signedSessionCookie(OLD_TOKEN) }),
      query: { disableCookieCache: true },
    });
    expect(old?.user.email).toBe('admin@example.com');

    // The stored password still signs in; the env one never replaced it.
    const res = await auth.api.signInEmail({
      body: { email: 'admin@example.com', password: 'the-old-password-1' },
    });
    expect(res.user.id).toBe('u-admin');
    await expect(
      auth.api.signInEmail({
        body: { email: 'admin@example.com', password: 'a-new-env-password-999' },
      }),
    ).rejects.toThrow();
  });

  it('gives a new session the default organization and team', async () => {
    const { getAuth } = await import('../lib/auth');
    const { getSession } = await import('../lib/session');
    const auth = await getAuth();
    const res = await auth.api.signInEmail({
      body: { email: 'second@example.com', password: 'second-password-2' },
      asResponse: true,
    });
    const cookie = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const s = await getSession(new Headers({ cookie }));
    expect(s).toEqual({
      user: { id: 'u-second', email: 'second@example.com', name: 'second' },
      organizationId: 'org_default',
      memberRole: 'owner',
      teamIds: ['team_default'],
      teamId: 'team_default',
    });
    expect(await getSession(new Headers())).toBeNull();
  });

  it('a second boot, and two at once, change nothing', async () => {
    const { ensureAuthReady } = await import('../lib/auth');
    const raw = openRaw();
    const snapshot = (): unknown[] =>
      ['organization', 'team', 'member', 'teamMember', 'user', 'account'].map((t) =>
        raw.prepare(`select * from "${t}" order by id`).all(),
      );
    const before = snapshot();
    await Promise.all([ensureAuthReady(), ensureAuthReady()]);
    expect(snapshot()).toEqual(before);
    raw.close();
  });

  it('keeps a rename, and does not bring back a member an owner removed', async () => {
    const { ensureAuthReady } = await import('../lib/auth');
    const raw = openRaw();
    raw.prepare(`update organization set name = 'Acme' where id = 'org_default'`).run();
    raw.prepare(`delete from teamMember where userId = 'u-second'`).run();
    raw.prepare(`delete from member where userId = 'u-second'`).run();
    await ensureAuthReady();
    expect(raw.prepare('select name from organization').all()).toEqual([{ name: 'Acme' }]);
    expect(raw.prepare('select userId from member').all()).toEqual([{ userId: 'u-admin' }]);
    expect(raw.prepare('select memberCount from team').all()).toEqual([{ memberCount: 1 }]);

    // The env admin is the recovery account: without a membership it becomes owner again.
    raw.prepare(`delete from teamMember where userId = 'u-admin'`).run();
    raw.prepare(`delete from member where userId = 'u-admin'`).run();
    await ensureAuthReady();
    expect(raw.prepare('select userId, role from member').all()).toEqual([
      { userId: 'u-admin', role: 'owner' },
    ]);
    raw.close();
  });
});
