import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * GitHub App token leasing for the hosted control plane.
 *
 * The control plane holds only the App's private key + id — never a long-lived
 * PAT and never a box's repo. On an approved push it mints a short-lived
 * **installation access token** scoped to the SINGLE box repo (minimal perms)
 * and hands it to the box, which pushes to GitHub directly. GitHub installation
 * tokens always expire in ≤1h and are repo-scoped, so a compromised box yields
 * at most a 1h single-repo credential. The token is never persisted (in-memory
 * cache only; re-minted on a cold start — two cheap API calls).
 *
 * `fetch` (Node 20+) is used directly — no SDK dependency.
 */

export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
  /**
   * The App's client id (`Iv23...`): what a person's device-flow sign-in and the
   * refresh of their user token send. No client secret is ever needed.
   */
  clientId?: string;
  /** API base; defaults to https://api.github.com (override for GHES). */
  apiBaseUrl?: string;
}

export interface LeasedToken {
  token: string;
  /** ISO-8601 expiry as returned by GitHub. */
  expiresAt: string;
}

/** Where a hub keeps its App settings when they are not in the environment. */
export const GITHUB_APP_FILE_ENV = 'AGENTBOX_GITHUB_APP_FILE';

export function githubAppFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env[GITHUB_APP_FILE_ENV] || join(homedir(), '.agentbox', 'hub', 'github-app.json');
}

