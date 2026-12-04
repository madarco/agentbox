/**
 * One-time sign-in links (`hub.signInLinks`, a testing aid, off by default).
 *
 * The hub's owner mints a link for an existing member on the hub's host
 * (`agentbox hub sign-in-link <email>` -> `POST /api/v1/members/sign-in-link`
 * with the API key and the admin token); opening it signs that person in once.
 * It exists so an automated tester can sign in as each person of a test without
 * typing a password.
 *
 * Not better-auth's `magicLink` plugin, on purpose:
 * - its `POST /sign-in/magic-link` lets anyone ask for a link by email, which on
 *   a hub would be a password bypass for whoever reads the mail (the hub sends
 *   none anyway). Here only the owner mints, server-side.
 * - its verify step treats the link as proof of the mailbox and, for a user with
 *   `emailVerified: false` (every hub member), deletes their password and every
 *   session. A link minted by the owner proves nothing about a mailbox.
 * - it skips two-step sign-in, whose after-hook only matches `/sign-in/email`.
 *   Here the link stands in for the password alone: a member with two-step
 *   sign-in on gets the same challenge a password sign-in gets.
 * The parts that are the same are better-auth's own primitives: the
 * verification table, its atomic consume, `createSession` + `setSessionCookie`.
 *
 * Plain node (no `@/` imports): `lib/auth.ts` loads the endpoint under tsx.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { generateRandomString } from 'better-auth/crypto';
import { and, eq, inArray, like, lt } from 'drizzle-orm';
import { loadGlobalConfigValues } from '@agentbox/config';
import { authMode, hubProfile } from './auth-config';
import { assertMaySignIn } from './auth-guards';
import type { AuthDb } from './db/index';
import { safeReturnPath } from './session-gate';

/** Where a link is opened, under better-auth's `/api/auth` base. */
export const SIGN_IN_LINK_ENDPOINT = '/sign-in-link';
export const SIGN_IN_LINK_PATH = `/api/auth${SIGN_IN_LINK_ENDPOINT}`;

export const SIGN_IN_LINK_DEFAULT_TTL_MINUTES = 10;
export const SIGN_IN_LINK_MAX_TTL_MINUTES = 60;

const IDENTIFIER_PREFIX = 'agentbox-sign-in-link:';

/** Mirrors `twoFactorCookieMaxAge` in lib/auth.ts: how long the challenge a link starts lives. */
const TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS = 600;

/** The verification row stores a hash, so a database read hands out no live link. */
export function signInLinkIdentifier(token: string): string {
  return IDENTIFIER_PREFIX + createHash('sha256').update(token).digest('hex');
}

/** Where the hub keeps the last `hub.signInLinksSince` it saw (auth DB `meta`). */
const SINCE_META_KEY = 'sign-in-links:since';

export interface SignInLinksState {
  /** Why this hub offers no links now, or null when it does. */
  unavailable: string | null;
  /**
   * The current enablement: `hub.signInLinksSince`, which every write of
   * `hub.signInLinks` stamps. A link carries the value it was minted under and
   * is refused under any other.
   */
  since: string;
}

/**
 * Whether this hub offers sign-in links: a password profile with users, not
 * vercel (which has no config file of its own), and `hub.signInLinks: true` in
 * the GLOBAL config file of the hub's machine (never a project layer; the key is
 * `globalOnly`). Read on every call.
 *
 * Also ends the links of a previous enablement: with the feature off, every
 * pending link is deleted; with it on under a `since` the hub has not seen yet
 * (the flag was written since, e.g. turned off and on again while nobody used a
 * link), the new value is recorded and every link minted under another one is
 * deleted. So no link
 * outlives a change of the setting, whether or not the hub saw it off. The
 * stamp is compared as a value, never as a time: on a control box it comes from
 * the PC's clock.
 */
