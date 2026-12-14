// OAuth for `hub`-placement MCP servers (docs/mcp-servers-plan.md, "Phase 2
// implementation notes"): the hub runs the authorization-code flow once per
// server, keeps the tokens in custody (`mcp/oauth/<name>.json`, admin-only,
// never served) and refreshes them. A pending flow lives here in memory.
import {
  buildAuthorizeUrl,
  guardedFetch,
  createPkce,
  discoverOAuth,
  exchangeOAuthCode,
  mcpOauthPath,
  McpOAuthError,
  oauthState,
  oauthTokenExpired,
  refreshOAuthTokens,
  registerOAuthClient,
  resolveMcpValues,
  type FetchLike,
  type McpLibraryStore,
  type McpOAuthRecord,
  type McpServerDef,
  type ResolveHost,
} from '@agentbox/core';
import type { McpAuthReason } from './upstream-hub';

/** How long a started login may wait for its callback. */
export const MCP_OAUTH_FLOW_TTL_MS = 10 * 60_000;
/** The hub's callback path, on its public URL or its own loopback listener. */
export const MCP_OAUTH_CALLBACK_PATH = '/api/v1/mcp/oauth/callback';

interface PendingFlow {
  name: string;
  verifier: string;
  record: McpOAuthRecord;
  expiresAt: number;
  /** A callback took this state: any other is refused. */
  claimed?: boolean;
  done?: { ok: boolean; error?: string };
}

export type McpAuthState =
  | { kind: 'none' }
  | { kind: 'oauth'; state: 'connected' | 'login' | 'expired'; connectedAt?: string };

export interface McpOAuthFlowsDeps {
  store: () => McpLibraryStore | null;
  fetch?: FetchLike;
  /** DNS for the fetch guard (tests stub it). */
  resolve?: ResolveHost;
  /** The hub's own base URL for the callback: public when it has one, else its loopback. */
  callbackBase: () => string;
  log: (line: string) => void;
}

function parseRecord(data: Buffer): McpOAuthRecord | null {
  try {
    const v = JSON.parse(data.toString('utf8')) as McpOAuthRecord;
    return typeof v.clientId === 'string' && typeof v.redirectUri === 'string' ? v : null;
  } catch {
    return null;
  }
}

export class McpOAuthFlows {
  private readonly pending = new Map<string, PendingFlow>();
  /** name -> what the last upstream answer said about the credentials. */
  private readonly needs = new Map<string, McpAuthReason>();
  /** One refresh per server at a time: a rotated refresh token is single-use. */
  private readonly refreshing = new Map<string, Promise<string | null>>();
  /** name -> the challenge of the last 401, for discovery. */
  private readonly challenges = new Map<string, string | null>();

  constructor(private readonly deps: McpOAuthFlowsDeps) {}

  /**
   * Every OAuth request goes through the guard: only the server's configured
   * origin is trusted as is, every discovered endpoint must be public https.
   */
  private fetchFn(serverUrl: string): FetchLike {
    return guardedFetch(this.deps.fetch ?? ((input, init) => fetch(input, init)), {
      trustedUrl: serverUrl,
      ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
    });
  }

  /** One writer of a server's `mcp/oauth/<name>.json` at a time (finish, refresh, logout). */
  private readonly writeLocks = new Map<string, Promise<unknown>>();

