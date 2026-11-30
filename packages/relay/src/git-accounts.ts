/**
 * Several GitHub accounts on a control-box hub (docs/hub-git-accounts-plan.md).
 *
 * The hub's default credential stays what it was (`GH_TOKEN` + `gh auth
 * setup-git`). On top of it, an account `(host, login, owners[], token)` serves
 * every repo of the owners it lists. Two ways a token reaches a spawn:
 *
 *  - git (clone, fetch, push, LFS): a credential helper the hub installs for its
 *    own process tree through `GIT_CONFIG_*` env, never the machine's global
 *    config. It reads the request's `path` (`useHttpPath`) and answers with an
 *    account's token only when the spawn carries a PIN naming the same account.
 *    Anything else falls through to the machine's own helpers.
 *  - gh: the spawn env gets the account's token directly.
 *
 * The pin and the gh token are always derived from a URL the hub trusts: a
 * box's REGISTERED origin, a create request's repo, a workspace record. Never
 * from a box's argv. That is the whole security model, and why the helper fails
 * closed: no pin, no account.
 *
 * Inert unless the hub activated it (`AGENTBOX_GIT_ACCOUNTS_FILE` set), so the
 * local hub, app mode and every PC-side relay behave exactly as before.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { withFileLock } from '@agentbox/config';
import { parseGitRemote } from './git-pat.js';

export type GitAccountSource = 'device' | 'token' | 'gh-user';

export interface GitAccountCheck {
  at: string;
  ok: boolean;
  /** The login GitHub reported for the token at that check. */
  login?: string;
  error?: string;
}

export interface GitAccount {
  /** Lowercase hostname, no port (`github.com`, a GHES host). */
  host: string;
  login: string;
  /** Lowercase owners (users or orgs) whose repos use this account. */
  owners: string[];
  token: string;
  source: GitAccountSource;
  addedAt: string;
  lastCheck?: GitAccountCheck;
}

export interface GitAccountsFile {
  version: 1;
  accounts: GitAccount[];
}

/** What the API and CLI show: everything but the token. */
export type GitAccountView = Omit<GitAccount, 'token'>;

/** Env the hub sets once the feature is active; its value is the accounts file. */
export const GIT_ACCOUNTS_FILE_ENV = 'AGENTBOX_GIT_ACCOUNTS_FILE';
/** `<host>/<owner>` of the repo a spawn acts for, or `-` for "default only". */
export const GIT_ACCOUNT_PIN_ENV = 'AGENTBOX_GIT_ACCOUNT_PIN';
/** How many `GIT_CONFIG_*` entries existed before the hub added its own. */
export const GIT_CONFIG_BASE_ENV = 'AGENTBOX_GIT_CONFIG_BASE';

export const GIT_ACCOUNTS_FILE_NAME = 'git-accounts.json';
export const GIT_CREDENTIAL_HELPER_NAME = 'git-credential-agentbox.cjs';

const OWNER_RE = /^[a-z0-9](?:[a-z0-9-]{0,38})$/i;
const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]{0,252})$/i;

/** A GitHub owner (user or org) name as GitHub allows it, or a reason it is not. */
export function gitAccountOwnerProblem(owner: string): string | undefined {
  return OWNER_RE.test(owner) ? undefined : `'${owner}' is not a GitHub user or organization name`;
}

export function gitAccountHostProblem(host: string): string | undefined {
  return HOST_RE.test(host) ? undefined : `'${host}' is not a hostname`;
}

export function normalizeGitHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '');
}

/** The file the feature is active on, or null when it is off for this process. */
export function activeGitAccountsFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const file = env[GIT_ACCOUNTS_FILE_ENV];
  return typeof file === 'string' && file.length > 0 ? file : null;
}

function parseFile(raw: string): GitAccountsFile {
  const parsed = JSON.parse(raw) as { accounts?: unknown };
  const out: GitAccount[] = [];
  if (Array.isArray(parsed.accounts)) {
    for (const row of parsed.accounts as Partial<GitAccount>[]) {
      if (
        typeof row?.host !== 'string' ||
        typeof row.login !== 'string' ||
        typeof row.token !== 'string' ||
        !Array.isArray(row.owners)
      ) {
        continue;
      }
      out.push({
        host: normalizeGitHost(row.host),
        login: row.login,
        owners: row.owners.filter((o): o is string => typeof o === 'string').map(lc),
        token: row.token,
        source: row.source ?? 'token',
        addedAt: row.addedAt ?? new Date(0).toISOString(),
        ...(row.lastCheck ? { lastCheck: row.lastCheck } : {}),
      });
    }
  }
  return { version: 1, accounts: out };
}

