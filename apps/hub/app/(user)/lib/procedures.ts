// The `(user)` procedures: who is signed in, and their own profile. Served at
// /api/v1/me and /api/rpc/user/*.
import { eq } from 'drizzle-orm';
import { apiError, type GitHubLink, type Me, type UserGitIdentity } from '@agentbox/hub-api';
import { gitIdentityFieldProblem } from '@agentbox/core';
import { loadGitHubAppConfig, maskTokens } from '@agentbox/relay/control-plane';
import type { AuthDb } from '@/lib/db/index';
import { hub } from '@/lib/orpc';
import { twoFactorRequirementUnmet } from '@/lib/two-factor-requirement';
import { member, type SignedInSession } from '@/app/(iam)/lib/context';
import { boxCreateGitIdentity, readUserGitIdentity, writeUserGitIdentity } from './git-identity';
import type { GitHubLinkError } from './github-link';
import { githubLinks } from './github-service';
import { describeMemberProfile, profilePerson } from './member-profile';

/** The caller's GitHub link; `reach` adds the live installation check. */
export async function describeGitHubLink(
  userId: string,
  opts: { reach?: boolean } = {},
): Promise<GitHubLink> {
  const links = githubLinks();
  const app = loadGitHubAppConfig();
  const rec = await links.read(userId);
  const session = links.session(userId);
  const view: GitHubLink = {
    configured: Boolean(app?.clientId),
    linked: Boolean(rec),
    ...(rec
      ? {
          login: rec.login,
          githubId: rec.id,
          noreply: rec.noreply,
          ...(rec.accessTokenExpiresAt ? { accessTokenExpiresAt: rec.accessTokenExpiresAt } : {}),
          ...(rec.refreshTokenExpiresAt
            ? { refreshTokenExpiresAt: rec.refreshTokenExpiresAt }
            : {}),
          ...(rec.needsReauth ? { needsReauth: true } : {}),
        }
      : {}),
    ...(session ? { pending: session } : {}),
  };
  // Not while a sign-in is pending: the dialog polls this every few seconds,
  // and each reach check is several GitHub calls with the person's token.
  if (opts.reach && rec && !rec.needsReauth && app && session?.state !== 'pending') {
    try {
      const reach = await links.reach(userId);
      if (reach) view.reach = reach.installations;
      // A refresh during the check can mark the link: say so on this answer.
      const after = await links.read(userId);
      if (after?.needsReauth) view.needsReauth = true;
      if (after?.accessTokenExpiresAt) view.accessTokenExpiresAt = after.accessTokenExpiresAt;
    } catch (err) {
      view.reachError = maskTokens(err instanceof Error ? err.message : String(err));
    }
  }
  return view;
}

export async function describeUserGitIdentity(userId: string): Promise<UserGitIdentity> {
  const identity = await readUserGitIdentity(userId);
  let effective: UserGitIdentity['effective'] = null;
  try {
    const resolved = await boxCreateGitIdentity(undefined, { ownerUserId: userId });
    if (resolved) effective = resolved;
  } catch {
    effective = null;
  }
  return { identity, effective };
}

function linkError(err: unknown): never {
  // By name: the store may come from another bundle of this module (the hub
  // server makes it), where `instanceof` against this copy's class fails.
  if (err instanceof Error && err.name === 'GitHubLinkError') {
    const code = (err as GitHubLinkError).code;
    throw apiError(
      code === 'upstream' ? 'upstream_error' : 'invalid_request',
      maskTokens(err.message),
    );
  }
  throw err;
}

export async function describeMe(authDb: AuthDb, session: SignedInSession): Promise<Me> {
  const { db, t } = authDb;
  const [users, orgs, unmet] = await Promise.all([
    db.select().from(t.user).where(eq(t.user.id, session.user.id)).limit(1),
    db
      .select({ id: t.organization.id, name: t.organization.name })
      .from(t.organization)
      .where(eq(t.organization.id, session.organizationId))
      .limit(1),
    twoFactorRequirementUnmet(authDb, {
      userId: session.user.id,
      organizationId: session.organizationId,
    }),
  ]);
  const user = users[0];
  const org = orgs[0];
  if (!user || !org) throw apiError('not_found', 'You are not a member of this organization.');
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image ?? null,
      createdAt: new Date(user.createdAt).toISOString(),
    },
    organization: { id: org.id, name: org.name },
    role: session.memberRole,
    teamIds: session.teamIds,
    teamId: session.teamId,
    twoFactorEnabled: Boolean(user.twoFactorEnabled),
    setupRequired: unmet,
  };
}

const p = hub.user;

export const userRouter = hub.user.router({
  me: p.me.use(member()).handler(({ context }) => describeMe(context.authDb, context.session)),

  // Your own name is not a write the two-factor requirement holds back.
  updateMe: p.updateMe.use(member()).handler(async ({ context, input }) => {
    const { db, t } = context.authDb;
    await db
      .update(t.user)
      .set({ name: input.name, updatedAt: new Date() })
      .where(eq(t.user.id, context.session.user.id));
    return describeMe(context.authDb, context.session);
  }),

  github: p.github
    .use(member())
    .handler(({ context }) => describeGitHubLink(context.session.user.id, { reach: true })),

  linkGitHub: p.linkGitHub.use(member()).handler(async ({ context }) => {
    const userId = context.session.user.id;
    await githubLinks()
      .startDeviceFlow(userId)
      .catch((err: unknown) => linkError(err));
    return describeGitHubLink(userId);
  }),

  unlinkGitHub: p.unlinkGitHub.use(member()).handler(async ({ context }) => {
    const userId = context.session.user.id;
    await githubLinks().remove(userId);
    return describeGitHubLink(userId);
  }),

  profile: p.profile.use(member()).handler(async ({ context, input }) => {
    const authDb = context.authDb;
    const profile = await describeMemberProfile(input.id, context.session.organizationId, {
      person: (userId, organizationId) =>
        profilePerson(authDb, userId, organizationId, async (id) =>
          globalThis.__AGENTBOX_HUB_BACKEND
            ? globalThis.__AGENTBOX_HUB_BACKEND.removedFrom(id)
            : null,
        ),
      gitIdentity: describeUserGitIdentity,
      github: (userId) => describeGitHubLink(userId),
    });
    if (!profile) throw apiError('not_found', 'No such person in your organization.');
    return profile;
  }),

  gitIdentity: p.gitIdentity
    .use(member())
    .handler(({ context }) => describeUserGitIdentity(context.session.user.id)),

  setGitIdentity: p.setGitIdentity.use(member()).handler(async ({ context, input }) => {
    const userId = context.session.user.id;
    if (input.identity) {
      const name = input.identity.name.trim();
      const email = input.identity.email.trim();
      const problem =
        gitIdentityFieldProblem(name, 'identity.name') ??
        gitIdentityFieldProblem(email, 'identity.email');
      if (problem) throw apiError('invalid_request', problem);
      if (!email.includes('@'))
        throw apiError('invalid_request', 'identity.email is not an email address');
      await writeUserGitIdentity(userId, { name, email });
    } else {
      await writeUserGitIdentity(userId, null);
    }
    return describeUserGitIdentity(userId);
  }),
});
