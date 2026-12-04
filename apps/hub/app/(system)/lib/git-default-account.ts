// The hub's default GitHub token (`hub setup`, `hub.gitAuth=gh`) as a git
// account. On a hub with users the default credential serves nobody, so a hub
// upgraded from one person's setup would lose every fetch and push. The token
// becomes an account (`source: 'hub-default'`) instead: once at boot, and when
// `hub setup` sends it. Its owners are the token's login, its organizations and
// the owners of repos the hub already knows that it can push to. An owner another
// account serves is never taken.
//
// On a hub with one active member that account may also pick up a new owner
// when its token can push to the repo (the person is the one who deployed it). With
// several members it never does: a teammate naming a URL must not reach what
// the deployer's token can reach.
import {
  editGitAccounts,
  gitAccountOwnerProblem,
  maskTokens,
  readGitAccountsSync,
  remoteHostOwner,
  type GitAccount,
  type GitOwnerAdoption,
} from '@agentbox/relay';
import type { GitHubUserResult } from './git-accounts';

/** Org listing and repo probes per discovery: cheap on the rate limit, enough for a real hub. */
const MAX_ORG_PAGES = 5;
const MAX_OWNER_PROBES = 20;
/** Known repos tried per owner before giving up on it (a deleted or renamed one answers 404). */
const MAX_REPOS_PER_OWNER = 3;
/** A repo the default account could not read is not asked again for this long. */
const ADOPT_RETRY_MS = 5 * 60_000;

export const HUB_DEFAULT_SOURCE = 'hub-default' as const;

/** The auth-`meta` key that says the default token of `login` on `host` was migrated once. */
export function defaultTokenMarkerKey(host: string, login: string): string {
  return `git-default-account:${host}:${login.toLowerCase()}`;
}

/** What `GET /repos/{owner}/{repo}` says about a token: the status, and whether it may push. */
export interface RepoPermission {
  status: number;
  push: boolean;
  /** GitHub did not answer, failed or rate-limited the call: ask again later. */
  transient?: boolean;
}

/**
 * Whether a GitHub answer means "not now" rather than "no": no answer, a 5xx,
 * or a rate limit (429, or a 403 that says so).
 */
export function transientGitHubAnswer(status: number, headers?: Headers): boolean {
  if (status === 0 || status === 429 || status >= 500) return true;
  return (
    status === 403 &&
    (headers?.get('x-ratelimit-remaining') === '0' || headers?.has('retry-after') === true)
  );
}

/**
 * Whether the token may push to the repo. A 200 alone is not enough: every
 * token reads a public repo, and claiming the owner of one would route that
 * owner's private repos to a token that cannot push them.
 */
export function canPush(p: RepoPermission): boolean {
  return p.status >= 200 && p.status < 300 && p.push;
}

/**
 * Org logins of the token's user; null when GitHub refuses to list them (no
 * `read:org`), `'retry'` when it did not answer.
 */
export type UserOrgsAnswer = string[] | null | 'retry';

export interface OwnerDiscoveryDeps {
  userOrgs: (host: string, token: string) => Promise<UserOrgsAnswer>;
  repoPermission: (host: string, token: string, slug: string) => Promise<RepoPermission>;
  knownRepoUrls: () => Promise<string[]>;
}

export interface DefaultOwnerDiscovery {
  /** Lowercase, sorted. */
  owners: string[];
  /** False when GitHub did not answer a question: a later run may find more. */
  complete: boolean;
  /** Owners of known repos past the probe limit, never asked about. */
  unchecked: string[];
}

const NO_ANSWER: RepoPermission = { status: 0, push: false, transient: true };

/**
 * The owners the token serves: its login, its organizations (only the public
 * ones without `read:org`) and every owner of a known repo on `host` it can
 * push to (up to three repos tried per owner). Owners in `skip` are not probed
 * (another account serves them, or they were removed by hand). Never throws.
 */
