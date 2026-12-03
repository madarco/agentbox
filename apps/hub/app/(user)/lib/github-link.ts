// A person's link to GitHub: a user-to-server token of the hub's GitHub App,
// authorized through the device flow. PRs, comments and `gh` in that person's
// boxes run with it. Clone, fetch and push never do: they use the App's
// installation token for the repo.
//
// Stored per user, `0600`, under the hub's state folder: the access and refresh
// tokens, their absolute expiries, the GitHub login and id, and the id-form
// noreply address. Never the private email. Only the App's client id is sent to
// GitHub; the hub holds no client secret.
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STATE_DIR, withFileLock } from '@agentbox/config';
import { maskTokens, type GitHubAppConfig } from '@agentbox/relay/control-plane';

/** Refresh when this much or less of the access token's life is left. */
export const REFRESH_BEFORE_MS = 10 * 60 * 1000;

export interface GitHubLinkRecord {
  version: 1;
  login: string;
  id: number;
  /** `<id>+<login>@users.noreply.github.com`, the address commits link by. */
  noreply: string;
  accessToken: string;
  /** ISO; absent when the App does not expire user tokens. */
  accessTokenExpiresAt?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: string;
  linkedAt: string;
  refreshedAt?: string;
  /** The refresh chain broke: the person must authorize again. */
  needsReauth?: boolean;
}

export interface GitHubLinkDeps {
  /** Folder holding `users/<id>/github.json`; default the hub's state folder. */
  dir?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The App config; null when the hub has none. */
  app: () => GitHubAppConfig | null;
  /** Floor of the device-flow poll interval (tests); default GitHub's 5 s. */
  minPollMs?: number;
}

const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function noreplyAddress(id: number, login: string): string {
  return `${String(id)}+${login}@users.noreply.github.com`;
}

/** `https://github.com` for the public API, `https://<host>` for GHES. */
export function oauthBase(cfg: Pick<GitHubAppConfig, 'apiBaseUrl'>): string {
  const api = (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
  try {
    const url = new URL(api);
    if (url.hostname === 'api.github.com') return 'https://github.com';
    if (url.hostname.startsWith('api.')) return `${url.protocol}//${url.hostname.slice(4)}`;
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'https://github.com';
  }
}

function apiBase(cfg: Pick<GitHubAppConfig, 'apiBaseUrl'>): string {
  return (cfg.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
}

const ghHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'agentbox-hub',
});

export class GitHubLinkError extends Error {
  readonly code: 'not_configured' | 'invalid_request' | 'upstream';
  constructor(code: GitHubLinkError['code'], message: string) {
    super(message);
    this.name = 'GitHubLinkError';
    this.code = code;
  }
}

/** The shape of GitHub's token endpoint answer (success or error, both HTTP 200). */
interface TokenAnswer {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

export interface DeviceSession {
  userCode: string;
  verificationUri: string;
  expiresAt: string;
  state: 'pending' | 'linked' | 'denied' | 'expired' | 'failed';
  error?: string;
}

export interface GitHubReach {
  installations: Array<{ account: string; repositories: string[]; all: boolean }>;
}

function viewOf(s: DeviceSession): DeviceSession {
  return {
    userCode: s.userCode,
    verificationUri: s.verificationUri,
    expiresAt: s.expiresAt,
    state: s.state,
    ...(s.error ? { error: s.error } : {}),
  };
}

export class GitHubLinks {
  private readonly dir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sessions = new Map<string, DeviceSession & { cancel: () => void }>();