export async function signInLinksState(authDb: AuthDb): Promise<SignInLinksState> {
  let read = await readSetting();
  if (read.unavailable) {
    // Re-read before deleting anything: a request that read the file just
    // before it was turned back on must not delete links minted after.
    read = await readSetting();
    if (read.unavailable) {
      await dropPendingSignInLinks(authDb);
      return read;
    }
  }
  const { db, meta } = authDb;
  const seen = await db
    .select({ value: meta.value })
    .from(meta)
    .where(eq(meta.key, SINCE_META_KEY));
  const old = seen[0]?.value;
  if (old === read.since) return read;
  // The stamp changed, or this request read the file before it did: re-read,
  // so a stale read never moves the hub back to an older stamp.
  const fresh = await readSetting();
  if (fresh.unavailable) {
    await dropPendingSignInLinks(authDb);
    return fresh;
  }
  if (fresh.since === old) return fresh;
  // Compare-and-swap, one statement each: of several requests that saw the
  // change at once, exactly one moves the recorded stamp and sweeps.
  const moved =
    old === undefined
      ? await db
          .insert(meta)
          .values({ key: SINCE_META_KEY, value: fresh.since })
          .onConflictDoNothing()
          .returning({ key: meta.key })
      : await db
          .update(meta)
          .set({ value: fresh.since })
          .where(and(eq(meta.key, SINCE_META_KEY), eq(meta.value, old)))
          .returning({ key: meta.key });
  // Only links of another stamp go: one a parallel request minted under the
  // new stamp stays.
  if (moved.length > 0) await dropSignInLinksNotUnder(authDb, fresh.since);
  return fresh;
}

/** The setting as the hub machine's global config file has it now. */
async function readSetting(): Promise<SignInLinksState> {
  if (authMode() !== 'password') {
    return { unavailable: 'this hub has no members to sign in (it is a local hub)', since: '' };
  }
  if (hubProfile() === 'vercel') {
    return { unavailable: 'a vercel hub does not offer sign-in links', since: '' };
  }
  let hub: { signInLinks?: boolean; signInLinksSince?: string } | undefined;
  try {
    hub = (await loadGlobalConfigValues()).hub;
  } catch {
    // An unreadable config is the default: off.
  }
  const since = hub?.signInLinksSince ?? '';
  if (hub?.signInLinks !== true) {
    return {
      unavailable:
        "sign-in links are off on this hub (set hub.signInLinks: true in the hub machine's global config)",
      since,
    };
  }
  return { unavailable: null, since };
}

/** Delete the pending links minted under any stamp but `since`. */
async function dropSignInLinksNotUnder(authDb: AuthDb, since: string): Promise<void> {
  const { db, t } = authDb;
  const rows = await db
    .select({ identifier: t.verification.identifier, value: t.verification.value })
    .from(t.verification)
    .where(like(t.verification.identifier, `${IDENTIFIER_PREFIX}%`));
  const stale = rows.filter((r) => parseRecord(r.value)?.since !== since).map((r) => r.identifier);
  if (stale.length > 0) {
    await db.delete(t.verification).where(inArray(t.verification.identifier, stale));
  }
}

/**
 * Forget every link not used yet. Run by {@link signInLinksState} on any
 * change of the setting, and at hub start ({@link endSignInLinksAtStart}).
 */
export async function dropPendingSignInLinks(authDb: AuthDb): Promise<void> {
  const { db, t } = authDb;
  await db.delete(t.verification).where(like(t.verification.identifier, `${IDENTIFIER_PREFIX}%`));
}

/**
 * At hub start: no link survives a restart. A restart is also how a hub picks
 * up rotated keys (`hub update --rotate-keys`), so links minted under the old
 * admin credential end with it.
 */
export async function endSignInLinksAtStart(authDb: AuthDb): Promise<void> {
  await dropPendingSignInLinks(authDb);
}

/** Expired links, deleted on each mint so the table does not grow. */
async function dropExpiredSignInLinks(authDb: AuthDb): Promise<void> {
  const { db, t } = authDb;
  await db
    .delete(t.verification)
    .where(
      and(
        like(t.verification.identifier, `${IDENTIFIER_PREFIX}%`),
        lt(t.verification.expiresAt, new Date()),
      ),
    );
}

/**
 * A short, non-secret name for a link in the hub's log: the start of the
 * token's hash. Enough to match a mint line to its use, useless for signing in.
 */
export function signInLinkFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

export interface SignInLinkMember {
  id: string;
  email: string;
  name: string;
}

export interface MintedSignInLink {
  /** `/api/auth/sign-in-link?token=…`, relative to the hub's own address. */
  path: string;
  /** The full link, when the hub knows its address (`BETTER_AUTH_URL`, `AGENTBOX_HUB_PUBLIC_URL`). */
  url?: string;
  expiresAt: string;
  user: SignInLinkMember;
}

/** Why a link was not minted; the procedure maps it to an API error. */
export class SignInLinkRefusal extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid_request',
    message: string,
  ) {
    super(message);
  }
}

