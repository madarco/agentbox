// Several GitHub accounts on a control-box hub (docs/hub-git-accounts-plan.md):
// the store behind `/api/v1/settings/git-accounts`. An account is (host, login,
// owners[], token); every repo of an owner it lists uses its token, anything
// else the hub's default credential. The token goes in (a request body) and
// never comes out: no view, log line or error carries it.
//
// The relay does the per-spawn work (`@agentbox/relay` git-accounts.ts); this
// slice validates, checks the token with GitHub before saving, keeps one owner
// on one account per host, and refreshes the hub's helper env after a change.
import { homedir } from 'node:os';
import { loadEffectiveConfig } from '@agentbox/config';
import {
  activeGitAccountsFile,
  editGitAccounts,
  githubApiBase,
  gitAccountHostProblem,
  gitAccountOwnerProblem,
  gitAccountView,
  maskTokens,
  normalizeGitHost,
  overbroadScopes,
  parseGitRemote,
  readGitAccountsSync,
  refreshGitAccountHelperEnv,
  remoteHostOwner,
  type GitAccount,
  type GitAccountSource,
} from '@agentbox/relay';
import { isControlBoxProcess } from '@agentbox/sandbox-core';
import { activeMemberCount, authMarker, firstOwnerId, hasUsers } from '../../(iam)/lib/people';
import {
  createOwnerAdopter,
  defaultTokenMarkerKey,
  discoverDefaultOwners,
  HUB_DEFAULT_SOURCE,
  migrateDefaultGitToken,
  ownersTakenByOthers,
  repoPermissionViaApi,
  userOrgsViaApi,
  type DefaultTokenMigration,
  type RepoPermission,
  type UserOrgsAnswer,
} from './git-default-account';
import type {
  AccountResult,
  GitAccountAddView,
  GitAccountCheckView,
  GitAccountsBackend,
  GitAccountsListView,
} from '../../../lib/boxes/backend-types';

/** `GET /user` for a token: the login and the classic scopes, or why not. */
export type GitHubUserResult =
  | { ok: true; login: string; scopes: string[] }
  | { ok: false; rejected: boolean; error: string };

export interface GitAccountsDeps {
  /** The accounts file when the feature is active on this hub, else null. */
  file: () => string | null;
  /** Why the feature is off (only called when `file()` is null). */
  inactiveReason: () => Promise<string>;
  githubUser: (host: string, token: string) => Promise<GitHubUserResult>;
  /** Whether `token` can read `owner/name` on `host` (HTTP status of `GET /repos/…`). */
  repoStatus: (host: string, token: string, slug: string) => Promise<number>;
  /**
   * Repo URLs the hub knows: box registrations and workspace projects. With
   * `ownerUserId`, only the origins of that person's boxes.
   */
  knownRepoUrls: (scope?: { ownerUserId: string }) => Promise<string[]>;
  /** Re-install the hub's git helper env after a change. */
  refresh: () => void;
  now: () => number;
  /** Org logins of a token's user (see `UserOrgsAnswer`). */
  userOrgs: (host: string, token: string) => Promise<UserOrgsAnswer>;
  /** Status and push permission of `GET /repos/…` (the default token's owner checks). */
  repoPermission: (host: string, token: string, slug: string) => Promise<RepoPermission>;
  hasUsers: () => boolean;
  /** Members who are not deactivated (the one-person rule for the default token). */
  activeMembers: () => Promise<number>;
  firstOwner: () => Promise<string | null>;
  marker: (key: string) => { done(): Promise<boolean>; mark(): Promise<void> };
  log: (line: string) => void;
}

const MAX_OWNERS = 50;
const ALL_OWNERS_TAKEN = 'every owner this token serves already uses another account';
export const DEFAULT_TOKEN_NO_USERS =
  'this hub has no users: its default GitHub token already serves every repo, so it is not stored as an account';
const MAX_TOKEN_LENGTH = 1000;
/** Access checks per add: enough to catch the wrong login, cheap on the rate limit. */
const MAX_ACCESS_CHECKS = 8;