export async function discoverDefaultOwners(
  d: OwnerDiscoveryDeps,
  host: string,
  token: string,
  login: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<DefaultOwnerDiscovery> {
  let complete = true;
  const owners = new Set<string>([login.toLowerCase()]);
  const orgs = await d.userOrgs(host, token).catch(() => 'retry' as const);
  if (orgs === 'retry') complete = false;
  else for (const o of orgs ?? []) owners.add(o.toLowerCase());
  const urls = await d.knownRepoUrls().catch(() => [] as string[]);
  const reposOf = new Map<string, Set<string>>();
  for (const url of urls) {
    const ho = remoteHostOwner(url);
    if (!ho || ho.host !== host || owners.has(ho.owner) || skip.has(ho.owner)) continue;
    const name = /[/:]([^/:]+?)(?:\.git)?\/?$/.exec(url)?.[1]?.toLowerCase();
    if (!name) continue;
    const set = reposOf.get(ho.owner) ?? new Set<string>();
    if (set.size < MAX_REPOS_PER_OWNER) set.add(`${ho.owner}/${name}`);
    reposOf.set(ho.owner, set);
  }
  const all = [...reposOf.entries()];
  const probes = all.slice(0, MAX_OWNER_PROBES);
  const unchecked = all.slice(MAX_OWNER_PROBES).map(([o]) => o);
  const answers = await Promise.all(
    probes.map(async ([owner, slugs]) => {
      let noAnswer = false;
      for (const slug of slugs) {
        const p = await d.repoPermission(host, token, slug).catch(() => NO_ANSWER);
        if (canPush(p)) return { owner, push: true, noAnswer: false };
        if (p.transient) noAnswer = true;
      }
      return { owner, push: false, noAnswer };
    }),
  );
  for (const a of answers) {
    if (a.push) owners.add(a.owner);
    else if (a.noAnswer) complete = false;
  }
  return {
    owners: [...owners].filter((o) => !gitAccountOwnerProblem(o)).sort(),
    complete,
    unchecked,
  };
}

/** Owners another login of `host` already serves. */
export function ownersTakenByOthers(
  accounts: readonly GitAccount[],
  host: string,
  login: string,
): Set<string> {
  const taken = new Set<string>();
  for (const a of accounts) {
    if (a.host !== host || a.login.toLowerCase() === login.toLowerCase()) continue;
    for (const o of a.owners) taken.add(o);
  }
  return taken;
}

/** `GET /user/orgs`, paged. See {@link UserOrgsAnswer}. */
export async function userOrgsViaApi(
  apiBase: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<UserOrgsAnswer> {
  const out: string[] = [];
  for (let page = 1; page <= MAX_ORG_PAGES; page++) {
    let res: Response;
    try {
      res = await fetchImpl(`${apiBase}/user/orgs?per_page=100&page=${String(page)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'agentbox-hub',
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return 'retry';
    }
    if (!res.ok) {
      if (transientGitHubAnswer(res.status, res.headers)) return 'retry';
      return page === 1 ? null : out;
    }
    const body = (await res.json().catch(() => null)) as unknown;
    if (!Array.isArray(body)) return 'retry';
    for (const row of body as { login?: unknown }[]) {
      if (typeof row?.login === 'string') out.push(row.login);
    }
    if (body.length < 100) break;
  }
  return out;
}

/** `GET /repos/{slug}` with the token: its status and `permissions.push`. */
export async function repoPermissionViaApi(
  apiBase: string,
  token: string,
  slug: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RepoPermission> {
  try {
    const res = await fetchImpl(`${apiBase}/repos/${slug}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agentbox-hub',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      return {
        status: res.status,
        push: false,
        transient: transientGitHubAnswer(res.status, res.headers),
      };
    }
    const body = (await res.json().catch(() => null)) as {
      permissions?: { push?: unknown };
    } | null;
    if (!body) return { status: res.status, push: false, transient: true };
    return { status: res.status, push: body.permissions?.push === true };
  } catch {
    return NO_ANSWER;
  }
}

export interface DefaultTokenMigrationDeps {
  file: () => string | null;
  hasUsers: () => boolean;
  githubUser: (host: string, token: string) => Promise<GitHubUserResult>;
  marker: (key: string) => { done(): Promise<boolean>; mark(): Promise<void> };
  /**
   * Store the account the way `POST /settings/git-accounts` with `source:
   * hub-default` does. `complete` is false when GitHub left a question open.
   */
  save: (
    input: { host: string; token: string; source: typeof HUB_DEFAULT_SOURCE },
    addedByUserId: string | null,
  ) => Promise<
    | { ok: true; owners: string[]; complete: boolean }
    | { ok: false; error: string; settled?: boolean }
  >;
  firstOwner: () => Promise<string | null>;
  log: (line: string) => void;
}

export type DefaultTokenMigration =
  | 'off'
  | 'no-token'
  | 'already-done'
  | 'account-exists'
  | 'added'
  | 'retry';

/**
 * Turn the hub's default token into a git account, once per `(host, login)`.
 * Not on a hub without users (the default still serves there) nor when the
 * accounts are off. A `git-account rm` afterwards is final: the marker stays.
 * A GitHub failure, a refused token or a discovery GitHub did not finish
 * leaves no marker, so a later boot tries again (adding owners only).
 */
export async function migrateDefaultGitToken(
  d: DefaultTokenMigrationDeps,
  token: string | undefined,
  host: string,
): Promise<DefaultTokenMigration> {
  if (!d.file() || !d.hasUsers()) return 'off';
  if (!token) return 'no-token';
  const user = await d.githubUser(host, token);
  if (!user.ok) {
    d.log(
      `git accounts: the default GitHub token was not turned into an account: ${maskTokens(user.error, [token])}` +
        (user.rejected ? '' : ' (tried again at the next start)'),
    );
    return 'retry';
  }
  const marker = d.marker(defaultTokenMarkerKey(host, user.login));
  if (await marker.done()) return 'already-done';
  const file = d.file()!;
  const existing = readGitAccountsSync(file).accounts.find(
    (a) => a.host === host && a.login.toLowerCase() === user.login.toLowerCase(),
  );
  // An account the person added themselves is theirs to shape.
  if (existing && existing.source !== HUB_DEFAULT_SOURCE) {
    await marker.mark();
    return 'account-exists';
  }
  const r = await d.save(
    { host, token, source: HUB_DEFAULT_SOURCE },
    await d.firstOwner().catch(() => null),
  );
  if (!r.ok) {
    d.log(
      `git accounts: the default GitHub token was not turned into an account: ${maskTokens(r.error, [token])}`,
    );
    // Other accounts already serve everything it would: nothing for a later start to do.
    if (r.settled) await marker.mark();
    return r.settled ? 'already-done' : 'retry';
  }
  if (r.complete) await marker.mark();
  d.log(
    `git accounts: the default GitHub token is ${existing ? 'still' : 'now'} account @${user.login} on ${host} ` +
      `(owners: ${r.owners.join(', ')}); remove it with \`agentbox hub git-account rm ${user.login}\`` +
      (r.complete ? '' : '. GitHub did not answer every check: tried again at the next start'),
  );
  if (!r.complete) return 'retry';
  return existing ? 'account-exists' : 'added';
}

export interface AdoptOwnerDeps {
  file: () => string | null;
  /** Members of the organization who are not deactivated. */
  activeMembers: () => Promise<number>;
  repoPermission: (host: string, token: string, slug: string) => Promise<RepoPermission>;
  refresh: () => void;
  now: () => number;
  log: (line: string) => void;
}

/**
 * The adopt policy for a repo nothing serves (see the file comment): a
 * `hub-default` account of the repo's host takes its owner when the hub has one
 * active member and the token reads the repo. Otherwise a hint for the error.
 */
export function createOwnerAdopter(
  d: AdoptOwnerDeps,
): (ref: { host: string; owner: string; repo: string }) => Promise<GitOwnerAdoption> {
  const refused = new Map<string, number>();
  return async (ref) => {
    const file = d.file();
    if (!file || gitAccountOwnerProblem(ref.owner)) return { adopted: false };
    const owner = ref.owner.toLowerCase();
    const defaults = readGitAccountsSync(file).accounts.filter(
      (a) => a.host === ref.host && a.source === HUB_DEFAULT_SOURCE,
    );
    // Several when setup ran with more than one login: each gets its chance,
    // except one the owner was removed from by hand.
    const candidates = defaults.filter((a) => !a.removedOwners?.includes(owner));
    if (candidates.length === 0) {
      if (defaults.length === 0) return { adopted: false };
      const login = defaults[0]!.login;
      return {
        adopted: false,
        hint:
          `${ref.owner} was removed from @${login} (the hub's default token) by hand; add it back with ` +
          `\`agentbox hub git-account add --owner ${owner} --gh-user ${login}\``,
      };
    }
    const names = candidates.map((a) => `@${a.login}`).join(', ');
    if ((await d.activeMembers().catch(() => 0)) !== 1) {
      return {
        adopted: false,
        hint: `The hub's default token (${names}) takes on a new owner by itself only on a hub with one member`,
      };
    }
    const slug = `${ref.owner}/${ref.repo}`;
    const key = `${ref.host}/${slug}`;
    const last = refused.get(key);
    if (last !== undefined && d.now() - last < ADOPT_RETRY_MS) {
      return { adopted: false, hint: `${names} cannot push to ${slug} either` };
    }
    let account: GitAccount | undefined;
    const answers: string[] = [];
    let noAnswer = false;
    for (const a of candidates) {
      const p = await d.repoPermission(ref.host, a.token, slug).catch(() => NO_ANSWER);
      if (canPush(p)) {
        account = a;
        break;
      }
      if (p.transient) noAnswer = true;
      answers.push(
        p.status === 0 ? 'no answer' : p.status < 300 ? 'read only' : `HTTP ${String(p.status)}`,
      );
    }
    if (!account) {
      if (!noAnswer) refused.set(key, d.now());
      return {
        adopted: false,
        hint: `${names} (the hub's default token) cannot push to ${slug} either (${answers.join(', ')})`,
      };
    }
    const login = account.login;
    const added = await editGitAccounts<boolean>(file, (current) => {
      if (current.accounts.some((a) => a.host === ref.host && a.owners.includes(owner))) {
        return { file: null, result: true };
      }
      const idx = current.accounts.findIndex(
        (a) =>
          a.host === ref.host &&
          a.source === HUB_DEFAULT_SOURCE &&
          a.login.toLowerCase() === login.toLowerCase() &&
          !a.removedOwners?.includes(owner),
      );
      if (idx < 0) return { file: null, result: false };
      const accounts = [...current.accounts];
      const a = accounts[idx]!;
      accounts[idx] = { ...a, owners: [...new Set([...a.owners, owner])].sort() };
      return { file: { version: 1, accounts }, result: true };
    });
    if (!added) return { adopted: false };
    refused.delete(key);
    d.refresh();
    d.log(
      `git accounts: @${login} (the hub's default token) now serves ${ref.owner} on ${ref.host}, ` +
        `first used for ${slug}`,
    );
    return { adopted: true };
  };
}