function decodePem(key: string): string | null {
  if (key.includes('BEGIN')) return key;
  try {
    const decoded = Buffer.from(key, 'base64').toString('utf8');
    return decoded.includes('BEGIN') ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * The App settings in the `0600` file `{ appId, clientId?, privateKey?,
 * privateKeyPath?, apiBaseUrl? }`, or null when there is none.
 */
function readGitHubAppFile(path: string): GitHubAppConfig | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const appId = typeof j.appId === 'string' || typeof j.appId === 'number' ? String(j.appId) : '';
    let key = typeof j.privateKey === 'string' ? j.privateKey : '';
    if (!key && typeof j.privateKeyPath === 'string') key = readFileSync(j.privateKeyPath, 'utf8');
    const pem = key ? decodePem(key) : null;
    if (!appId || !pem) return null;
    return {
      appId,
      privateKeyPem: pem,
      ...(typeof j.clientId === 'string' && j.clientId ? { clientId: j.clientId } : {}),
      ...(typeof j.apiBaseUrl === 'string' && j.apiBaseUrl ? { apiBaseUrl: j.apiBaseUrl } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Load the App config, or null when not configured: the environment first
 * (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY`, raw or base64 PEM, plus
 * `GITHUB_APP_CLIENT_ID`), else the hub's `github-app.json`.
 */
export function loadGitHubAppConfig(env: NodeJS.ProcessEnv = process.env): GitHubAppConfig | null {
  const appId = env.GITHUB_APP_ID;
  const key = env.GITHUB_APP_PRIVATE_KEY;
  const envPem = appId && key ? decodePem(key) : null;
  if (appId && envPem) {
    const pem = envPem;
    const apiBaseUrl = env.GITHUB_API_URL || undefined;
    const clientId = env.GITHUB_APP_CLIENT_ID || undefined;
    return {
      appId,
      privateKeyPem: pem,
      ...(clientId ? { clientId } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    };
  }
  const fromFile = readGitHubAppFile(githubAppFilePath(env));
  if (!fromFile) return null;
  const clientId = fromFile.clientId ?? (env.GITHUB_APP_CLIENT_ID || undefined);
  return { ...fromFile, ...(clientId ? { clientId } : {}) };
}

/** The web host the App's API base belongs to (`github.com` for the public API). */
export function githubAppHost(cfg: Pick<GitHubAppConfig, 'apiBaseUrl'>): string {
  const base = cfg.apiBaseUrl ?? 'https://api.github.com';
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host.startsWith('api.') ? host.slice(4) : host;
  } catch {
    return 'github.com';
  }
}

/**
 * What every repo-scoped installation token asks for. `workflows` lets a push
 * that touches `.github/workflows/` through; without it GitHub refuses it.
 */
export const INSTALLATION_TOKEN_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  workflows: 'write',
} as const;

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * Mint the App JWT (RS256). `exp` is well under GitHub's 10-minute ceiling;
 * `iat` is backdated 60s to tolerate clock skew. Exported for unit testing.
 */
export function appJwt(cfg: GitHubAppConfig, nowMs: number = Date.now()): string {
  const now = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.appId }));
  const signingInput = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(cfg.privateKeyPem);
  return `${signingInput}.${b64url(signature)}`;
}

type FetchLike = typeof fetch;

export interface GitHubAppLeaserOptions {
  /** Inject a fetch impl (tests). Defaults to the global fetch. */
  fetchImpl?: FetchLike;
  /** Inject a clock (tests). Defaults to Date.now. */
  now?: () => number;
  /** Where a one-time warning goes (a missing App permission). Default stderr. */
  log?: (line: string) => void;
}

interface CacheEntry {
  token: string;
  expiresAt: string;
  expiresAtMs: number;
}

const RENEW_BEFORE_MS = 5 * 60 * 1000; // re-mint when <5 min of life remains
/**
 * How long a found installation id is trusted. A missing one is never cached:
 * installing the App must take effect on the next try.
 */
const INSTALLATION_TTL_MS = 5 * 60 * 1000;

/**
 * Leases (and caches) repo-scoped installation tokens. One instance per relay
 * server. The cache key is `owner/repo`; a token is reused until it is within
 * RENEW_BEFORE_MS of expiry.
 */
export class GitHubAppLeaser {
  private readonly cfg: GitHubAppConfig;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly apiBase: string;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly installationIds = new Map<string, { id: number; at: number }>();
  private readonly warnedNoWorkflows = new Set<number>();
  private readonly log: (line: string) => void;

  constructor(cfg: GitHubAppConfig, opts: GitHubAppLeaserOptions = {}) {
    this.cfg = cfg;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((line) => process.stderr.write(`agentbox: ${line}\n`));
    this.apiBase = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  }

  private headers(jwt: string): Record<string, string> {
    return {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'agentbox-relay',
    };
  }

  /**
   * Resolve the installation id for `owner/repo`, or null when the App is not
   * installed on it (404). Caches positive lookups. Non-404 errors throw.
   */
  private async lookupInstallationId(owner: string, repo: string): Promise<number | null> {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = this.installationIds.get(key);
    if (cached !== undefined && this.now() - cached.at < INSTALLATION_TTL_MS) return cached.id;
    const jwt = appJwt(this.cfg, this.now());
    const res = await this.fetchImpl(`${this.apiBase}/repos/${owner}/${repo}/installation`, {
      headers: this.headers(jwt),
    });
    if (res.status === 404) {
      this.installationIds.delete(key);
      return null;
    }
    if (!res.ok) {
      throw new Error(`GET installation for ${key} → ${String(res.status)}`);
    }
    const body = (await res.json()) as { id?: number };
    if (typeof body.id !== 'number') throw new Error('installation response missing id');
    this.installationIds.set(key, { id: body.id, at: this.now() });
    return body.id;
  }

  private async installationId(owner: string, repo: string): Promise<number> {
    const id = await this.lookupInstallationId(owner, repo);
    if (id === null) throw new Error(`GitHub App is not installed on ${owner}/${repo}`);
    return id;
  }

  /** Whether the App is installed on `owner/repo` — no token is minted. */
  async isRepoInstalled(owner: string, repo: string): Promise<boolean> {
    return (await this.lookupInstallationId(owner, repo)) !== null;
  }

  /**
   * Mint (or return a cached) installation token scoped to the single repo with
   * {@link INSTALLATION_TOKEN_PERMISSIONS}. Throws on any GitHub error.
   */
  async leaseRepoToken(owner: string, repo: string): Promise<LeasedToken> {
    const key = `${owner}/${repo}`.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAtMs - this.now() > RENEW_BEFORE_MS) {
      return { token: cached.token, expiresAt: cached.expiresAt };
    }
    const id = await this.installationId(owner, repo);
    const mint = (permissions: Record<string, string>): Promise<Response> =>
      this.fetchImpl(`${this.apiBase}/app/installations/${String(id)}/access_tokens`, {
        method: 'POST',
        headers: {
          ...this.headers(appJwt(this.cfg, this.now())),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ repositories: [repo], permissions }),
      });
    let res = await mint(INSTALLATION_TOKEN_PERMISSIONS);
    if (res.status === 422) {
      // The App (or this installation) was not granted `workflows`: every
      // other push still works without it, so mint without and say so once.
      const retry = await mint({
        contents: INSTALLATION_TOKEN_PERMISSIONS.contents,
        pull_requests: INSTALLATION_TOKEN_PERMISSIONS.pull_requests,
      });
      if (retry.ok) {
        if (!this.warnedNoWorkflows.has(id)) {
          this.warnedNoWorkflows.add(id);
          this.log(
            `GitHub App ${this.cfg.appId} installation ${String(id)} has no "workflows" permission: ` +
              'pushes that change .github/workflows/ will be refused (the App owner can grant it)',
          );
        }
        res = retry;
      }
    }
    if (!res.ok) {
      // 422 names a permission the App itself lacks (e.g. `workflows`): only
      // the App's owner can grant it, so say which.
      const detail =
        res.status === 422
          ? `: ${await res.text().catch(() => '')}`.slice(0, 300).replace(/\s+/g, ' ')
          : '';
      throw new Error(
        `failed to mint installation token for ${owner}/${repo} (→ ${String(res.status)})${detail}`,
      );
    }
    const body = (await res.json()) as { token?: string; expires_at?: string };
    if (!body.token || !body.expires_at)
      throw new Error('access_tokens response missing token/expires_at');
    this.cache.set(key, {
      token: body.token,
      expiresAt: body.expires_at,
      expiresAtMs: Date.parse(body.expires_at),
    });
    return { token: body.token, expiresAt: body.expires_at };
  }
}