  constructor(private readonly deps: GitHubLinkDeps) {
    this.dir = deps.dir ?? join(STATE_DIR, 'hub');
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  pathFor(userId: string): string {
    if (!USER_ID_RE.test(userId)) throw new GitHubLinkError('invalid_request', 'bad user id');
    return join(this.dir, 'users', userId, 'github.json');
  }

  private app(): GitHubAppConfig & { clientId: string } {
    const cfg = this.deps.app();
    if (!cfg) {
      throw new GitHubLinkError('not_configured', 'this hub has no GitHub App configured');
    }
    if (!cfg.clientId) {
      throw new GitHubLinkError(
        'not_configured',
        "this hub's GitHub App has no client id (GITHUB_APP_CLIENT_ID): a person cannot link GitHub",
      );
    }
    return cfg as GitHubAppConfig & { clientId: string };
  }

  async read(userId: string): Promise<GitHubLinkRecord | null> {
    try {
      const j = JSON.parse(await readFile(this.pathFor(userId), 'utf8')) as GitHubLinkRecord;
      return typeof j.accessToken === 'string' && typeof j.login === 'string' ? j : null;
    } catch {
      return null;
    }
  }

  /** Atomic `0600` write: a temp file renamed over the old one. */
  private async write(userId: string, rec: GitHubLinkRecord): Promise<void> {
    const path = this.pathFor(userId);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${String(process.pid)}.${String(this.now())}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async tokenRequest(params: Record<string, string>): Promise<TokenAnswer> {
    const res = await this.fetchImpl(`${oauthBase(this.app())}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'agentbox-hub',
      },
      body: JSON.stringify(params),
    });
    if (!res.ok) {
      throw new GitHubLinkError('upstream', `GitHub token endpoint answered ${String(res.status)}`);
    }
    return (await res.json()) as TokenAnswer;
  }

  private expiryIso(seconds: number | undefined): string | undefined {
    return typeof seconds === 'number' && seconds > 0
      ? new Date(this.now() + seconds * 1000).toISOString()
      : undefined;
  }

  /**
   * A usable access token for `userId`, refreshed first when 10 minutes or less
   * are left (or `force`, after a 401). The new pair is stored before it is
   * returned. Null when the person has no link or it needs re-authorization.
   */
  async accessToken(userId: string, opts: { force?: boolean } = {}): Promise<string | null> {
    const path = this.pathFor(userId);
    return withFileLock(path, async () => {
      const rec = await this.read(userId);
      if (!rec || rec.needsReauth) return null;
      const expires = rec.accessTokenExpiresAt ? Date.parse(rec.accessTokenExpiresAt) : Infinity;
      if (!opts.force && expires - this.now() > REFRESH_BEFORE_MS) return rec.accessToken;
      const refreshExpires = rec.refreshTokenExpiresAt
        ? Date.parse(rec.refreshTokenExpiresAt)
        : Infinity;
      if (rec.refreshToken && refreshExpires <= this.now()) {
        await this.write(userId, { ...rec, needsReauth: true });
        return null;
      }
      if (!rec.refreshToken) {
        // A token that never expires has nothing to refresh; a 401 on it is a revoked grant.
        if (!rec.accessTokenExpiresAt && !opts.force) return rec.accessToken;
        await this.write(userId, { ...rec, needsReauth: true });
        return null;
      }
      return this.refreshLocked(userId, rec, true);
    });
  }

  private async refreshLocked(
    userId: string,
    rec: GitHubLinkRecord,
    retryFromStore: boolean,
  ): Promise<string | null> {
    const answer = await this.tokenRequest({
      client_id: this.app().clientId,
      grant_type: 'refresh_token',
      refresh_token: rec.refreshToken ?? '',
    });
    if (answer.access_token) {
      const next: GitHubLinkRecord = {
        ...rec,
        accessToken: answer.access_token,
        ...(answer.refresh_token ? { refreshToken: answer.refresh_token } : {}),
        refreshedAt: new Date(this.now()).toISOString(),
      };
      const accessExp = this.expiryIso(answer.expires_in);
      const refreshExp = this.expiryIso(answer.refresh_token_expires_in);
      if (accessExp) next.accessTokenExpiresAt = accessExp;
      else delete next.accessTokenExpiresAt;
      if (refreshExp) next.refreshTokenExpiresAt = refreshExp;
      delete next.needsReauth;
      await this.write(userId, next);
      return next.accessToken;
    }
    // A replayed (already rotated) refresh token answers
    // `incorrect_client_credentials`: someone else may have refreshed and
    // stored a newer pair. Read it back once before giving up on the link.
    if (retryFromStore) {
      const stored = await this.read(userId);
      if (stored && !stored.needsReauth && stored.refreshToken !== rec.refreshToken) {
        const exp = stored.accessTokenExpiresAt
          ? Date.parse(stored.accessTokenExpiresAt)
          : Infinity;
        if (exp - this.now() > REFRESH_BEFORE_MS) return stored.accessToken;
        return this.refreshLocked(userId, stored, false);
      }
    }
    await this.write(userId, { ...rec, needsReauth: true });
    return null;
  }

  /** GET `path` on the API as `userId`, refreshing once on a 401. */
  private async apiAsUser<T>(userId: string, path: string): Promise<T | null> {
    let token = await this.accessToken(userId);
    if (!token) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.fetchImpl(`${apiBase(this.app())}${path}`, {
        headers: ghHeaders(token),
      });
      if (res.status === 401 && attempt === 0) {
        token = await this.accessToken(userId, { force: true });
        if (!token) return null;
        continue;
      }
      if (!res.ok) {
        throw new GitHubLinkError('upstream', `GitHub ${path} answered ${String(res.status)}`);
      }
      return (await res.json()) as T;
    }
    return null;
  }

  /**
   * Which repos the person reaches through the App right now: their
   * installations and each one's repositories. Never cached, so removal from a
   * GitHub organization shows at once.
   */
  async reach(userId: string): Promise<GitHubReach | null> {
    const list = await this.apiAsUser<{
      installations?: Array<{
        id: number;
        account?: { login?: string };
        repository_selection?: string;
      }>;
    }>(userId, '/user/installations?per_page=100');
    if (!list) return null;
    const installations: GitHubReach['installations'] = [];
    for (const inst of list.installations ?? []) {
      const repos = await this.apiAsUser<{ repositories?: Array<{ full_name?: string }> }>(
        userId,
        `/user/installations/${String(inst.id)}/repositories?per_page=100`,
      );
      installations.push({
        account: inst.account?.login ?? String(inst.id),
        all: inst.repository_selection === 'all',
        repositories: (repos?.repositories ?? [])
          .map((r) => r.full_name ?? '')
          .filter((n) => n.length > 0),
      });
    }
    return { installations };
  }

  /** The person's pending or last device sign-in, if any. */
  session(userId: string): DeviceSession | null {
    const s = this.sessions.get(userId);
    if (!s) return null;
    return viewOf(s);
  }

  /**
   * Start the device flow: GitHub answers a one-time code the person enters at
   * `verificationUri`; the hub polls in the background and stores the link.
   */
  async startDeviceFlow(userId: string): Promise<DeviceSession> {
    this.pathFor(userId);
    const app = this.app();
    this.cancel(userId);
    const res = await this.fetchImpl(`${oauthBase(app)}/login/device/code`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'agentbox-hub',
      },
      body: JSON.stringify({ client_id: app.clientId }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !body.device_code || !body.user_code || !body.verification_uri) {
      const why = body.error_description ?? body.error ?? `HTTP ${String(res.status)}`;
      throw new GitHubLinkError(
        'upstream',
        `GitHub refused the device sign-in (${why}); check that the App has "Enable Device Flow" on`,
      );
    }
    let stopped = false;
    const session: DeviceSession & { cancel: () => void } = {
      userCode: body.user_code,
      verificationUri: body.verification_uri,
      expiresAt: new Date(this.now() + (body.expires_in ?? 900) * 1000).toISOString(),
      state: 'pending',
      cancel: () => {
        stopped = true;
      },
    };
    this.sessions.set(userId, session);
    const deviceCode = body.device_code;
    const floor = this.deps.minPollMs ?? 5000;
    let intervalMs = Math.max(floor, (body.interval ?? 5) * 1000);
    const poll = async (): Promise<void> => {
      while (!stopped) {
        await new Promise((r) => setTimeout(r, intervalMs));
        if (stopped) return;
        if (this.now() > Date.parse(session.expiresAt)) {
          session.state = 'expired';
          return;
        }
        let answer: TokenAnswer;
        try {
          answer = await this.tokenRequest({
            client_id: app.clientId,
            device_code: deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          });
        } catch {
          continue;
        }
        if (stopped) return;
        if (answer.error === 'authorization_pending') continue;
        if (answer.error === 'slow_down') {
          intervalMs = Math.max(floor, (answer.interval ?? intervalMs / 1000 + 5) * 1000);
          continue;
        }
        if (answer.error === 'expired_token') {
          session.state = 'expired';
          return;
        }
        if (answer.error === 'access_denied') {
          session.state = 'denied';
          return;
        }
        if (!answer.access_token) {
          session.state = 'failed';
          session.error = answer.error_description ?? answer.error ?? 'no token in the answer';
          return;
        }
        try {
          await this.storeNewLink(userId, answer);
          session.state = 'linked';
        } catch (err) {
          session.state = 'failed';
          session.error = maskTokens(err instanceof Error ? err.message : String(err));
        }
        return;
      }
    };
    void poll();
    return viewOf(session);
  }

  private async storeNewLink(userId: string, answer: TokenAnswer): Promise<void> {
    const token = answer.access_token!;
    const res = await this.fetchImpl(`${apiBase(this.app())}/user`, { headers: ghHeaders(token) });
    if (!res.ok)
      throw new GitHubLinkError('upstream', `GitHub /user answered ${String(res.status)}`);
    const user = (await res.json()) as { login?: string; id?: number };
    if (!user.login || typeof user.id !== 'number') {
      throw new GitHubLinkError('upstream', 'GitHub /user answered no login');
    }
    const now = new Date(this.now()).toISOString();
    const rec: GitHubLinkRecord = {
      version: 1,
      login: user.login,
      id: user.id,
      noreply: noreplyAddress(user.id, user.login),
      accessToken: token,
      ...(answer.refresh_token ? { refreshToken: answer.refresh_token } : {}),
      linkedAt: now,
    };
    const accessExp = this.expiryIso(answer.expires_in);
    const refreshExp = this.expiryIso(answer.refresh_token_expires_in);
    if (accessExp) rec.accessTokenExpiresAt = accessExp;
    if (refreshExp) rec.refreshTokenExpiresAt = refreshExp;
    await withFileLock(this.pathFor(userId), () => this.write(userId, rec));
  }

  cancel(userId: string): void {
    const s = this.sessions.get(userId);
    if (s) {
      s.cancel();
      this.sessions.delete(userId);
    }
  }

  /**
   * Forget the link on this hub. The grant stays listed under the person's
   * GitHub settings (revoking it there needs the App's client secret, which
   * the hub does not hold), so the docs tell them where to revoke it.
   */
  async remove(userId: string): Promise<boolean> {
    this.cancel(userId);
    const path = this.pathFor(userId);
    return withFileLock(path, async () => {
      const had = (await this.read(userId)) !== null;
      await rm(path, { force: true });
      return had;
    });
  }
}
