/**
 * Which GitHub credential a hub spawn uses, per repo and per box owner.
 *
 * A box runs in its owner's context. On a hub that installs this resolver (a
 * control box), every git and gh spawn that acts for a box or a create asks it:
 *
 *  - git (clone, fetch, push, LFS): the GitHub App installation of the repo,
 *    with a token minted for that one repo; else a per-owner git account
 *    (docs/hub-git-accounts-plan.md); else the hub's default credential, but
 *    only on a hub without users. Nothing matches: the spawn fails naming the
 *    repo. A person's user token never pushes.
 *  - gh (PRs, comments, `gh api`): the box owner's user-to-server token; else
 *    the installation token, and a PR body then says who it was opened for;
 *    else an account, else (no users) the default. Never another person's.
 *
 * Tokens reach a spawn through its env only: git through a credential helper
 * that answers for the matching `host/owner/repo` and nothing else, gh through
 * a throwaway host-bound config folder. Nothing lands on argv, in a URL or in a
 * stored config. With no resolver installed (a PC's relay, the localhost hub)
 * every call site keeps its old path.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoKey } from '@agentbox/config';
import {
  activeGitAccountsFile,
  ghAccountSpawnEnv,
  ghTokenSpawnEnv,
  gitAccountEnv,
  gitAccountForRemote,
  type GhAccountSpawn,
} from './git-accounts.js';
import type { GitHubAppLeaser } from './github-app.js';

/** The env var a per-spawn helper reads: `{"<host>/<owner>/<repo>": token}`. */
export const GIT_REPO_TOKENS_ENV = 'AGENTBOX_GIT_REPO_TOKENS';
export const GIT_REPO_TOKEN_HELPER_NAME = 'git-credential-agentbox-repo.cjs';

/** `host/owner/repo` of a remote URL (lowercase, no `.git`), or null. */
export function repoRef(
  url: string | undefined,
): { host: string; owner: string; repo: string } | null {
  const key = repoKey(url ?? '');
  if (!key) return null;
  const [host, owner, ...rest] = key.split('/');
  const repo = rest.join('/').replace(/\.git$/, '');
  if (!host || !owner || !repo || repo.includes('/')) return null;
  return { host, owner, repo };
}

/**
 * The helper: answers `get` with the token for the request's own
 * `host/owner/repo` (git sends `path` because the spawn sets `useHttpPath`),
 * nothing for any other repo, and ignores `store`/`erase`.
 */
export const GIT_REPO_TOKEN_HELPER_SOURCE = `'use strict';
// agentbox hub: one repo-scoped GitHub App token per repo, from the spawn env. Written by the hub.
const fs = require('fs');
if (process.argv[2] !== 'get') process.exit(0);
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch (e) { process.exit(0); }
const req = {};
for (const line of input.split('\\n')) {
  const i = line.indexOf('=');
  if (i > 0) req[line.slice(0, i)] = line.slice(i + 1).replace(/\\r$/, '');
}
const host = String(req.host || '').toLowerCase().replace(/:\\d+$/, '');
const parts = String(req.path || '').replace(/^\\/+/, '').split('/');
const owner = String(parts[0] || '').toLowerCase();
const repo = String(parts[1] || '').toLowerCase().replace(/\\.git$/, '');
let tokens = {};
try { tokens = JSON.parse(process.env.${GIT_REPO_TOKENS_ENV} || '{}'); } catch (e) { process.exit(0); }
const token = host && owner && repo ? tokens[host + '/' + owner + '/' + repo] : undefined;
if (typeof token === 'string' && token.length > 0) {
  process.stdout.write('username=x-access-token\\npassword=' + token + '\\n');
}
`;

let helperWritten: string | null = null;

/** Write the helper once per process (`0700`) and return its path. */
export function ensureRepoTokenHelper(dir: string = join(tmpdir(), 'agentbox-git-helper')): string {
  const path = join(dir, GIT_REPO_TOKEN_HELPER_NAME);
  if (helperWritten === path) return path;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, GIT_REPO_TOKEN_HELPER_SOURCE, { mode: 0o700 });
  helperWritten = path;
  return path;
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * `base` plus the `GIT_CONFIG_*` entries that make git ask the repo-token
 * helper, and nobody else, for `host`. The reset entry drops every helper the
 * process configured for that host before (the account helper included), so a
 * spawn with an App token cannot fall through to another credential.
 */