function ttlMinutes(raw: number | undefined): number {
  if (raw === undefined) return SIGN_IN_LINK_DEFAULT_TTL_MINUTES;
  if (!Number.isInteger(raw) || raw < 1 || raw > SIGN_IN_LINK_MAX_TTL_MINUTES) {
    throw new SignInLinkRefusal(
      'invalid_request',
      `ttlMinutes must be a whole number from 1 to ${String(SIGN_IN_LINK_MAX_TTL_MINUTES)}`,
    );
  }
  return raw;
}

/**
 * The hub's own address, or undefined when it knows none: the pinned auth origin,
 * else the address the deploy or `hub expose` gave it.
 */
function hubBaseUrl(): string | undefined {
  for (const raw of [process.env.BETTER_AUTH_URL, process.env.AGENTBOX_HUB_PUBLIC_URL]) {
    if (!raw) continue;
    try {
      return new URL(raw).origin;
    } catch {
      // Not a URL: try the next one.
    }
  }
  return undefined;
}

/** An existing, active member, by user id or email. */
async function findMember(authDb: AuthDb, who: string): Promise<SignInLinkMember> {
  const { db, t } = authDb;
  const key = who.trim();
  const byEmail = key.includes('@');
  const rows = await db
    .select({ id: t.user.id, email: t.user.email, name: t.user.name, gone: t.user.deactivatedAt })
    .from(t.user)
    .where(byEmail ? eq(t.user.email, key.toLowerCase()) : eq(t.user.id, key))
    .limit(1);
  const user = rows[0];
  const missing = `no member ${key} on this hub`;
  if (!user || user.gone) throw new SignInLinkRefusal('not_found', missing);
  const member = await db
    .select({ id: t.member.id })
    .from(t.member)
    .where(eq(t.member.userId, user.id))
    .limit(1);
  if (member.length === 0) throw new SignInLinkRefusal('not_found', missing);
  return { id: user.id, email: user.email, name: user.name };
}

interface LinkRecord {
  userId: string;
  redirect: string;
  /** The `hub.signInLinksSince` it was minted under. */
  since: string;
}

function parseRecord(value: string): LinkRecord | null {
  try {
    const v = JSON.parse(value) as Partial<LinkRecord>;
    if (typeof v.userId !== 'string' || !v.userId || typeof v.since !== 'string') return null;
    return { userId: v.userId, redirect: safeReturnPath(v.redirect ?? '/'), since: v.since };
  } catch {
    return null;
  }
}

/**
 * Mint a link for an existing member, under the current enablement `since`
 * (from {@link signInLinksState}). The caller has already checked the flag and
 * the admin credential. The link goes back to that caller only: the hub's log
 * gets one line naming the member and the link's fingerprint, never the token,
 * so reading the log signs nobody in.
 */
export async function mintSignInLink(
  authDb: AuthDb,
  input: { user: string; ttlMinutes?: number; redirect?: string },
  since: string,
  log: (line: string) => void = (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
): Promise<MintedSignInLink> {
  const minutes = ttlMinutes(input.ttlMinutes);
  const member = await findMember(authDb, input.user);
  await dropExpiredSignInLinks(authDb);
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + minutes * 60_000);
  const record: LinkRecord = {
    userId: member.id,
    redirect: safeReturnPath(input.redirect ?? '/'),
    since,
  };
  const { getAuth } = await import('./auth');
  const ctx = await (await getAuth()).$context;
  await ctx.internalAdapter.createVerificationValue({
    identifier: signInLinkIdentifier(token),
    value: JSON.stringify(record),
    expiresAt,
  });
  const path = `${SIGN_IN_LINK_PATH}?token=${token}`;
  const base = hubBaseUrl();
  const url = base ? base + path : undefined;
  log(
    `sign-in link ${signInLinkFingerprint(token)} minted for ${member.email} (${member.id}), works once until ${expiresAt.toISOString()}`,
  );
  return { path, ...(url ? { url } : {}), expiresAt: expiresAt.toISOString(), user: member };
}

/** `/signin?reason=…`: the sign-in page explains it. */
function refusedTo(reason: string): string {
  return `/signin?reason=${encodeURIComponent(reason)}`;
}

/**
 * `GET /api/auth/sign-in-link?token=…`. Every outcome is a redirect (a person
 * opened it in a browser), except a hub without the feature, which answers 404
 * as if the endpoint did not exist.
 */