  private withWriteLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(name) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.writeLocks.set(name, tail);
    void tail.then(() => {
      if (this.writeLocks.get(name) === tail) this.writeLocks.delete(name);
    });
    return run;
  }

  private requireStore(): McpLibraryStore {
    const store = this.deps.store();
    if (!store) throw new McpOAuthError('the hub has no custody store');
    return store;
  }

  async read(name: string): Promise<McpOAuthRecord | null> {
    const found = await this.requireStore().get(mcpOauthPath(name));
    return found ? parseRecord(found.data) : null;
  }

  private async write(name: string, rec: McpOAuthRecord): Promise<void> {
    await this.requireStore().put(mcpOauthPath(name), Buffer.from(JSON.stringify(rec), 'utf8'));
  }

  /**
   * A usable access token for `def`, refreshed when expired; null when the
   * server has no OAuth login on this hub (then it is called with its headers
   * alone, and a 401 asks for a login).
   */
  async accessToken(def: McpServerDef): Promise<string | null> {
    const rec = await this.read(def.name);
    if (!rec?.tokens || rec.url !== def.url) return null;
    if (!oauthTokenExpired(rec.tokens)) return rec.tokens.accessToken;
    return this.refresh(def, rec);
  }

  /**
   * `rejected`: the access token the upstream just answered 401 to. It is
   * refreshed even though its expiry has not come (revoked, rotated early).
   */
  private refresh(
    def: McpServerDef,
    rec: McpOAuthRecord,
    rejected?: string,
  ): Promise<string | null> {
    const running = this.refreshing.get(def.name);
    if (running) return running;
    const p = (async () => {
      // Another caller may have refreshed while this one waited for the lock.
      const current = (await this.read(def.name)) ?? rec;
      if (
        current.tokens &&
        !oauthTokenExpired(current.tokens) &&
        current.tokens.accessToken !== rejected
      ) {
        return current.tokens.accessToken;
      }
      if (!current.tokens?.refreshToken) {
        this.needs.set(def.name, 'expired');
        return null;
      }
      try {
        const used = current.tokens.refreshToken;
        const tokens = await refreshOAuthTokens(current, this.fetchFn(current.url));
        return await this.withWriteLock(def.name, async () => {
          // Re-read: a logout meanwhile must stay a logout, and a newer login
          // (or refresh) must not be overwritten with these tokens.
          const now = await this.read(def.name);
          if (!now) return null;
          if (now.tokens?.refreshToken !== used) return now.tokens?.accessToken ?? null;
          await this.write(def.name, { ...now, tokens });
          this.needs.delete(def.name);
          this.deps.log(`mcp: refreshed the OAuth token of ${def.name}`);
          return tokens.accessToken;
        });
      } catch (err) {
        this.needs.set(def.name, 'expired');
        this.deps.log(
          `mcp: refreshing the OAuth token of ${def.name} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    })().finally(() => this.refreshing.delete(def.name));
    this.refreshing.set(def.name, p);
    return p;
  }

  /**
   * The upstream answered 401. True when a retry may succeed (the token was
   * refreshed); otherwise the server is marked as needing a login.
   */
  async onUnauthorized(def: McpServerDef, challenge: string | null): Promise<boolean> {
    this.challenges.set(def.name, challenge);
    const rec = await this.read(def.name).catch(() => null);
    if (rec?.tokens?.refreshToken && rec.url === def.url) {
      if (await this.refresh(def, rec, rec.tokens.accessToken)) return true;
    }
    this.needs.set(def.name, rec?.tokens ? 'expired' : 'login');
    return false;
  }

  noteOk(name: string): void {
    this.needs.delete(name);
  }

  noteNeedsAuth(name: string, reason: McpAuthReason): void {
    this.needs.set(name, reason);
  }

  /** What the tray and the web show: `missing` (a secret), `login`, `expired`, or nothing. */
  async needsAuth(def: McpServerDef): Promise<McpAuthReason | null> {
    const store = this.deps.store();
    if (store) {
      const resolved = await resolveMcpValues(store, def).catch(() => null);
      if (resolved && resolved.missing.length > 0) return 'missing';
    }
    const known = this.needs.get(def.name);
    if (known) return known;
    const rec = await this.read(def.name).catch(() => null);
    if (
      rec?.tokens &&
      rec.url === def.url &&
      oauthTokenExpired(rec.tokens) &&
      !rec.tokens.refreshToken
    ) {
      return 'expired';
    }
    return null;
  }

  async authState(def: McpServerDef): Promise<McpAuthState> {
    const rec = await this.read(def.name).catch(() => null);
    const need = this.needs.get(def.name);
    if (!rec && need !== 'login') return { kind: 'none' };
    if (!rec?.tokens || rec.url !== def.url) return { kind: 'oauth', state: 'login' };
    if (need === 'expired' || need === 'login') return { kind: 'oauth', state: need };
    return {
      kind: 'oauth',
      state: 'connected',
      ...(rec.connectedAt ? { connectedAt: rec.connectedAt } : {}),
    };
  }

  /** Begin a login: discovery, a registered client, PKCE, the authorize URL. */
  async start(
    def: McpServerDef,
  ): Promise<{ authorizeUrl: string; state: string; redirectUri: string; expiresAt: string }> {
    if (def.placement !== 'hub' || !def.url) {
      throw new McpOAuthError(`MCP server '${def.name}' is not a remote server in hub placement`);
    }
    this.expire();
    const fetchFn = this.fetchFn(def.url);
    let challenge = this.challenges.get(def.name) ?? null;
    if (challenge === null) {
      // Ask the server for its challenge: an unauthenticated initialize.
      try {
        const res = await fetchFn(def.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'agentbox-hub', version: '1' },
            },
          }),
          signal: AbortSignal.timeout(15_000),
        });
        challenge = res.headers.get('www-authenticate');
        await res.body?.cancel().catch(() => undefined);
      } catch {
        // Discovery falls back to the well-known paths.
      }
    }
    const discovery = await discoverOAuth(def.url, challenge, fetchFn);
    const redirectUri = `${this.deps.callbackBase().replace(/\/+$/, '')}${MCP_OAUTH_CALLBACK_PATH}`;
    const store = this.requireStore();
    const manual = await resolveMcpValues(store, {
      name: def.name,
      env: { id: { secret: 'OAUTH_CLIENT_ID' }, secret: { secret: 'OAUTH_CLIENT_SECRET' } },
    });
    const previous = await this.read(def.name);
    let client: { clientId: string; clientSecret?: string };
    if (manual.env.id) {
      client = {
        clientId: manual.env.id,
        ...(manual.env.secret ? { clientSecret: manual.env.secret } : {}),
      };
    } else if (
      previous &&
      previous.redirectUri === redirectUri &&
      previous.authServer.token_endpoint === discovery.authServer.token_endpoint
    ) {
      client = {
        clientId: previous.clientId,
        ...(previous.clientSecret ? { clientSecret: previous.clientSecret } : {}),
      };
    } else {
      client = await registerOAuthClient(
        discovery.authServer,
        redirectUri,
        'AgentBox hub',
        fetchFn,
      );
    }
    const pkce = createPkce();
    const state = oauthState();
    const record: McpOAuthRecord = {
      ...client,
      redirectUri,
      resource: discovery.resource,
      authServer: discovery.authServer,
      url: def.url,
    };
    const expiresAt = Date.now() + MCP_OAUTH_FLOW_TTL_MS;
    this.pending.set(state, { name: def.name, verifier: pkce.verifier, record, expiresAt });
    return {
      authorizeUrl: buildAuthorizeUrl({
        meta: discovery.authServer,
        clientId: client.clientId,
        redirectUri,
        state,
        challenge: pkce.challenge,
        resource: discovery.resource,
        // Only what the resource asks for: requesting every scope the
        // authorization server supports over-asks, and some refuse it.
        ...(discovery.scopes ? { scopes: discovery.scopes } : {}),
      }),
      state,
      redirectUri,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  /**
   * Finish a login with the callback's `state` and `code`. The state is
   * single-use and names the server; `name`, when given, must match it.
   */
  async finish(input: {
    state: string;
    code?: string;
    error?: string;
    /** RFC 9207: the issuer the authorization server says answered, when it says. */
    iss?: string;
    name?: string;
  }): Promise<{ name: string }> {
    this.expire();
    const flow = this.pending.get(input.state);
    if (!flow || flow.done || flow.claimed || flow.expiresAt <= Date.now()) {
      throw new McpOAuthError('this login is unknown or expired: start it again');
    }
    if (input.name !== undefined && input.name !== flow.name) {
      throw new McpOAuthError(`this login is for '${flow.name}', not '${input.name}'`);
    }
    // Claimed before the exchange is awaited: a second callback with the same
    // state is refused instead of racing this one.
    flow.claimed = true;
    try {
      const issuer = flow.record.authServer.issuer;
      if (
        input.iss !== undefined &&
        (!issuer || input.iss.replace(/\/+$/, '') !== issuer.replace(/\/+$/, ''))
      ) {
        throw new McpOAuthError('the callback names another authorization server (iss)');
      }
      if (input.error) throw new McpOAuthError(`the authorization server refused: ${input.error}`);
      if (!input.code) throw new McpOAuthError('the callback carries no code');
      // The code goes only to the token endpoint of the server this state was started with.
      const tokens = await exchangeOAuthCode(
        flow.record,
        input.code,
        flow.verifier,
        this.fetchFn(flow.record.url),
      );
      await this.withWriteLock(flow.name, () =>
        this.write(flow.name, {
          ...flow.record,
          tokens,
          connectedAt: new Date().toISOString(),
        }),
      );
      this.needs.delete(flow.name);
      this.challenges.delete(flow.name);
      flow.done = { ok: true };
      this.deps.log(`mcp: ${flow.name} connected over OAuth`);
      return { name: flow.name };
    } catch (err) {
      flow.done = { ok: false, error: err instanceof Error ? err.message : String(err) };
      throw err;
    }
  }

  /** Where a started login stands (the CLI polls this). */
  status(state: string): {
    name: string;
    status: 'waiting' | 'connected' | 'failed' | 'expired';
    error?: string;
  } | null {
    const flow = this.pending.get(state);
    if (!flow) return null;
    if (flow.done) {
      return flow.done.ok
        ? { name: flow.name, status: 'connected' }
        : {
            name: flow.name,
            status: 'failed',
            ...(flow.done.error ? { error: flow.done.error } : {}),
          };
    }
    if (flow.expiresAt <= Date.now()) return { name: flow.name, status: 'expired' };
    return { name: flow.name, status: 'waiting' };
  }

  /** Forget a server's login (remove its tokens). */
  async logout(name: string): Promise<boolean> {
    this.needs.delete(name);
    return this.withWriteLock(name, () => this.requireStore().delete(mcpOauthPath(name)));
  }

  private expire(): void {
    const now = Date.now();
    for (const [state, flow] of this.pending) {
      // Keep a finished flow a little longer so a poller sees its outcome.
      if (flow.expiresAt + MCP_OAUTH_FLOW_TTL_MS <= now) this.pending.delete(state);
    }
  }
}
