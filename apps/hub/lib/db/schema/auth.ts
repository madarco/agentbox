import * as pg from 'drizzle-orm/pg-core';
import * as sq from 'drizzle-orm/sqlite-core';

/**
 * The better-auth tables, in both dialects, for the hub's own Drizzle queries.
 *
 * Column names are camelCase because that is what better-auth's Kysely migrator
 * created on every hub since 1.6, and those databases upgrade in place: renaming
 * to snake_case would mean rewriting every live `auth.db` and Postgres. The
 * physical types match what the migrator writes: SQLite keeps dates as ISO-8601
 * text and booleans as 0/1, Postgres uses `timestamptz` and `boolean`.
 *
 * better-auth's own migrator (`getMigrations`, run from `../auth-ddl.ts`) still
 * creates and upgrades these tables in both dialects; this file only types the
 * queries. `test/auth-schema.test.ts` fails when the two drift apart.
 */

/**
 * SQLite date column. better-auth's Kysely adapter stores `Date` as ISO text
 * (the declared type is `date`, which SQLite treats as numeric affinity but
 * leaves an ISO string as text), so this reads and writes exactly that.
 */
const sqDate = sq.customType<{ data: Date; driverData: string | number }>({
  dataType: () => 'date',
  // Normalized, not `value.toISOString()`: a value can arrive as an ISO string
  // (a session rebuilt from the cookie cache) despite the `Date` type.
  toDriver: (value: Date | string | number) => new Date(value).toISOString(),
  fromDriver: (value) => new Date(value),
});

// --- sqlite ---

export const sqliteUser = sq.sqliteTable('user', {
  id: sq.text('id').primaryKey(),
  name: sq.text('name').notNull(),
  email: sq.text('email').notNull().unique(),
  emailVerified: sq.integer('emailVerified', { mode: 'boolean' }).notNull(),
  image: sq.text('image'),
  createdAt: sqDate('createdAt').notNull(),
  updatedAt: sqDate('updatedAt').notNull(),
  twoFactorEnabled: sq.integer('twoFactorEnabled', { mode: 'boolean' }).default(false),
  // ISO time the person was removed; the row stays so their name stays on their work.
  deactivatedAt: sq.text('deactivatedAt'),
});

export const sqliteSession = sq.sqliteTable('session', {
  id: sq.text('id').primaryKey(),
  expiresAt: sqDate('expiresAt').notNull(),
  token: sq.text('token').notNull().unique(),
  createdAt: sqDate('createdAt').notNull(),
  updatedAt: sqDate('updatedAt').notNull(),
  ipAddress: sq.text('ipAddress'),
  userAgent: sq.text('userAgent'),
  userId: sq.text('userId').notNull(),
  activeOrganizationId: sq.text('activeOrganizationId'),
  activeTeamId: sq.text('activeTeamId'),
});

export const sqliteAccount = sq.sqliteTable('account', {
  id: sq.text('id').primaryKey(),
  accountId: sq.text('accountId').notNull(),
  providerId: sq.text('providerId').notNull(),
  userId: sq.text('userId').notNull(),
  accessToken: sq.text('accessToken'),
  refreshToken: sq.text('refreshToken'),
  idToken: sq.text('idToken'),
  accessTokenExpiresAt: sqDate('accessTokenExpiresAt'),
  refreshTokenExpiresAt: sqDate('refreshTokenExpiresAt'),
  scope: sq.text('scope'),
  password: sq.text('password'),
  createdAt: sqDate('createdAt').notNull(),
  updatedAt: sqDate('updatedAt').notNull(),
});

export const sqliteVerification = sq.sqliteTable('verification', {
  id: sq.text('id').primaryKey(),
  identifier: sq.text('identifier').notNull(),
  value: sq.text('value').notNull(),
  expiresAt: sqDate('expiresAt').notNull(),
  createdAt: sqDate('createdAt').notNull(),
  updatedAt: sqDate('updatedAt').notNull(),
});

export const sqliteOrganization = sq.sqliteTable('organization', {
  id: sq.text('id').primaryKey(),
  name: sq.text('name').notNull(),
  slug: sq.text('slug').notNull().unique(),
  logo: sq.text('logo'),
  createdAt: sqDate('createdAt').notNull(),
  metadata: sq.text('metadata'),
  requireTwoFactor: sq.integer('requireTwoFactor', { mode: 'boolean' }).default(false),
});

export const sqliteTeam = sq.sqliteTable('team', {
  id: sq.text('id').primaryKey(),
  name: sq.text('name').notNull(),
  memberCount: sq.integer('memberCount').notNull(),
  organizationId: sq.text('organizationId').notNull(),
  createdAt: sqDate('createdAt').notNull(),
  updatedAt: sqDate('updatedAt'),
});