export function repoTokenGitEnv(
  base: NodeJS.ProcessEnv,
  host: string,
  tokens: Record<string, string>,
  helperPath: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const start = Number(env['GIT_CONFIG_COUNT'] ?? '0') || 0;
  const scope = `credential.https://${host}`;
  const entries: [string, string][] = [
    [`${scope}.helper`, ''],
    [`${scope}.helper`, `!${shellSingleQuote(process.execPath)} ${shellSingleQuote(helperPath)}`],
    [`${scope}.useHttpPath`, 'true'],
  ];
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${String(start + i)}`] = k;
    env[`GIT_CONFIG_VALUE_${String(start + i)}`] = v;
  });
  env['GIT_CONFIG_COUNT'] = String(start + entries.length);
  env[GIT_REPO_TOKENS_ENV] = JSON.stringify(tokens);
  env['GIT_TERMINAL_PROMPT'] = '0';
  return env;
}

export type GitCredentialSource = 'app' | 'account' | 'default';
export type GhCredentialSource = 'user' | GitCredentialSource;

export interface GitSpawnCredential {
  source: GitCredentialSource;
  env: NodeJS.ProcessEnv;
}

export interface GhSpawnCredential extends GhAccountSpawn {
  source: GhCredentialSource;
  /**
   * Set when gh acts as the App for a box owner who has not linked GitHub: the
   * name a PR body credits (`@login`, or the person's hub name).
   */
  openedFor?: string;
}

/** A person's GitHub link as the resolver needs it. */
export interface GitHubUserLink {
  login: string;
  /** A usable access token, refreshed by the hub; absent when the link needs re-authorization. */
  token?: string;
}

export interface GitHubCredentialDeps {
  /** The hub's App, or null when none is configured. */
  leaser: Pick<GitHubAppLeaser, 'isRepoInstalled' | 'leaseRepoToken'> | null;
  /** The web host the App lives on (`github.com`). */
  appHost: string;
  /** Whether the hub has user accounts: the default credential then serves nobody. */
  hasUsers: () => boolean;
  /** The box owner's GitHub link, with a fresh token, or null. */
  userLink: (userId: string) => Promise<GitHubUserLink | null>;
  /** The owner's hub display name, for a PR body when they have no GitHub link. */
  userName?: (userId: string) => Promise<string | null>;
  /** Where the repo-token helper lives. */
  helperPath?: () => string;
  env?: NodeJS.ProcessEnv;
}

export class GitHubCredentialError extends Error {
  readonly repo: string;
  constructor(repo: string, message: string) {
    super(message);
    this.name = 'GitHubCredentialError';
    this.repo = repo;
  }
}

export class GitHubCredentials {
  constructor(private readonly deps: GitHubCredentialDeps) {}

  private env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  /** The repo's installation token, or null when the App does not reach it. */
  private async appToken(url: string | undefined): Promise<{ key: string; token: string } | null> {
    const ref = repoRef(url);
    const leaser = this.deps.leaser;
    if (!ref || !leaser || ref.host !== this.deps.appHost.toLowerCase()) return null;
    if (!(await leaser.isRepoInstalled(ref.owner, ref.repo))) return null;
    const { token } = await leaser.leaseRepoToken(ref.owner, ref.repo);
    return { key: `${ref.host}/${ref.owner}/${ref.repo}`, token };
  }

  private noCredential(repoUrl: string | undefined): GitHubCredentialError {
    const ref = repoRef(repoUrl);
    const name = ref ? `${ref.host}/${ref.owner}/${ref.repo}` : (repoUrl ?? '(no repo)');
    const app =
      this.deps.leaser && ref && ref.host === this.deps.appHost.toLowerCase()
        ? `install the hub's GitHub App on ${ref.owner} (or add ${ref.repo} to its installation)`
        : null;
    const account = ref
      ? `add a git account for ${ref.owner} (\`agentbox hub git-account add --owner ${ref.owner}\`)`
      : null;
    const fixes = [app, account].filter(Boolean).join(', or ');
    return new GitHubCredentialError(
      name,
      `no GitHub App installation or git account of this hub reaches ${name}` +
        (fixes ? `: ${fixes}` : ''),
    );
  }

  /** Whether an account serves the repo; only while accounts are active. */
  private hasAccount(repoUrl: string | undefined, base: NodeJS.ProcessEnv): boolean {
    return activeGitAccountsFile(base) !== null && gitAccountForRemote(repoUrl, base) !== null;
  }

  /**
   * The env for a git spawn acting for `repoUrl` (a URL the hub trusts: a
   * registered origin, a create request's repo). Throws a
   * {@link GitHubCredentialError} naming the repo when nothing may serve it.
   */
  async gitEnv(base: NodeJS.ProcessEnv, repoUrl: string | undefined): Promise<GitSpawnCredential> {
    const app = await this.appToken(repoUrl);
    if (app) {
      const host = app.key.split('/')[0]!;
      const helper = (this.deps.helperPath ?? (() => ensureRepoTokenHelper()))();
      return {
        source: 'app',
        env: repoTokenGitEnv(base, host, { [app.key]: app.token }, helper),
      };
    }
    if (this.hasAccount(repoUrl, base)) {
      return { source: 'account', env: gitAccountEnv(base, repoUrl) };
    }
    if (!this.deps.hasUsers()) return { source: 'default', env: gitAccountEnv(base, repoUrl) };
    throw this.noCredential(repoUrl);
  }

  /** Whether this hub can reach `repoUrl` at all, for a create's clone check. */
  async reach(repoUrl: string): Promise<GitCredentialSource> {
    if (await this.appToken(repoUrl).then(Boolean)) return 'app';
    if (this.hasAccount(repoUrl, this.env())) return 'account';
    if (!this.deps.hasUsers()) return 'default';
    throw this.noCredential(repoUrl);
  }

  /**
   * The env for a gh spawn acting for `repoUrl` on behalf of the box owned by
   * `ownerUserId`. The returned `cleanup` deletes the throwaway config folder.
   */
  async ghEnv(
    base: NodeJS.ProcessEnv,
    repoUrl: string | undefined,
    ownerUserId: string | undefined,
  ): Promise<GhSpawnCredential> {
    const ref = repoRef(repoUrl);
    const link = ownerUserId ? await this.deps.userLink(ownerUserId) : null;
    if (ref && link?.token && ref.host === this.deps.appHost.toLowerCase()) {
      const spawn = await ghTokenSpawnEnv(
        gitAccountEnv(base, repoUrl),
        ref.host,
        link.login,
        link.token,
      );
      return { ...spawn, source: 'user' };
    }
    const app = await this.appToken(repoUrl);
    if (app && ref) {
      const spawn = await ghTokenSpawnEnv(
        gitAccountEnv(base, repoUrl),
        ref.host,
        'x-access-token',
        app.token,
      );
      const openedFor = ownerUserId
        ? link?.login
          ? `@${link.login}`
          : ((await this.deps.userName?.(ownerUserId).catch(() => null)) ?? undefined)
        : undefined;
      return { ...spawn, source: 'app', ...(openedFor ? { openedFor } : {}) };
    }
    if (this.hasAccount(repoUrl, base)) {
      return { ...(await ghAccountSpawnEnv(base, repoUrl)), source: 'account' };
    }
    if (!this.deps.hasUsers()) {
      return { ...(await ghAccountSpawnEnv(base, repoUrl)), source: 'default' };
    }
    throw this.noCredential(repoUrl);
  }
}