export const GIT_ACCOUNTS_LOCAL_HUB =
  'GitHub accounts live on a control box hub (`agentbox hub deploy` or `hub expose`). ' +
  "This hub uses this PC's own git and gh credentials, so a second account is just " +
  'another `gh auth login` here.';
export const GIT_ACCOUNTS_APP_MODE =
  'This hub authenticates to GitHub with a GitHub App (hub.gitAuth=app): install the App on the ' +
  "other account's repos instead.";

const GITHUB_HEADERS = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'agentbox-hub',
});

export async function githubUserViaApi(host: string, token: string): Promise<GitHubUserResult> {
  try {
    const res = await fetch(`${githubApiBase(host)}/user`, {
      headers: GITHUB_HEADERS(token),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401) {
      return { ok: false, rejected: true, error: 'GitHub refused the token (401 Bad credentials)' };
    }
    if (!res.ok) return { ok: false, rejected: false, error: `GitHub answered HTTP ${res.status}` };
    const body = (await res.json()) as { login?: unknown };
    if (typeof body.login !== 'string' || body.login.length === 0) {
      return { ok: false, rejected: false, error: 'GitHub returned no login for the token' };
    }
    const scopes = (res.headers.get('x-oauth-scopes') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return { ok: true, login: body.login, scopes };
  } catch (e) {
    return {
      ok: false,
      rejected: false,
      error: maskTokens(e instanceof Error ? e.message : String(e), [token]),
    };
  }
}

export async function repoStatusViaApi(host: string, token: string, slug: string): Promise<number> {
  try {
    const res = await fetch(`${githubApiBase(host)}/repos/${slug}`, {
      headers: GITHUB_HEADERS(token),
      signal: AbortSignal.timeout(10_000),
    });
    return res.status;
  } catch {
    return 0;
  }
}

async function defaultInactiveReason(): Promise<string> {
  if (!isControlBoxProcess()) return GIT_ACCOUNTS_LOCAL_HUB;
  const mode = await loadEffectiveConfig(homedir())
    .then((c) => c.effective.hub.gitAuth)
    .catch(() => undefined);
  if (mode === 'app') return GIT_ACCOUNTS_APP_MODE;
  return 'GitHub accounts are not active on this hub (it did not finish setting them up at boot; see the hub log).';
}

function defaultDeps(): Omit<GitAccountsDeps, 'knownRepoUrls'> {
  return {
    file: () => activeGitAccountsFile(),
    inactiveReason: defaultInactiveReason,
    githubUser: githubUserViaApi,
    repoStatus: repoStatusViaApi,
    refresh: () => {
      refreshGitAccountHelperEnv();
    },
    now: Date.now,
    userOrgs: (host, token) => userOrgsViaApi(githubApiBase(host), token),
    repoPermission: (host, token, slug) => repoPermissionViaApi(githubApiBase(host), token, slug),
    hasUsers,
    activeMembers: activeMemberCount,
    firstOwner: firstOwnerId,
    marker: authMarker,
    log: (line) => void process.stdout.write(`agentbox-hub: ${line}\n`),
  };
}

interface ParsedAddInput {
  host: string;
  owners: string[];
  token: string;
  source: GitAccountSource;
  replace: boolean;
}

/**
 * Validate `{ host?, owners, token, source?, replace? }`. Pure. `hub-default`
 * (the hub's own default token, `hub setup`) is accepted on the add path.
 */
export function parseGitAccountInput(
  input: unknown,
  opts: { requireToken: boolean; allowDevice?: boolean; allowHubDefault?: boolean },
):
  | { ok: true; value: Omit<ParsedAddInput, 'token'> & { token: string } }
  | { ok: false; error: string } {
  const b = (input ?? {}) as Record<string, unknown>;
  const host = normalizeGitHost(
    typeof b.host === 'string' && b.host.trim() ? b.host : 'github.com',
  );
  const hostProblem = gitAccountHostProblem(host);
  if (hostProblem) return { ok: false, error: hostProblem };
  const rawOwners = b.owners === undefined ? [] : b.owners;
  if (!Array.isArray(rawOwners) || rawOwners.some((o) => typeof o !== 'string')) {
    return { ok: false, error: 'owners must be a list of GitHub user or organization names' };
  }
  const owners = [...new Set((rawOwners as string[]).map((o) => o.trim().toLowerCase()))].filter(
    (o) => o.length > 0,
  );
  if (owners.length > MAX_OWNERS) return { ok: false, error: `at most ${MAX_OWNERS} owners` };
  for (const o of owners) {
    const p = gitAccountOwnerProblem(o);
    if (p) return { ok: false, error: p };
  }
  let token = '';
  if (opts.requireToken) {
    if (typeof b.token !== 'string' || b.token.trim().length === 0) {
      return { ok: false, error: 'token is required' };
    }
    token = b.token.trim();
    if (token.length > MAX_TOKEN_LENGTH || /\s/.test(token)) {
      return { ok: false, error: 'that does not look like a GitHub token' };
    }
  }
  const source = b.source === undefined ? 'token' : b.source;
  const sources: string[] = [
    'token',
    'gh-user',
    ...(opts.allowDevice ? ['device'] : []),
    ...(opts.allowHubDefault ? [HUB_DEFAULT_SOURCE] : []),
  ];
  if (typeof source !== 'string' || !sources.includes(source)) {
    return { ok: false, error: `source must be one of ${sources.join(', ')}` };
  }
  if (b.replace !== undefined && typeof b.replace !== 'boolean') {
    return { ok: false, error: 'replace must be a boolean' };
  }
  return {
    ok: true,
    value: { host, owners, token, source: source as GitAccountSource, replace: b.replace === true },
  };
}

/**
 * Put `(host, login)` with `owners` into `accounts`. An owner another login of
 * the same host already holds is a conflict, unless `replace` moves it (an
 * account left with no owner goes). Re-adding a login replaces its token and
 * adds the owners. Pure.
 */
export function upsertGitAccount(
  accounts: readonly GitAccount[],
  next: Omit<GitAccount, 'addedAt'> & { addedAt: string },
  replace: boolean,
):
  | { ok: true; accounts: GitAccount[]; moved: { owner: string; from: string }[] }
  | { ok: false; conflicts: { owner: string; login: string }[] } {
  const conflicts: { owner: string; login: string }[] = [];
  for (const a of accounts) {
    if (a.host !== next.host || a.login.toLowerCase() === next.login.toLowerCase()) continue;
    for (const o of next.owners)
      if (a.owners.includes(o)) conflicts.push({ owner: o, login: a.login });
  }
  if (conflicts.length > 0 && !replace) return { ok: false, conflicts };
  const moved = conflicts.map((c) => ({ owner: c.owner, from: c.login }));
  const out: GitAccount[] = [];
  let merged = false;
  for (const a of accounts) {
    if (a.host === next.host && a.login.toLowerCase() === next.login.toLowerCase()) {
      // Named again by hand: no longer an owner removed by hand.
      const { removedOwners, ...kept } = a;
      const stillRemoved = (removedOwners ?? []).filter((o) => !next.owners.includes(o));
      out.push({
        ...kept,
        ...(stillRemoved.length > 0 ? { removedOwners: stillRemoved } : {}),
        login: next.login,
        token: next.token,
        source: next.source,
        owners: [...new Set([...a.owners, ...next.owners])].sort(),
        ...(next.lastCheck ? { lastCheck: next.lastCheck } : {}),
        // The token is the new one's, so the account is whoever added it now.
        ...((next.addedByUserId ?? a.addedByUserId)
          ? { addedByUserId: next.addedByUserId ?? a.addedByUserId }
          : {}),
      });
      merged = true;
      continue;
    }
    if (a.host !== next.host) {
      out.push(a);
      continue;
    }
    const owners = a.owners.filter((o) => !next.owners.includes(o));
    if (owners.length > 0) out.push({ ...a, owners });
  }
  if (!merged) out.push({ ...next, owners: [...next.owners].sort() });
  return { ok: true, accounts: out, moved };
}

export function createGitAccountsBackend(
  partial: Partial<GitAccountsDeps> & Pick<GitAccountsDeps, 'knownRepoUrls'>,
): Omit<
  GitAccountsBackend,
  'startGitAccountLogin' | 'getGitAccountLogin' | 'cancelGitAccountLogin'
> & {
  /** The add path, shared with the device sign-in. */
  saveGitAccount(
    input: unknown,
    opts?: { allowDevice?: boolean; addedByUserId?: string | null },
  ): Promise<AccountResult<GitAccountAddView>>;
  migrateDefaultGitToken(token: string | undefined, host: string): Promise<DefaultTokenMigration>;
  adoptGitAccountOwner: ReturnType<typeof createOwnerAdopter>;
} {
  const d: GitAccountsDeps = { ...defaultDeps(), ...partial };

  async function inactive(): Promise<{ ok: false; code: 'conflict'; error: string } | null> {
    if (d.file()) return null;
    return { ok: false, code: 'conflict', error: await d.inactiveReason() };
  }

  /** `owner/name` of every known repo of `owners` on `host`, capped. */
  async function knownRepos(
    host: string,
    owners: readonly string[],
    repoUrls: () => Promise<string[]> = () => d.knownRepoUrls(),
  ): Promise<string[]> {
    if (owners.length === 0) return [];
    const urls = await repoUrls().catch(() => [] as string[]);
    const out = new Set<string>();
    for (const url of urls) {
      const ho = remoteHostOwner(url);
      if (!ho || ho.host !== host || !owners.includes(ho.owner)) continue;
      try {
        // Lowercase owner, as GitHub's own path matching is case-insensitive.
        const [, name] = parseGitRemote(url)
          .path.replace(/\.git$/, '')
          .split('/');
        if (name) out.add(`${ho.owner}/${name}`);
      } catch {
        /* not a repo URL */
      }
      if (out.size >= MAX_ACCESS_CHECKS) break;
    }
    return [...out].sort();
  }

  async function check(
    host: string,
    token: string,
    owners: readonly string[],
    repoUrls?: () => Promise<string[]>,
  ): Promise<AccountResult<GitAccountCheckView>> {
    const user = await d.githubUser(host, token);
    if (!user.ok) {
      return {
        ok: false,
        code: user.rejected ? 'invalid_request' : 'conflict',
        error: user.rejected
          ? `${host} refused this token (401): it is expired, revoked or mistyped`
          : `could not check the token with ${host}: ${maskTokens(user.error, [token])}`,
      };
    }
    const repos = await knownRepos(host, owners, repoUrls);
    const access = await Promise.all(
      repos.map(async (repo) => {
        const status = await d.repoStatus(host, token, repo);
        return { repo, ok: status >= 200 && status < 300, status };
      }),
    );
    const overbroad = overbroadScopes(user.scopes);
    const warnings: string[] = [];
    if (overbroad.length > 0) {
      warnings.push(
        `the token carries ${overbroad.join(', ')}, far more than the hub needs (repo contents and ` +
          'pull requests); consider a fine-grained token scoped to these owners',
      );
    }
    const unreadable = access.filter((a) => !a.ok);
    if (unreadable.length > 0) {
      warnings.push(
        `@${user.login} cannot read ${unreadable.map((a) => a.repo).join(', ')}` +
          ` (${unreadable.map((a) => (a.status === 0 ? 'no answer' : String(a.status))).join(', ')}). ` +
          'Signed in as the wrong account? Remove it and add it again with the account that owns them.',
      );
    }
    return {
      ok: true,
      value: { host, login: user.login, scopes: user.scopes, overbroad, access, warnings },
    };
  }

  /**
   * The repos the default token's discovery may probe. On a hub with several
   * members, only the boxes of the person the account is for: the token is
   * theirs, and a teammate's repo is not a reason to claim its owner.
   */
  async function defaultTokenRepoUrls(addedBy: string | null): Promise<string[]> {
    const members = await d.activeMembers().catch(() => Number.POSITIVE_INFINITY);
    if (members <= 1) return d.knownRepoUrls();
    return addedBy ? d.knownRepoUrls({ ownerUserId: addedBy }) : [];
  }

  /**
   * The `hub-default` add (`hub setup`, the boot upgrade). Owners: the ones
   * named plus what the token serves (its login, its orgs, known repos it can
   * push to), minus every owner another login of the host holds and every owner
   * removed from it by hand. A login that already has an account keeps its
   * source and person and gains only owners it lacks; its token is replaced
   * only on a `hub-default` account (a rotated default token).
   */
  async function saveDefaultTokenAccount(
    host: string,
    token: string,
    named: readonly string[],
    addedBy: string | null,
  ): Promise<AccountResult<GitAccountAddView> & { complete?: boolean }> {
    if (!d.hasUsers()) return { ok: false, code: 'conflict', error: DEFAULT_TOKEN_NO_USERS };
    const user = await d.githubUser(host, token);
    if (!user.ok) {
      return {
        ok: false,
        code: user.rejected ? 'invalid_request' : 'conflict',
        error: user.rejected
          ? `${host} refused this token (401): it is expired, revoked or mistyped`
          : `could not check the token with ${host}: ${maskTokens(user.error, [token])}`,
      };
    }
    const file = d.file()!;
    const sameLogin = (a: GitAccount): boolean =>
      a.host === host && a.login.toLowerCase() === user.login.toLowerCase();
    const before = readGitAccountsSync(file).accounts;
    const existing = before.find(sameLogin);
    const skip = new Set([
      ...ownersTakenByOthers(before, host, user.login),
      ...(existing?.owners ?? []),
      ...(existing?.removedOwners ?? []),
    ]);
    const repoUrls = (): Promise<string[]> => defaultTokenRepoUrls(addedBy);
    const found = await discoverDefaultOwners(
      { ...d, knownRepoUrls: repoUrls },
      host,
      token,
      user.login,
      skip,
    );
    const discoveryWarnings: string[] = [];
    if (found.unchecked.length > 0) {
      const line =
        `${String(found.unchecked.length)} owner(s) of known repos were not checked (limit reached): ` +
        `${found.unchecked.join(', ')}; add the ones @${user.login} serves with ` +
        `\`agentbox hub git-account add --owner <owner> --gh-user ${user.login}\``;
      d.log(`git accounts: ${line}`);
      discoveryWarnings.push(line);
    }
    if (!found.complete) {
      discoveryWarnings.push(
        'GitHub did not answer every check (no answer, an error or a rate limit); ' +
          'the hub checks again at its next start',
      );
    }
    const candidates = [...new Set([...named, ...found.owners])]
      .filter((o) => !skip.has(o))
      .slice(0, MAX_OWNERS);
    if (!existing && candidates.length === 0) {
      return {
        ok: false,
        code: 'conflict',
        error: found.complete
          ? `${host}: ${ALL_OWNERS_TAKEN}`
          : `could not check the token with ${host}: GitHub did not answer every check`,
      };
    }
    const checked = await check(
      host,
      token,
      candidates.length > 0 ? candidates : [user.login],
      repoUrls,
    );
    if (!checked.ok) return checked;
    const c = checked.value;
    const at = new Date(d.now()).toISOString();
    const r = await editGitAccounts<{ ok: boolean; changed: boolean; rotated?: boolean }>(
      file,
      (current) => {
        // Not even an owner another account took while GitHub was being asked.
        const taken = ownersTakenByOthers(current.accounts, host, c.login);
        const accounts = [...current.accounts];
        const idx = accounts.findIndex(sameLogin);
        const cur = idx >= 0 ? accounts[idx] : undefined;
        const add = candidates.filter(
          (o) => !taken.has(o) && !cur?.owners.includes(o) && !cur?.removedOwners?.includes(o),
        );
        if (cur) {
          // `hub setup` again after the token was revoked or rotated: the default
          // token's own account follows it. An account added by hand keeps its token.
          const rotate =
            cur.source === HUB_DEFAULT_SOURCE &&
            cur.token !== token &&
            cur.login.toLowerCase() === c.login.toLowerCase();
          if (add.length === 0 && !rotate) {
            return { file: null, result: { ok: true, changed: false, rotated: false } };
          }
          accounts[idx] = {
            ...cur,
            owners: [...new Set([...cur.owners, ...add])].sort(),
            ...(rotate
              ? { token, lastCheck: { at, ok: c.access.every((x) => x.ok), login: c.login } }
              : {}),
          };
          return {
            file: { version: 1, accounts },
            result: { ok: true, changed: true, rotated: rotate },
          };
        }
        if (add.length === 0) return { file: null, result: { ok: false, changed: false } };
        accounts.push({
          host,
          login: c.login,
          owners: [...add].sort(),
          token,
          source: HUB_DEFAULT_SOURCE,
          addedAt: at,
          lastCheck: { at, ok: c.access.every((x) => x.ok), login: c.login },
          ...(addedBy ? { addedByUserId: addedBy } : {}),
        });
        return { file: { version: 1, accounts }, result: { ok: true, changed: true } };
      },
    );
    if (!r.ok) return { ok: false, code: 'conflict', error: `${host}: ${ALL_OWNERS_TAKEN}` };
    if (r.changed) d.refresh();
    if (r.rotated) {
      d.log(
        `git accounts: @${c.login} (the hub's default token) on ${host} now uses the new token`,
      );
    }
    // Setup's add counts as the upgrade: a later `rm` stays final across restarts.
    if (found.complete) {
      await d
        .marker(defaultTokenMarkerKey(host, c.login))
        .mark()
        .catch(() => undefined);
    }
    const saved = readGitAccountsSync(file).accounts.find(sameLogin);
    return {
      ok: true,
      complete: found.complete,
      value: {
        account: saved
          ? gitAccountView(saved)
          : { host, login: c.login, owners: candidates, source: HUB_DEFAULT_SOURCE, addedAt: at },
        check: c,
        warnings: [...c.warnings, ...discoveryWarnings],
        moved: [],
      },
    };
  }

  async function saveGitAccount(
    input: unknown,
    opts: { allowDevice?: boolean; addedByUserId?: string | null } = {},
  ): Promise<AccountResult<GitAccountAddView> & { complete?: boolean }> {
    const off = await inactive();
    if (off) return off;
    const parsed = parseGitAccountInput(input, {
      requireToken: true,
      allowDevice: opts.allowDevice,
      allowHubDefault: true,
    });
    if (!parsed.ok) return { ok: false, code: 'invalid_request', error: parsed.error };
    const { host, token, source, replace, owners } = parsed.value;
    if (source === HUB_DEFAULT_SOURCE) {
      return saveDefaultTokenAccount(host, token, owners, opts.addedByUserId ?? null);
    }
    if (owners.length === 0) {
      return { ok: false, code: 'invalid_request', error: 'name at least one owner (--owner)' };
    }
    const checked = await check(host, token, owners);
    if (!checked.ok) return checked;
    const c = checked.value;
    const at = new Date(d.now()).toISOString();
    const file = d.file()!;
    const r = await editGitAccounts<ReturnType<typeof upsertGitAccount>>(file, (current) => {
      const up = upsertGitAccount(
        current.accounts,
        {
          host,
          login: c.login,
          owners,
          token,
          source,
          addedAt: at,
          lastCheck: { at, ok: c.access.every((a) => a.ok), login: c.login },
          ...(opts.addedByUserId ? { addedByUserId: opts.addedByUserId } : {}),
        },
        replace,
      );
      if (!up.ok) return { file: null, result: up };
      return { file: { version: 1, accounts: up.accounts }, result: up };
    });
    if (!r.ok) {
      const list = r.conflicts.map((x) => `${x.owner} (held by @${x.login})`).join(', ');
      return {
        ok: false,
        code: 'conflict',
        error: `${host}: ${list} already use another account. Add again with replace (--replace) to move them to @${c.login}.`,
      };
    }
    d.refresh();
    const saved = readGitAccountsSync(file).accounts.find(
      (a) => a.host === host && a.login.toLowerCase() === c.login.toLowerCase(),
    );
    return {
      ok: true,
      value: {
        account: saved
          ? gitAccountView(saved)
          : { host, login: c.login, owners, source, addedAt: at },
        check: c,
        warnings: c.warnings,
        moved: r.moved,
      },
    };
  }

  const adoptGitAccountOwner = createOwnerAdopter(d);

  return {
    saveGitAccount,
    adoptGitAccountOwner,

    migrateDefaultGitToken: (token, host) =>
      migrateDefaultGitToken(
        {
          ...d,
          save: async (body, by) => {
            const r = await saveGitAccount(body, { addedByUserId: by });
            if (r.ok) {
              return { ok: true, owners: r.value.account.owners, complete: r.complete !== false };
            }
            return { ok: false, error: r.error, settled: r.error.endsWith(ALL_OWNERS_TAKEN) };
          },
        },
        token,
        normalizeGitHost(host),
      ),

    async listGitAccounts(): Promise<GitAccountsListView> {
      const file = d.file();
      if (!file) return { available: false, reason: await d.inactiveReason(), accounts: [] };
      const accounts = readGitAccountsSync(file)
        .accounts.map(gitAccountView)
        .sort((a, b) => a.host.localeCompare(b.host) || a.login.localeCompare(b.login));
      return { available: true, accounts };
    },

    async checkGitAccountToken(input) {
      const off = await inactive();
      if (off) return off;
      const parsed = parseGitAccountInput(input, { requireToken: true });
      if (!parsed.ok) return { ok: false, code: 'invalid_request', error: parsed.error };
      return check(parsed.value.host, parsed.value.token, parsed.value.owners);
    },

    async addGitAccount(input, by) {
      // An operator key carries no person: the default token is then the first owner's.
      const isDefault = (input as { source?: unknown } | null)?.source === HUB_DEFAULT_SOURCE;
      const addedBy = by ?? (isDefault ? await d.firstOwner().catch(() => null) : null);
      const r = await saveGitAccount(input, { addedByUserId: addedBy });
      if (!r.ok) return r;
      return { ok: true, value: r.value };
    },

    async removeGitAccount(rawHost, login, owner) {
      const off = await inactive();
      if (off) return off;
      const host = normalizeGitHost(rawHost);
      const o = owner?.trim().toLowerCase();
      const file = d.file()!;
      let wasDefault = false;
      const removed = await editGitAccounts<{
        login: string;
        owners: string[];
        accountRemoved: boolean;
      } | null>(file, (current) => {
        const idx = current.accounts.findIndex(
          (a) => a.host === host && a.login.toLowerCase() === login.trim().toLowerCase(),
        );
        if (idx < 0) return { file: null, result: null };
        const a = current.accounts[idx]!;
        if (o && !a.owners.includes(o)) return { file: null, result: null };
        wasDefault = a.source === HUB_DEFAULT_SOURCE;
        const owners = o ? a.owners.filter((x) => x !== o) : [];
        const accounts = [...current.accounts];
        if (owners.length > 0) {
          // The hub must not put it back by itself (discovery, the one-member adopt).
          const removedOwners =
            wasDefault && o
              ? [...new Set([...(a.removedOwners ?? []), o])].sort()
              : a.removedOwners;
          accounts[idx] = { ...a, owners, ...(removedOwners ? { removedOwners } : {}) };
        } else accounts.splice(idx, 1);
        return {
          file: { version: 1, accounts },
          result: {
            login: a.login,
            owners: o ? [o] : a.owners,
            accountRemoved: owners.length === 0,
          },
        };
      });
      // A removed default-token account stays removed, even when the boot upgrade
      // had not finished checking its owners yet.
      if (removed?.accountRemoved && wasDefault) {
        await d
          .marker(defaultTokenMarkerKey(host, removed.login))
          .mark()
          .catch(() => undefined);
      }
      if (!removed) {
        return {
          ok: false,
          code: 'not_found',
          error: o
            ? `no account @${login} on ${host} serving ${o}`
            : `no account @${login} on ${host}`,
        };
      }
      d.refresh();
      return { ok: true, value: { host, ...removed } };
    },
  };
}