const lc = (s: string): string => s.toLowerCase();

let syncCache: { path: string; mtimeMs: number; size: number; file: GitAccountsFile } | null = null;

/**
 * The stored accounts, read synchronously (every gh/git spawn consults it), cached
 * on the file's mtime and size. A missing or unreadable file is no accounts: the
 * default credential then serves everything, which is today's behavior.
 */
export function readGitAccountsSync(path: string): GitAccountsFile {
  try {
    const st = statSync(path);
    if (
      syncCache &&
      syncCache.path === path &&
      syncCache.mtimeMs === st.mtimeMs &&
      syncCache.size === st.size
    ) {
      return syncCache.file;
    }
    const file = parseFile(readFileSync(path, 'utf8'));
    syncCache = { path, mtimeMs: st.mtimeMs, size: st.size, file };
    return file;
  } catch {
    return { version: 1, accounts: [] };
  }
}

async function readGitAccounts(path: string): Promise<GitAccountsFile> {
  try {
    return parseFile(await readFile(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, accounts: [] };
    throw new Error(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Atomic `0600` write; the parent folder is kept `0700`. */
async function writeGitAccounts(path: string, file: GitAccountsFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
  syncCache = null;
}

/**
 * Read-modify-write the accounts file under its lock. `fn` returns the new file
 * (or null to leave it untouched) and a result.
 */
export async function editGitAccounts<T>(
  path: string,
  fn: (file: GitAccountsFile) => { file: GitAccountsFile | null; result: T },
): Promise<T> {
  return withFileLock(path, async () => {
    const current = await readGitAccounts(path);
    const { file, result } = fn(current);
    if (file) await writeGitAccounts(path, file);
    return result;
  });
}

export function gitAccountView(a: GitAccount): GitAccountView {
  return {
    host: a.host,
    login: a.login,
    owners: a.owners,
    source: a.source,
    addedAt: a.addedAt,
    ...(a.lastCheck ? { lastCheck: a.lastCheck } : {}),
  };
}

export function findGitAccount(
  accounts: readonly GitAccount[],
  host: string,
  owner: string,
): GitAccount | null {
  const h = normalizeGitHost(host);
  const o = lc(owner);
  if (!h || !o) return null;
  return accounts.find((a) => a.host === h && a.owners.includes(o)) ?? null;
}

/** `{host, owner}` of a remote URL (https, ssh, scp form), or null. */
export function remoteHostOwner(url: string | undefined): { host: string; owner: string } | null {
  if (!url || url.trim().length === 0) return null;
  try {
    const { host, path } = parseGitRemote(url);
    const owner = path.split('/')[0] ?? '';
    if (!host || !owner) return null;
    return { host: normalizeGitHost(host), owner: lc(owner) };
  } catch {
    return null;
  }
}

/** The pin for a spawn acting for `repoUrl`: `<host>/<owner>`, or `-` (default only). */
export function gitAccountPin(repoUrl: string | undefined): string {
  const ho = remoteHostOwner(repoUrl);
  return ho ? `${ho.host}/${ho.owner}` : '-';
}

/** The account serving `repoUrl`, when the feature is active and one matches. */
export function gitAccountForRemote(
  repoUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): GitAccount | null {
  const file = activeGitAccountsFile(env);
  if (!file) return null;
  const ho = remoteHostOwner(repoUrl);
  if (!ho) return null;
  return findGitAccount(readGitAccountsSync(file).accounts, ho.host, ho.owner);
}

/**
 * The env vars `gh` reads a token from on `host`, most preferred first. gh uses
 * GH_TOKEN for github.com and `*.ghe.com`, GH_ENTERPRISE_TOKEN for a GHES host.
 */
export function ghTokenVars(host: string): { use: string; drop: string[] } {
  const h = normalizeGitHost(host);
  if (h === 'github.com' || h.endsWith('.ghe.com')) {
    return { use: 'GH_TOKEN', drop: ['GITHUB_TOKEN'] };
  }
  return { use: 'GH_ENTERPRISE_TOKEN', drop: ['GITHUB_ENTERPRISE_TOKEN'] };
}

/**
 * The env for a git or gh spawn acting for `repoUrl` (a URL the hub trusts).
 * Adds the pin for any git the spawn runs, and, for gh, the account's token.
 * Returns `base` itself when the feature is off, so callers can pass it through
 * unconditionally.
 */
export function gitAccountEnv(
  base: NodeJS.ProcessEnv,
  repoUrl: string | undefined,
  opts: { gh?: boolean } = {},
): NodeJS.ProcessEnv {
  if (!activeGitAccountsFile(base)) return base;
  const env: NodeJS.ProcessEnv = { ...base, [GIT_ACCOUNT_PIN_ENV]: gitAccountPin(repoUrl) };
  if (opts.gh) {
    const account = gitAccountForRemote(repoUrl, base);
    if (account) {
      const vars = ghTokenVars(account.host);
      env[vars.use] = account.token;
      for (const v of vars.drop) delete env[v];
      // Without GH_HOST, gh talks to github.com whatever token it holds.
      if (account.host !== 'github.com') env['GH_HOST'] = account.host;
    }
  }
  return env;
}

/** Just the pin, for a git runner that takes a partial env (`{}` when the feature is off). */
export function gitAccountPinEnv(
  repoUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!activeGitAccountsFile(env)) return {};
  return { [GIT_ACCOUNT_PIN_ENV]: gitAccountPin(repoUrl) };
}

/**
 * The credential helper, as a self-contained CommonJS script (no dependencies:
 * it runs as a git child, outside any bundle). argv: `<accounts file> <op>`.
 *
 * `get` with a pin whose account is the one the request's path owner maps to
 * answers that account's token. Everything else asks git for the default with
 * the hub's own `GIT_CONFIG_*` entries stripped, so the machine's helpers answer
 * exactly as they did before the hub installed this one. `store`/`erase` of a
 * default credential are forwarded the same way; for an account's token they
 * are ignored (the accounts file is the only place one changes).
 */
export const GIT_CREDENTIAL_HELPER_SOURCE = `'use strict';
// agentbox hub: per-owner GitHub accounts (docs/hub-git-accounts-plan.md). Written by the hub.
const fs = require('fs');
const { spawnSync } = require('child_process');
const file = process.argv[2];
const op = process.argv[3];
if (op !== 'get' && op !== 'store' && op !== 'erase') process.exit(0);
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch (e) { process.exit(0); }
const req = {};
for (const line of input.split('\\n')) {
  const i = line.indexOf('=');
  if (i > 0) req[line.slice(0, i)] = line.slice(i + 1).replace(/\\r$/, '');
}
const lower = (s) => String(s || '').toLowerCase();
const host = lower(req.host).replace(/:\\d+$/, '');
const owner = lower(String(req.path || '').replace(/^\\/+/, '').split('/')[0]);
const pin = process.env.${GIT_ACCOUNT_PIN_ENV} || '';
function load() {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(j.accounts) ? j.accounts : [];
  } catch (e) { return []; }
}
function find(accounts, h, o) {
  if (!h || !o) return null;
  return accounts.find((a) => a && lower(a.host) === h && Array.isArray(a.owners) &&
    a.owners.some((x) => lower(x) === o)) || null;
}
const env = Object.assign({}, process.env);
const base = Number(env.${GIT_CONFIG_BASE_ENV} || '0');
if (base > 0) env.GIT_CONFIG_COUNT = String(base); else delete env.GIT_CONFIG_COUNT;
delete env.${GIT_ACCOUNT_PIN_ENV};
delete env.GIT_ASKPASS;
delete env.SSH_ASKPASS;
env.GIT_TERMINAL_PROMPT = '0';
// The machine's own helpers, as git would have run them without this one: the
// request as git sent it (path included; the machine's own useHttpPath decides
// whether its helpers see it), with the hub's GIT_CONFIG entries stripped.
function machine(sub) {
  return spawnSync('git', ['credential', sub], { input, env, encoding: 'utf8', timeout: 30000 });
}
if (op !== 'get') {
  // An account's token is only ever changed through the accounts file; a
  // default credential's store/erase reaches the machine's helpers as before.
  const isAccountToken = load().some((a) => a && a.token && a.token === req.password);
  if (!isAccountToken) machine(op === 'store' ? 'approve' : 'reject');
  process.exit(0);
}
if (pin && pin !== '-' && pin.indexOf('/') > 0) {
  const accounts = load();
  const mine = find(accounts, host, owner);
  const pinned = find(accounts, lower(pin.slice(0, pin.indexOf('/'))), lower(pin.slice(pin.indexOf('/') + 1)));
  if (mine && mine === pinned && typeof mine.token === 'string' && mine.token.length > 0) {
    process.stdout.write('username=x-access-token\\npassword=' + mine.token + '\\n');
    process.exit(0);
  }
}
const r = machine('fill');
if (r.status === 0 && typeof r.stdout === 'string') {
  for (const line of r.stdout.split('\\n')) {
    if (/^(username|password)=/.test(line)) process.stdout.write(line + '\\n');
  }
}
`;

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The `credential.helper` value that runs the helper for `file`. */
export function gitCredentialHelperCommand(helperPath: string, file: string): string {
  return `!${shellSingleQuote(process.execPath)} ${shellSingleQuote(helperPath)} ${shellSingleQuote(file)}`;
}

/**
 * Rebuild the hub's `GIT_CONFIG_*` entries from the accounts file: one helper
 * per host that has an account, after a reset of that host's helper list. Hosts
 * with no account are not touched, so their default is byte-for-byte what it
 * was. Entries that predate the hub (`AGENTBOX_GIT_CONFIG_BASE`) are kept.
 */
export function refreshGitAccountHelperEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const file = activeGitAccountsFile(env);
  const helperPath = env['AGENTBOX_GIT_CREDENTIAL_HELPER'];
  const base = Number(env[GIT_CONFIG_BASE_ENV] ?? '0') || 0;
  const previous = Number(env['GIT_CONFIG_COUNT'] ?? '0') || 0;
  const hosts =
    file && helperPath
      ? [...new Set(readGitAccountsSync(file).accounts.map((a) => a.host))].sort()
      : [];
  const entries: [string, string][] = [];
  for (const host of hosts) {
    const scope = `credential.https://${host}`;
    entries.push([`${scope}.helper`, '']);
    entries.push([`${scope}.helper`, gitCredentialHelperCommand(helperPath!, file!)]);
    entries.push([`${scope}.useHttpPath`, 'true']);
  }
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${String(base + i)}`] = k;
    env[`GIT_CONFIG_VALUE_${String(base + i)}`] = v;
  });
  const count = base + entries.length;
  for (let i = count; i < previous; i++) {
    delete env[`GIT_CONFIG_KEY_${String(i)}`];
    delete env[`GIT_CONFIG_VALUE_${String(i)}`];
  }
  if (count > 0) env['GIT_CONFIG_COUNT'] = String(count);
  else delete env['GIT_CONFIG_COUNT'];
  return hosts;
}

/**
 * Turn the feature on for this process: write the helper next to the accounts
 * file and install the `GIT_CONFIG_*` entries. Called once at hub boot (control
 * box, `hub.gitAuth=gh`); later changes call {@link refreshGitAccountHelperEnv}.
 */
export function activateGitAccounts(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; helper: string; hosts: string[] } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, GIT_ACCOUNTS_FILE_NAME);
  const helper = join(dir, GIT_CREDENTIAL_HELPER_NAME);
  writeFileSync(helper, GIT_CREDENTIAL_HELPER_SOURCE, { mode: 0o700 });
  if (env[GIT_CONFIG_BASE_ENV] === undefined) {
    env[GIT_CONFIG_BASE_ENV] = String(Number(env['GIT_CONFIG_COUNT'] ?? '0') || 0);
  }
  env[GIT_ACCOUNTS_FILE_ENV] = file;
  env['AGENTBOX_GIT_CREDENTIAL_HELPER'] = helper;
  const hosts = refreshGitAccountHelperEnv(env);
  return { file, helper, hosts };
}

/** True when the accounts file exists (for a status line; never throws). */
export function gitAccountsFileExists(file: string): boolean {
  try {
    return existsSync(file);
  } catch {
    return false;
  }
}

/**
 * Mask anything token-shaped, plus the exact `secrets`, in text that may echo a
 * gh or git error (an `Authorization` header in a verbose trace, a URL with
 * userinfo). For every message that can reach a log, a job or an API response.
 */
export function maskTokens(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 8) out = out.split(s).join('***');
  }
  return out
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '$1***')
    .replace(/(\/\/)[^/@\s]+@/g, '$1***@');
}

/**
 * REST base for a GitHub host: github.com and Enterprise Cloud tenancy hosts
 * answer on `api.<host>`, self-hosted GHES on `<host>/api/v3`.
 */
export function githubApiBase(host: string): string {
  const h = host.toLowerCase();
  if (h === 'github.com' || h.endsWith('.ghe.com')) return `https://api.${h}`;
  return `https://${h}/api/v3`;
}

/** Scopes worth flagging: far beyond what the hub needs to clone and push. */
export const OVERBROAD_SCOPES = ['admin:org', 'delete_repo', 'admin:enterprise'] as const;

export function overbroadScopes(scopes: readonly string[]): string[] {
  return scopes.filter((s) => (OVERBROAD_SCOPES as readonly string[]).includes(s));
}