export const sqliteTeamMember = sq.sqliteTable('teamMember', {
  id: sq.text('id').primaryKey(),
  teamId: sq.text('teamId').notNull(),
  userId: sq.text('userId').notNull(),
  membershipKey: sq.text('membershipKey').unique(),
  createdAt: sqDate('createdAt'),
});

export const sqliteMember = sq.sqliteTable('member', {
  id: sq.text('id').primaryKey(),
  organizationId: sq.text('organizationId').notNull(),
  userId: sq.text('userId').notNull(),
  role: sq.text('role').notNull(),
  createdAt: sqDate('createdAt').notNull(),
});

export const sqliteInvitation = sq.sqliteTable('invitation', {
  id: sq.text('id').primaryKey(),
  organizationId: sq.text('organizationId').notNull(),
  email: sq.text('email').notNull(),
  role: sq.text('role'),
  teamId: sq.text('teamId'),
  status: sq.text('status').notNull(),
  expiresAt: sqDate('expiresAt').notNull(),
  createdAt: sqDate('createdAt').notNull(),
  inviterId: sq.text('inviterId').notNull(),
  tokenHash: sq.text('tokenHash'),
});

export const sqliteTwoFactor = sq.sqliteTable('twoFactor', {
  id: sq.text('id').primaryKey(),
  secret: sq.text('secret').notNull(),
  backupCodes: sq.text('backupCodes').notNull(),
  userId: sq.text('userId').notNull(),
  verified: sq.integer('verified', { mode: 'boolean' }),
  failedVerificationCount: sq.integer('failedVerificationCount'),
  lockedUntil: sqDate('lockedUntil'),
});

export const sqlitePasskey = sq.sqliteTable('passkey', {
  id: sq.text('id').primaryKey(),
  name: sq.text('name'),
  publicKey: sq.text('publicKey').notNull(),
  userId: sq.text('userId').notNull(),
  credentialID: sq.text('credentialID').notNull(),
  counter: sq.integer('counter').notNull(),
  deviceType: sq.text('deviceType').notNull(),
  backedUp: sq.integer('backedUp', { mode: 'boolean' }).notNull(),
  transports: sq.text('transports'),
  createdAt: sqDate('createdAt'),
  aaguid: sq.text('aaguid'),
});

// --- postgres ---

const pgDate = (name: string) => pg.timestamp(name, { withTimezone: true, mode: 'date' });

export const pgUser = pg.pgTable('user', {
  id: pg.text('id').primaryKey(),
  name: pg.text('name').notNull(),
  email: pg.text('email').notNull().unique(),
  emailVerified: pg.boolean('emailVerified').notNull(),
  image: pg.text('image'),
  createdAt: pgDate('createdAt').notNull(),
  updatedAt: pgDate('updatedAt').notNull(),
  twoFactorEnabled: pg.boolean('twoFactorEnabled').default(false),
  deactivatedAt: pg.text('deactivatedAt'),
});

export const pgSession = pg.pgTable('session', {
  id: pg.text('id').primaryKey(),
  expiresAt: pgDate('expiresAt').notNull(),
  token: pg.text('token').notNull().unique(),
  createdAt: pgDate('createdAt').notNull(),
  updatedAt: pgDate('updatedAt').notNull(),
  ipAddress: pg.text('ipAddress'),
  userAgent: pg.text('userAgent'),
  userId: pg.text('userId').notNull(),
  activeOrganizationId: pg.text('activeOrganizationId'),
  activeTeamId: pg.text('activeTeamId'),
});

export const pgAccount = pg.pgTable('account', {
  id: pg.text('id').primaryKey(),
  accountId: pg.text('accountId').notNull(),
  providerId: pg.text('providerId').notNull(),
  userId: pg.text('userId').notNull(),
  accessToken: pg.text('accessToken'),
  refreshToken: pg.text('refreshToken'),
  idToken: pg.text('idToken'),
  accessTokenExpiresAt: pgDate('accessTokenExpiresAt'),
  refreshTokenExpiresAt: pgDate('refreshTokenExpiresAt'),
  scope: pg.text('scope'),
  password: pg.text('password'),
  createdAt: pgDate('createdAt').notNull(),
  updatedAt: pgDate('updatedAt').notNull(),
});

export const pgVerification = pg.pgTable('verification', {
  id: pg.text('id').primaryKey(),
  identifier: pg.text('identifier').notNull(),
  value: pg.text('value').notNull(),
  expiresAt: pgDate('expiresAt').notNull(),
  createdAt: pgDate('createdAt').notNull(),
  updatedAt: pgDate('updatedAt').notNull(),
});

export const pgOrganization = pg.pgTable('organization', {
  id: pg.text('id').primaryKey(),
  name: pg.text('name').notNull(),
  slug: pg.text('slug').notNull().unique(),
  logo: pg.text('logo'),
  createdAt: pgDate('createdAt').notNull(),
  metadata: pg.text('metadata'),
  requireTwoFactor: pg.boolean('requireTwoFactor').default(false),
});