export function hubSignInLinkPlugin(
  authDb: AuthDb,
  log: (line: string) => void = (line) => process.stdout.write(`agentbox-hub: ${line}\n`),
): BetterAuthPlugin {
  return {
    id: 'agentbox-hub-sign-in-link',
    // better-auth gives every `/sign-in*` path 3 tries per 10 s per address, which
    // a tester opening a link for each person would hit. The token is 256 random
    // bits, so a looser limit still leaves nothing to guess.
    rateLimit: [{ pathMatcher: (path) => path === SIGN_IN_LINK_ENDPOINT, window: 60, max: 30 }],
    endpoints: {
      hubSignInLink: createAuthEndpoint(
        SIGN_IN_LINK_ENDPOINT,
        { method: 'GET', requireHeaders: true },
        async (ctx) => {
          const state = await signInLinksState(authDb);
          if (state.unavailable) {
            throw new APIError('NOT_FOUND', { message: 'Not found', code: 'NOT_FOUND' });
          }
          // A browser's speculative prefetch must not spend the link the person
          // is about to open.
          const purpose =
            ctx.request?.headers.get('sec-purpose') ?? ctx.request?.headers.get('purpose');
          if (purpose && /prefetch|prerender/i.test(purpose)) {
            return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
          }
          const raw = (ctx.query as { token?: unknown } | undefined)?.token;
          const token = typeof raw === 'string' ? raw : '';
          if (!token || token.length > 256) throw ctx.redirect(refusedTo('link-invalid'));

          // Consumed before anything else: a link works once, even when the
          // sign-in it starts is then refused or never finished.
          const used = await ctx.context.internalAdapter.consumeVerificationValue(
            signInLinkIdentifier(token),
          );
          const parsed =
            used && new Date(used.expiresAt).getTime() > Date.now()
              ? parseRecord(used.value)
              : null;
          // Minted before the setting last changed: belongs to an enablement that ended.
          const record = parsed && parsed.since === state.since ? parsed : null;
          const fp = signInLinkFingerprint(token);
          if (!record) {
            log(
              `sign-in link ${fp} refused: unknown, expired, already used or from before a change of the setting`,
            );
            throw ctx.redirect(refusedTo('link-invalid'));
          }
          const user = await ctx.context.internalAdapter.findUserById(record.userId);
          if (!user) throw ctx.redirect(refusedTo('link-invalid'));

          const who = `${fp} for ${user.email} (${user.id})`;
          const from = ctx.request?.headers.get('user-agent') ?? 'unknown browser';
          try {
            // The same rules as a password sign-in: removed, in no organization,
            // or a passkey-only member of an organization that requires two steps.
            await assertMaySignIn(authDb, user.id, SIGN_IN_LINK_ENDPOINT);
          } catch (err) {
            const code = err instanceof APIError ? String(err.body?.code ?? 'refused') : 'refused';
            log(`sign-in link for ${who} refused: ${code}`);
            throw ctx.redirect(refusedTo('link-refused'));
          }

          if ((user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled) {
            // The link is one factor, like a password: start the challenge the
            // two-factor plugin starts after a password, with no trusted-browser
            // shortcut, and send them to the code page.
            const identifier = `2fa-${generateRandomString(20)}`;
            const expiresAt = new Date(Date.now() + TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS * 1000);
            await ctx.context.internalAdapter.createVerificationValue({
              value: user.id,
              identifier,
              expiresAt,
            });
            await ctx.context.internalAdapter.createVerificationValue({
              value: '0',
              identifier: `2fa-attempts-${identifier}`,
              expiresAt,
            });
            const cookie = ctx.context.createAuthCookie('two_factor', {
              maxAge: TWO_FACTOR_CHALLENGE_MAX_AGE_SECONDS,
            });
            await ctx.setSignedCookie(
              cookie.name,
              identifier,
              ctx.context.secret,
              cookie.attributes,
            );
            log(`sign-in link used for ${who} from ${from}: second step required`);
            throw ctx.redirect(
              `/signin/two-factor?returnUrl=${encodeURIComponent(record.redirect)}`,
            );
          }

          let session;
          try {
            session = await ctx.context.internalAdapter.createSession(user.id);
          } catch (err) {
            if (!(err instanceof APIError)) throw err;
            log(`sign-in link for ${who} refused: ${String(err.body?.code ?? 'refused')}`);
            throw ctx.redirect(refusedTo('link-refused'));
          }
          if (!session) throw ctx.redirect(refusedTo('link-refused'));
          await setSessionCookie(ctx, { session, user });
          log(`sign-in link used for ${who} from ${from}: signed in`);
          throw ctx.redirect(record.redirect);
        },
      ),
    },
  };
}
