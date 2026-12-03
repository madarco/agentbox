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
  /** Repo URLs the hub knows: box registrations and workspace projects. */
  knownRepoUrls: () => Promise<string[]>;
  /** Re-install the hub's git helper env after a change. */
  refresh: () => void;
  now: () => number;
  /** Org logins of a token's user, or null when GitHub would not list them. */
  userOrgs: (host: string, token: string) => Promise<string[] | null>;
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
      out.push({
        ...a,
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
  async function knownRepos(host: string, owners: readonly string[]): Promise<string[]> {
    if (owners.length === 0) return [];
    const urls = await d.knownRepoUrls().catch(() => [] as string[]);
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
    const repos = await knownRepos(host, owners);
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
   * The owners a `hub-default` add stores: the ones named, plus what the token
   * serves (its login, its orgs, known repos it can push to), minus every owner
   * another login of the host already holds.
   */
  async function defaultTokenOwners(
    host: string,
    token: string,
    named: readonly string[],
  ): Promise<AccountResult<string[]>> {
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
    const found = await discoverDefaultOwners(d, host, token, user.login);
    const taken = ownersTakenByOthers(readGitAccountsSync(d.file()!).accounts, host, user.login);
    return {
      ok: true,
      value: [...new Set([...named, ...found])].filter((o) => !taken.has(o)).slice(0, MAX_OWNERS),
    };
  }

  async function saveGitAccount(
    input: unknown,
    opts: { allowDevice?: boolean; addedByUserId?: string | null } = {},
  ): Promise<AccountResult<GitAccountAddView>> {
    const off = await inactive();
    if (off) return off;
    const parsed = parseGitAccountInput(input, {
      requireToken: true,
      allowDevice: opts.allowDevice,
      allowHubDefault: true,
    });
    if (!parsed.ok) return { ok: false, code: 'invalid_request', error: parsed.error };
    const { host, token, source, replace } = parsed.value;
    let owners = parsed.value.owners;
    if (source === HUB_DEFAULT_SOURCE) {
      const found = await defaultTokenOwners(host, token, owners);
      if (!found.ok) return found;
      owners = found.value;
      if (owners.length === 0) {
        return { ok: false, code: 'conflict', error: `${host}: ${ALL_OWNERS_TAKEN}` };
      }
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
      // The default token never takes an owner from another account, even one
      // that was added while GitHub was being asked.
      const own =
        source === HUB_DEFAULT_SOURCE
          ? owners.filter((o) => !ownersTakenByOthers(current.accounts, host, c.login).has(o))
          : owners;
      if (own.length === 0) {
        return { file: null, result: { ok: false as const, conflicts: [] } };
      }
      const up = upsertGitAccount(
        current.accounts,
        {
          host,
          login: c.login,
          owners: own,
          token,
          // Sent again for a login that already has an account: it keeps its source.
          source:
            source === HUB_DEFAULT_SOURCE
              ? (current.accounts.find(
                  (a) => a.host === host && a.login.toLowerCase() === c.login.toLowerCase(),
                )?.source ?? source)
              : source,
          addedAt: at,
          lastCheck: { at, ok: c.access.every((a) => a.ok), login: c.login },
          ...(opts.addedByUserId ? { addedByUserId: opts.addedByUserId } : {}),
        },
        replace,
      );
      if (!up.ok) return { file: null, result: up };
      return { file: { version: 1, accounts: up.accounts }, result: up };
    });
    if (!r.ok && r.conflicts.length === 0) {
      return {
        ok: false,
        code: 'conflict',
        error: `${host}: ${ALL_OWNERS_TAKEN}`,
      };
    }
    if (!r.ok) {
      const list = r.conflicts.map((x) => `${x.owner} (held by @${x.login})`).join(', ');
      return {
        ok: false,
        code: 'conflict',
        error: `${host}: ${list} already use another account. Add again with replace (--replace) to move them to @${c.login}.`,
      };
    }
    d.refresh();
    // Setup's add counts as the upgrade: a later `rm` stays final across restarts.
    if (source === HUB_DEFAULT_SOURCE) {
      await d
        .marker(defaultTokenMarkerKey(host, c.login))
        .mark()
        .catch(() => undefined);
    }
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
            if (r.ok) return { ok: true, owners: r.value.account.owners };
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
      return saveGitAccount(input, { addedByUserId: addedBy });
    },

    async removeGitAccount(rawHost, login, owner) {
      const off = await inactive();
      if (off) return off;
      const host = normalizeGitHost(rawHost);
      const o = owner?.trim().toLowerCase();
      const file = d.file()!;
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
        const owners = o ? a.owners.filter((x) => x !== o) : [];
        const accounts = [...current.accounts];
        if (owners.length > 0) accounts[idx] = { ...a, owners };
        else accounts.splice(idx, 1);
        return {
          file: { version: 1, accounts },
          result: {
            login: a.login,
            owners: o ? [o] : a.owners,
            accountRemoved: owners.length === 0,
          },
        };
      });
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