const SLOT = Symbol.for('agentbox.relay.githubCredentials');
type Slot = { [SLOT]?: GitHubCredentials | null };

/**
 * Install (or, with null, remove) the process-wide resolver. The hub calls this
 * once at boot; kept on `globalThis` so every bundle of this module in the
 * process (the hub server, the relay it hosts) sees the same one.
 */
export function installGitHubCredentials(resolver: GitHubCredentials | null): void {
  (globalThis as Slot)[SLOT] = resolver;
}

export function activeGitHubCredentials(): GitHubCredentials | null {
  return (globalThis as Slot)[SLOT] ?? null;
}

/**
 * The env for a git spawn acting for `repoUrl`: the installed resolver's
 * answer, or today's account pin when none is installed.
 */
export async function hubGitEnv(
  base: NodeJS.ProcessEnv,
  repoUrl: string | undefined,
): Promise<NodeJS.ProcessEnv> {
  const resolver = activeGitHubCredentials();
  if (!resolver) return gitAccountEnv(base, repoUrl ?? '');
  return (await resolver.gitEnv(base, repoUrl)).env;
}

/** Credit line a PR body gets when the App opened it for someone. */
export function openedForLine(openedFor: string): string {
  return `Opened for ${openedFor} by agentbox.`;
}

/**
 * `args` of a `gh pr create` with the credit line added to its body: appended
 * to `--body`/`-b`, or a new `--body` when the call gives none. A body file
 * (`--body-file`/`-F`) is left alone. Any other gh call is returned unchanged.
 */
export function withOpenedFor(args: readonly string[], openedFor: string): string[] {
  const out = [...args];
  const pr = out.indexOf('pr');
  if (pr === -1 || out[pr + 1] !== 'create') return out;
  const line = openedForLine(openedFor);
  for (let i = pr + 2; i < out.length; i++) {
    const a = out[i]!;
    if ((a === '--body' || a === '-b') && i + 1 < out.length) {
      out[i + 1] = joinBody(out[i + 1]!, line);
      return out;
    }
    if (a.startsWith('--body=')) {
      out[i] = `--body=${joinBody(a.slice('--body='.length), line)}`;
      return out;
    }
    if (a === '--body-file' || a.startsWith('--body-file=') || a === '-F') return out;
  }
  out.push('--body', line);
  return out;
}

function joinBody(body: string, line: string): string {
  return body.trim().length > 0 ? `${body}\n\n${line}` : line;
}
