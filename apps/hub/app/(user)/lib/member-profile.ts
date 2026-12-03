// A person as a box they own runs: who they are, their commit identity and
// their GitHub link. Any member reads any person of their organization (every
// member sees everything, D4), never a token and never a live GitHub check.
import { and, eq } from 'drizzle-orm';
import type { GitHubLink, MemberProfile, MemberRoleName, UserGitIdentity } from '@agentbox/hub-api';
import type { AuthDb } from '@/lib/db/index';
import { toMemberRole } from '@/lib/permissions';

export interface ProfilePerson {
  user: MemberProfile['user'];
  role: MemberRoleName | null;
  memberSince?: string;
  deactivatedAt?: string;
}

export interface MemberProfileDeps {
  /** The person, or null when they are not someone of this organization. */
  person: (userId: string, organizationId: string) => Promise<ProfilePerson | null>;
  gitIdentity: (userId: string) => Promise<UserGitIdentity>;
  github: (userId: string) => Promise<GitHubLink>;
}

const iso = (v: unknown): string | undefined => {
  if (v === null || v === undefined || v === '') return undefined;
  const d = v instanceof Date ? v : new Date(v as string | number);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

/** The person in `organizationId`, a removed one included (their row stays, deactivated). */
export async function profilePerson(
  authDb: AuthDb,
  userId: string,
  organizationId: string,
  removedFrom: (userId: string) => Promise<string | null>,
): Promise<ProfilePerson | null> {
  const { db, t } = authDb;
  const [users, members] = await Promise.all([
    db.select().from(t.user).where(eq(t.user.id, userId)).limit(1),
    db
      .select({ role: t.member.role, createdAt: t.member.createdAt })
      .from(t.member)
      .where(and(eq(t.member.userId, userId), eq(t.member.organizationId, organizationId)))
      .limit(1),
  ]);
  const user = users[0];
  if (!user) return null;
  const membership = members[0];
  const deactivatedAt = iso((user as { deactivatedAt?: unknown }).deactivatedAt);
  // Someone of another organization is not yours to read; a person removed from
  // yours is, since their boxes, sessions and commits still name them.
  if (!membership && !(deactivatedAt && (await removedFrom(userId)) === organizationId)) {
    return null;
  }
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image ?? null,
    },
    role: membership ? toMemberRole(membership.role) : null,
    ...(membership ? { memberSince: iso(membership.createdAt) } : {}),
    ...(deactivatedAt ? { deactivatedAt } : {}),
  };
}

export async function describeMemberProfile(
  userId: string,
  organizationId: string,
  deps: MemberProfileDeps,
): Promise<MemberProfile | null> {
  const person = await deps.person(userId, organizationId);
  if (!person) return null;
  const [identity, link] = await Promise.all([
    deps.gitIdentity(userId).catch(() => null),
    deps.github(userId).catch(() => null),
  ]);
  const unavailable = [
    ...(identity ? [] : (['gitIdentity'] as const)),
    ...(link ? [] : (['github'] as const)),
  ];
  return {
    user: person.user,
    role: person.role,
    ...(person.memberSince ? { memberSince: person.memberSince } : {}),
    ...(person.deactivatedAt ? { deactivatedAt: person.deactivatedAt } : {}),
    gitIdentity: identity?.effective ?? null,
    github: {
      configured: link?.configured ?? false,
      linked: link?.linked ?? false,
      ...(link?.login ? { login: link.login } : {}),
      ...(link?.needsReauth ? { needsReauth: true } : {}),
    },
    ...(unavailable.length ? { unavailable } : {}),
  };
}