export const pgTeam = pg.pgTable('team', {
  id: pg.text('id').primaryKey(),
  name: pg.text('name').notNull(),
  memberCount: pg.integer('memberCount').notNull(),
  organizationId: pg.text('organizationId').notNull(),
  createdAt: pgDate('createdAt').notNull(),
  updatedAt: pgDate('updatedAt'),
});

export const pgTeamMember = pg.pgTable('teamMember', {
  id: pg.text('id').primaryKey(),
  teamId: pg.text('teamId').notNull(),
  userId: pg.text('userId').notNull(),
  membershipKey: pg.text('membershipKey').unique(),
  createdAt: pgDate('createdAt'),
});

export const pgMember = pg.pgTable('member', {
  id: pg.text('id').primaryKey(),
  organizationId: pg.text('organizationId').notNull(),
  userId: pg.text('userId').notNull(),
  role: pg.text('role').notNull(),
  createdAt: pgDate('createdAt').notNull(),
});

export const pgInvitation = pg.pgTable('invitation', {
  id: pg.text('id').primaryKey(),
  organizationId: pg.text('organizationId').notNull(),
  email: pg.text('email').notNull(),
  role: pg.text('role'),
  teamId: pg.text('teamId'),
  status: pg.text('status').notNull(),
  expiresAt: pgDate('expiresAt').notNull(),
  createdAt: pgDate('createdAt').notNull(),
  inviterId: pg.text('inviterId').notNull(),
  tokenHash: pg.text('tokenHash'),
});

export const pgTwoFactor = pg.pgTable('twoFactor', {
  id: pg.text('id').primaryKey(),
  secret: pg.text('secret').notNull(),
  backupCodes: pg.text('backupCodes').notNull(),
  userId: pg.text('userId').notNull(),
  verified: pg.boolean('verified'),
  failedVerificationCount: pg.integer('failedVerificationCount'),
  lockedUntil: pgDate('lockedUntil'),
});

export const pgPasskey = pg.pgTable('passkey', {
  id: pg.text('id').primaryKey(),
  name: pg.text('name'),
  publicKey: pg.text('publicKey').notNull(),
  userId: pg.text('userId').notNull(),
  credentialID: pg.text('credentialID').notNull(),
  counter: pg.integer('counter').notNull(),
  deviceType: pg.text('deviceType').notNull(),
  backedUp: pg.boolean('backedUp').notNull(),
  transports: pg.text('transports'),
  createdAt: pgDate('createdAt'),
  aaguid: pg.text('aaguid'),
});

/** Keyed by better-auth model name, for its Drizzle adapter. */
export const sqliteAuthSchema = {
  user: sqliteUser,
  session: sqliteSession,
  account: sqliteAccount,
  verification: sqliteVerification,
  organization: sqliteOrganization,
  team: sqliteTeam,
  teamMember: sqliteTeamMember,
  member: sqliteMember,
  invitation: sqliteInvitation,
  twoFactor: sqliteTwoFactor,
  passkey: sqlitePasskey,
};

export const pgAuthSchema = {
  user: pgUser,
  session: pgSession,
  account: pgAccount,
  verification: pgVerification,
  organization: pgOrganization,
  team: pgTeam,
  teamMember: pgTeamMember,
  member: pgMember,
  invitation: pgInvitation,
  twoFactor: pgTwoFactor,
  passkey: pgPasskey,
};

/**
 * The hub's own bookkeeping next to the better-auth tables: one-time upgrade
 * steps record themselves here so they never run twice (see `lib/auth-tenant.ts`).
 * Not a better-auth model, so its DDL is ours (`../auth-ddl.ts`).
 */
export const sqliteAuthMeta = sq.sqliteTable('agentbox_auth_meta', {
  key: sq.text('key').primaryKey(),
  value: sq.text('value').notNull(),
});

export const pgAuthMeta = pg.pgTable('agentbox_auth_meta', {
  key: pg.text('key').primaryKey(),
  value: pg.text('value').notNull(),
});

/**
 * Failed-attempt budgets for the hub's own password checks (authorizing a
 * passkey, accepting an invitation with a password), keyed by what is being
 * guessed at. `lockedUntil` is epoch milliseconds, so one type serves both
 * dialects. DDL in `../auth-ddl.ts`.
 */
export const sqliteAuthAttempts = sq.sqliteTable('agentbox_auth_attempts', {
  key: sq.text('key').primaryKey(),
  failures: sq.integer('failures').notNull(),
  lockedUntil: sq.integer('lockedUntil'),
});

export const pgAuthAttempts = pg.pgTable('agentbox_auth_attempts', {
  key: pg.text('key').primaryKey(),
  failures: pg.integer('failures').notNull(),
  lockedUntil: pg.bigint('lockedUntil', { mode: 'number' }),
});
