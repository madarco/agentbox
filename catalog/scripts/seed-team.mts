/*
 * The team hub's scratch auth database (catalog/.cache/team-home), written from
 * the Acme people in fixtures/acme.mjs: the organization, its members, teams
 * and invitations, with the hub's own better-auth tables and password hashes.
 * The pages' server-side checks read it (who is signed in, their role, the
 * names of box owners); every /api/v1 and /api/rpc answer still comes from the
 * fixtures. Run by `fixture-hub --team` under tsx, with HOME and the auth env
 * already set; it never touches ~/.agentbox.
 */
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { AUTH_DB_PATH } from '../../apps/hub/lib/auth-config.ts';
import { ensureAuthReady, getAuth } from '../../apps/hub/lib/auth.ts';
import { getAuthDb } from '../../apps/hub/lib/db/index.ts';
import { FIXTURE_PASSWORD, INVITATIONS, NOW, ORG, PEOPLE, TEAMS, personOf } from '../fixtures/acme.mjs';

if (!process.env.HOME?.includes('/catalog/.cache/')) throw new Error(`seed-team: HOME is not a catalog scratch folder: ${process.env.HOME}`);
for (const suffix of ['', '-wal', '-shm']) rmSync(AUTH_DB_PATH + suffix, { force: true });

await ensureAuthReady();
const auth = await getAuth();
const ctx = await auth.$context;
const { raw } = await getAuthDb();
const db = raw as { prepare(sql: string): { run(...p: unknown[]): unknown } };
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const run = (sql: string, ...params: unknown[]) => db.prepare(sql).run(...params);
const membershipKey = (teamId: string, userId: string) =>
  createHash('sha256').update(JSON.stringify([teamId, userId])).digest('base64url');

run('UPDATE organization SET name = ?, slug = ?, createdAt = ? WHERE id = ?', ORG.name, ORG.slug, ORG.createdAt, ORG.id);
const hash = await ctx.password.hash(FIXTURE_PASSWORD);
for (const p of PEOPLE) {
  // No second factor here, even for the people the fixtures say have one: the
  // screens sign in with the password alone.
  run(
    'INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, twoFactorEnabled) VALUES (?, ?, ?, 1, NULL, ?, ?, 0)',
    p.id, p.name, p.email, at(p.joined), at(p.joined),
  );
  run(
    "INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, 'credential', ?, ?, ?, ?)",
    `acct_${p.id}`, p.id, p.id, hash, at(p.joined), at(p.joined),
  );
  run(
    'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
    `member_${ORG.id}_${p.id}`, ORG.id, p.id, p.role, at(p.joined),
  );
}
for (const t of TEAMS) {
  const people = PEOPLE.filter((p) => p.teams.includes(t.id));
  run(
    'INSERT OR REPLACE INTO team (id, name, memberCount, organizationId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)',
    t.id, t.name, people.length, ORG.id, at(t.age), at(t.age),
  );
  for (const p of people)
    run(
      'INSERT INTO teamMember (id, teamId, userId, membershipKey, createdAt) VALUES (?, ?, ?, ?, ?)',
      `teammember_${t.id}_${p.id}`, t.id, p.id, membershipKey(t.id, p.id), at(p.joined),
    );
}
for (const i of INVITATIONS)
  run(
    "INSERT INTO invitation (id, organizationId, email, role, teamId, status, expiresAt, createdAt, inviterId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    i.id, ORG.id, i.email, i.role, i.teamId, i.status === 'expired' ? 'pending' : i.status, at(i.created - i.days * 24 * 60), at(i.created), personOf(i.inviter).id,
  );
console.log(`[seed-team] ${PEOPLE.length} people, ${TEAMS.length} teams, ${INVITATIONS.length} invitations in ${AUTH_DB_PATH}`);
