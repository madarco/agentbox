// The hub's side of a `hub`-placement MCP server (docs/mcp-servers-plan.md,
// Phase 2): one upstream client session per (box, server), the server's real
// headers or the hub-held OAuth token added here and never sent to the box, the
// tool policy and its approvals, and the audit. The relay routes a box's
// `mcp.message {server}` to `handle`; the (mcp) procedures call `test`,
// `listTools` and `calls`.
import {
  guardedFetch,
  McpUpstreamError,
  McpUpstreamSession,
  mcpApprovalBudgetMs,
  mcpForwardTimeoutMs,
  resolveMcpValues,
  resolveToolPolicy,
  summarizeToolArguments,
  type FetchLike,
  type JsonRpcMessage,
  type McpBoxScope,
  type McpCallAudit,
  type McpCallDecision,
  type McpInitializeResult,
  type McpLibraryStore,
  type McpProxyHandler,
  type McpServerDef,
  type McpToolPolicyResult,
  type ResolveHost,
} from '@agentbox/core';
import type { McpOAuthFlows } from './oauth-flows';

/** Close a box's session after this long without a message. */
export const MCP_SESSION_IDLE_MS = 10 * 60_000;
const SWEEP_MS = 60_000;
/**
 * Opening a session is shared by every message that arrives meanwhile, so it
 * runs on its own bound, not on the signal of whichever message came first.
 */
const OPEN_TIMEOUT_MS = 60_000;
/** Probe sessions (`test`, the tools route) are keyed under this box id. */
const PROBE_PREFIX = 'test:';
/** A call naming a tool the session does not know re-lists at most this often. */
const RELIST_MIN_MS = 60_000;

/** `p`, unless `signal` aborts first. */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

const CALLS_KEPT = 200;

/** One audited `tools/call`: never its arguments or result. */
export interface McpCallRecord {
  at: string;
  boxId: string;
  boxName: string;
  server: string;
  tool: string;
  decision: McpCallDecision;
  /** The policy rule behind the decision. */
  why: McpToolPolicyResult['why'] | 'unknown-tool' | 'pc-grant';
  durationMs: number;
  /** The upstream failed (an HTTP or transport error), not the tool. */
  error?: string;
  organizationId?: string;
}

export interface McpLiveTool {
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
  policy: McpToolPolicyResult;
}

export interface McpHubProxyDeps {
  store: () => McpLibraryStore | null;
  oauth: McpOAuthFlows;
  fetch?: FetchLike;
  /** DNS for the fetch guard (tests stub it). */
  resolve?: ResolveHost;
  version: string;
  /** False once the box is gone (destroyed or unregistered): its sessions close. */
  boxAlive: (boxId: string) => boolean;
  /** Append to the box's event stream (the relay's store). */
  appendEvent?: (boxId: string, type: string, payload: unknown) => void;
  log: (line: string) => void;
}

interface Tool {
  name: string;
  title?: string;
  description?: string;
  annotations?: Record<string, unknown>;
}

interface SessionEntry {
  session: McpUpstreamSession;
  version: string;
  lastUsed: number;
  init: McpInitializeResult;
  tools: Map<string, Tool>;
  /** When `tools` was last listed in full: a call naming an unknown tool re-lists at most once a minute. */
  listedAt: number;
  /** Every value the box must never see in an approval: header secrets, the bearer. */
  secretValues: string[];
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toolsOf(result: unknown): Tool[] {
  const list = isObject(result) && Array.isArray(result.tools) ? result.tools : [];
  return list
    .filter((t): t is Record<string, unknown> => isObject(t) && typeof t.name === 'string')
    .map((t) => ({
      name: t.name as string,
      ...(typeof t.title === 'string' ? { title: t.title } : {}),
      ...(typeof t.description === 'string' ? { description: t.description } : {}),
      ...(isObject(t.annotations) ? { annotations: t.annotations } : {}),
    }));
}

/**
 * The capabilities a box sees: the upstream's, less what a request/response
 * bridge cannot deliver (list-changed notifications, resource subscriptions,
 * logging messages).
 */
export function boxCapabilities(upstream: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(upstream)) {
    if (k === 'logging') continue;
    if (isObject(v)) {
      const copy: Record<string, unknown> = { ...v };
      delete copy.listChanged;
      delete copy.subscribe;
      out[k] = copy;
    } else out[k] = v;
  }
  return out;
}

function rpcError(id: unknown, code: number, message: string): JsonRpcMessage | null {
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolError(id: string | number, text: string): JsonRpcMessage {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
}

export class McpHubProxy {
  private readonly sessions = new Map<string, Promise<SessionEntry>>();
  /** The sessions whose open has settled: the sweep never waits on one still opening. */
  private readonly ready = new Map<string, SessionEntry>();
  private readonly calls = new Map<string, McpCallRecord[]>();
  private readonly sweeper: NodeJS.Timeout;
  /** server -> its last full tool list, served to members without a live call. */
  private readonly lastTools = new Map<string, { at: string; url: string; tools: Tool[] }>();
  /** server -> the credential values last sent to it, to scrub out of error text. */
  private readonly lastSecrets = new Map<string, string[]>();

  constructor(private readonly deps: McpHubProxyDeps) {
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref();
  }

  /** The relay's `hub` placement handler. */
  readonly handle: McpProxyHandler = (scope, def, message, { signal }) =>
    this.handleMessage(scope, def, message, signal);

  /** Headers for one upstream request: the def's resolved headers and the OAuth bearer. */
  private async headersFor(
    def: McpServerDef,
  ): Promise<{ headers: Record<string, string>; secrets: string[] }> {
    const store = this.deps.store();
    if (!store) throw new Error('the hub has no custody store');
    const resolved = await resolveMcpValues(store, def);
    if (resolved.missing.length > 0) {
      throw new McpNeedsAuth(
        'missing',
        `MCP server '${def.name}' needs its secret${resolved.missing.length > 1 ? 's' : ''} ${resolved.missing.join(', ')}: set ${resolved.missing.length > 1 ? 'them' : 'it'} in the hub (Settings > MCP servers)`,
      );
    }
    const headers = { ...resolved.headers };
    // A header such as `Bearer <key>`: the key alone must be redacted too.
    const secrets = Object.entries(def.headers ?? {})
      .filter(([, v]) => 'secret' in v)
      .map(([k]) => resolved.headers[k])
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => [v, ...v.split(/\s+/).filter((part) => part.length >= 8)]);
    this.lastSecrets.set(def.name, secrets);
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
    if (!hasAuth) {
      const token = await this.deps.oauth.accessToken(def);
      if (token) {
        headers.authorization = `Bearer ${token}`;
        secrets.push(token);
      }
    }
    return { headers, secrets };
  }

  private newSession(def: McpServerDef, secretsOut: string[]): McpUpstreamSession {
    return new McpUpstreamSession({
      url: def.url!,
      transport: def.transport === 'sse' ? 'sse' : 'http',
      fetch: guardedFetch(this.deps.fetch ?? ((input, init) => fetch(input, init)), {
        trustedUrl: def.url!,
        ...(this.deps.resolve ? { resolve: this.deps.resolve } : {}),
      }),
      redact: (text) => this.scrub(def.name, text),
      clientInfo: { name: 'agentbox-hub', version: this.deps.version },
      headers: async () => {
        const { headers, secrets } = await this.headersFor(def);
        for (const s of secrets) if (!secretsOut.includes(s)) secretsOut.push(s);
        return headers;
      },
    });
  }

  /** Open a session, retrying once after a 401 when the OAuth token can be refreshed. */
  private async open(def: McpServerDef, signal?: AbortSignal): Promise<SessionEntry> {
    if (def.transport === 'stdio' || !def.url) {
      throw new Error(
        `MCP server '${def.name}' is a stdio server: the hub runs only remote (http, sse) servers`,
      );
    }
    for (let attempt = 0; ; attempt++) {
      const secretValues: string[] = [];
      const session = this.newSession(def, secretValues);
      try {
        const init = await session.initialize(signal);
        this.deps.oauth.noteOk(def.name);
        return {
          session,
          version: def.version,
          lastUsed: Date.now(),
          init,
          tools: new Map(),
          listedAt: 0,
          secretValues,
        };
      } catch (err) {
        await session.close();
        if (err instanceof McpUpstreamError && err.unauthorized) {
          if (
            attempt === 0 &&
            (await this.deps.oauth.onUnauthorized(def, err.wwwAuthenticate ?? null))
          ) {
            continue;
          }
          throw new McpNeedsAuth(
            'login',
            `MCP server '${def.name}' needs a login on the hub: run \`agentbox mcp login ${def.name}\` (or Connect in Settings > MCP servers)`,
          );
        }
        throw err;
      }
    }
  }

  private key(boxId: string, name: string): string {
    return `${boxId}\0${name}`;
  }

  private async entryFor(
    boxId: string,
    def: McpServerDef,
    signal?: AbortSignal,
  ): Promise<SessionEntry> {
    const k = this.key(boxId, def.name);
    const existing = this.sessions.get(k);
    if (existing) {
      const e = await untilAborted(existing, signal).catch((err: unknown) => {
        if (signal?.aborted) throw err;
        return null;
      });
      if (e && e.version === def.version) {
        e.lastUsed = Date.now();
        return e;
      }
      if (this.sessions.get(k) === existing) {
        this.sessions.delete(k);
        this.ready.delete(k);
      }
      if (e) void e.session.close();
    }
    const opening = this.open(def, AbortSignal.timeout(OPEN_TIMEOUT_MS));
    this.sessions.set(k, opening);
    opening.then(
      (e) => {
        if (this.sessions.get(k) === opening) this.ready.set(k, e);
      },
      () => {
        if (this.sessions.get(k) === opening) this.sessions.delete(k);
      },
    );
    return untilAborted(opening, signal);
  }

  /** Close one session instance; it leaves the map only if it is still the current one. */
  private dropEntry(boxId: string, name: string, entry: SessionEntry): void {
    const k = this.key(boxId, name);
    if (this.ready.get(k) === entry) {
      this.sessions.delete(k);
      this.ready.delete(k);
    }
    void entry.session.close().catch(() => undefined);
  }

  private drop(boxId: string, name: string): void {
    const k = this.key(boxId, name);
    const p = this.sessions.get(k);
    this.sessions.delete(k);
    this.ready.delete(k);
    void p?.then((e) => e.session.close()).catch(() => undefined);
  }

  /** `text` with every credential value last sent to `server` replaced. */
  scrub(server: string, text: string): string {
    let out = text;
    for (const v of this.lastSecrets.get(server) ?? []) {
      if (v.length >= 4) out = out.split(v).join('[redacted]');
    }
    return out;
  }

  /** One request upstream, reopening once when the server forgot the session or the token expired. */
  private async forward(
    boxId: string,
    def: McpServerDef,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<{ entry: SessionEntry; res: JsonRpcMessage }> {
    for (let attempt = 0; ; attempt++) {
      const entry = await this.entryFor(boxId, def, signal);
      try {
        const res = await entry.session.request(method, params, signal);
        return { entry, res };
      } catch (err) {
        // The caller's own abort is not the session's failure: other calls of
        // this box share the session.
        if (signal.aborted) throw err;
        const upstream = err instanceof McpUpstreamError;
        const retry =
          attempt === 0 &&
          upstream &&
          (err.sessionGone ||
            (err.unauthorized &&
              (await this.deps.oauth.onUnauthorized(def, err.wwwAuthenticate ?? null))));
        // Only a transport or HTTP failure ends the session, and only this instance.
        if (upstream || err instanceof TypeError) this.dropEntry(boxId, def.name, entry);
        if (retry) continue;
        if (err instanceof McpUpstreamError && err.unauthorized) {
          throw new McpNeedsAuth(
            'login',
            `MCP server '${def.name}' refused the hub's credentials: log in again (\`agentbox mcp login ${def.name}\`)`,
          );
        }
        throw err;
      }
    }
  }

  private async listAll(
    boxId: string,
    def: McpServerDef,
    signal: AbortSignal,
  ): Promise<SessionEntry> {
    let cursor: string | undefined;
    let entry: SessionEntry | undefined;
    const seen = new Map<string, Tool>();
    for (let page = 0; page < 20; page++) {
      const r = await this.forward(boxId, def, 'tools/list', cursor ? { cursor } : {}, signal);
      entry = r.entry;
      if (r.res.error) throw new Error(`tools/list failed: ${r.res.error.message}`);
      for (const t of toolsOf(r.res.result)) seen.set(t.name, t);
      const next = isObject(r.res.result) ? r.res.result.nextCursor : undefined;
      if (typeof next !== 'string' || next === '') break;
      cursor = next;
    }
    entry!.tools = seen;
    entry!.listedAt = Date.now();
    this.lastTools.set(def.name, {
      at: new Date().toISOString(),
      url: def.url ?? '',
      tools: [...seen.values()],
    });
    return entry!;
  }

  private async handleMessage(
    scope: McpBoxScope,
    def: McpServerDef,
    message: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (!isObject(message) || typeof message.method !== 'string') {
      // A response to a server request: the hub answered those itself.
      return null;
    }
    const id = message.id;
    const isRequest = typeof id === 'string' || typeof id === 'number';
    const method = message.method;
    if (!isRequest) return null; // notifications: the hub's own session sent `initialized`
    try {
      switch (method) {
        case 'initialize': {
          const entry = await this.entryFor(scope.boxId, def, signal);
          const result: Record<string, unknown> = {
            protocolVersion: entry.init.protocolVersion,
            capabilities: boxCapabilities(entry.init.capabilities),
            serverInfo: entry.init.serverInfo ?? { name: def.name, version: 'unknown' },
          };
          if (entry.init.instructions) result.instructions = entry.init.instructions;
          return { jsonrpc: '2.0', id, result };
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list': {
          const params = isObject(message.params) ? message.params : {};
          const { entry, res } = await this.forward(scope.boxId, def, 'tools/list', params, signal);
          if (res.error || !isObject(res.result)) return { ...res, id };
          const tools = Array.isArray(res.result.tools) ? res.result.tools : [];
          for (const t of toolsOf(res.result)) entry.tools.set(t.name, t);
          const visible = tools.filter(
            (t) =>
              isObject(t) &&
              typeof t.name === 'string' &&
              resolveToolPolicy(def.tools, t as { name: string; annotations?: unknown })
                .decision !== 'deny',
          );
          return { jsonrpc: '2.0', id, result: { ...res.result, tools: visible } };
        }
        case 'tools/call':
          return await this.callTool(scope, def, id, message.params, signal);
        default: {
          const { res } = await this.forward(scope.boxId, def, method, message.params, signal);
          return { ...res, id };
        }
      }
    } catch (err) {
      const text = this.scrub(def.name, err instanceof Error ? err.message : String(err));
      if (err instanceof McpNeedsAuth) this.deps.oauth.noteNeedsAuth(def.name, err.reason);
      return rpcError(
        id,
        -32603,
        text.startsWith(`MCP server '${def.name}'`) ? text : `MCP server '${def.name}': ${text}`,
      );
    }
  }

  private async callTool(
    scope: McpBoxScope,
    def: McpServerDef,
    id: string | number,
    params: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpcMessage> {
    const started = Date.now();
    const name = isObject(params) && typeof params.name === 'string' ? params.name : '';
    const record = (decision: McpCallDecision, why: McpCallRecord['why'], error?: string): void =>
      this.audit(
        scope,
        def.name,
        name,
        decision,
        why,
        Date.now() - started,
        error === undefined ? undefined : this.scrub(def.name, error),
      );
    if (!name) return rpcError(id, -32602, 'tools/call needs a tool name')!;
    let entry = await this.entryFor(scope.boxId, def, signal);
    // Annotations decide the policy: list first if this session has not.
    if (!entry.tools.has(name) && Date.now() - entry.listedAt > RELIST_MIN_MS) {
      entry = await this.listAll(scope.boxId, def, signal);
    }
    const tool = entry.tools.get(name);
    if (!tool) {
      record('denied', 'unknown-tool');
      return toolError(id, `MCP server '${def.name}' has no tool '${name}'`);
    }
    const policy = resolveToolPolicy(def.tools, tool);
    if (policy.decision === 'deny') {
      record('denied', policy.why);
      return toolError(
        id,
        `The hub's policy for MCP server '${def.name}' does not allow '${name}'.`,
      );
    }
    let decision: McpCallDecision = 'allowed';
    if (policy.decision === 'ask') {
      const args = isObject(params) ? params.arguments : undefined;
      let summary = summarizeToolArguments(args, entry.secretValues);
      summary = Buffer.from(await scope.redact(Buffer.from(summary, 'utf8'))).toString('utf8');
      const yes = await scope.approve({
        message: `Box ${scope.boxName} wants to call ${name} on MCP server ${def.name}`,
        detail: summary,
        command: `mcp ${def.name}.${name}`,
        ...(policy.safe ? { safe: true } : {}),
        ttlMs: mcpApprovalBudgetMs(mcpForwardTimeoutMs(def)),
        signal,
      });
      if (!yes) {
        record(
          'refused',
          policy.why,
          signal.aborted ? 'no answer before the server timeout' : undefined,
        );
        return toolError(id, `The call to '${name}' on MCP server '${def.name}' was not approved.`);
      }
      decision = 'approved';
    }
    try {
      const { res } = await this.forward(scope.boxId, def, 'tools/call', params, signal);
      record(decision, policy.why, res.error ? res.error.message.slice(0, 200) : undefined);
      return { ...res, id };
    } catch (err) {
      record(
        decision,
        policy.why,
        (err instanceof Error ? err.message : String(err)).slice(0, 200),
      );
      throw err;
    }
  }

  private audit(
    scope: McpBoxScope,
    server: string,
    tool: string,
    decision: McpCallDecision,
    why: McpCallRecord['why'],
    durationMs: number,
    error?: string,
  ): void {
    const rec: McpCallRecord = {
      at: new Date().toISOString(),
      boxId: scope.boxId,
      boxName: scope.boxName,
      server,
      tool,
      decision,
      why,
      durationMs,
      ...(error ? { error } : {}),
      ...(scope.tenant ? { organizationId: scope.tenant.organizationId } : {}),
    };
    const list = this.calls.get(server) ?? [];
    list.push(rec);
    if (list.length > CALLS_KEPT) list.splice(0, list.length - CALLS_KEPT);
    this.calls.set(server, list);
    try {
      this.deps.appendEvent?.(scope.boxId, 'mcp-call', {
        server,
        tool,
        decision,
        why,
        durationMs,
        ...(error ? { error } : {}),
      });
    } catch {
      // The audit ring above still has it.
    }
    this.deps.log(
      `mcp: ${scope.boxName} ${server}.${tool} ${decision} (${why}, ${String(durationMs)} ms)`,
    );
  }

  /**
   * A `pc` server's call, decided and audited where it ran (a PC), recorded in
   * the same ring and on the box's event stream as a `hub` server's.
   */
  recordCall(scope: Pick<McpBoxScope, 'boxId' | 'boxName' | 'tenant'>, rec: McpCallAudit): void {
    this.audit(
      scope as McpBoxScope,
      rec.server,
      rec.tool,
      rec.decision,
      rec.why as McpCallRecord['why'],
      rec.durationMs,
      rec.error,
    );
  }

  /** The audit, newest first, for one organization (all when absent). */
  callsOf(server: string, limit: number, organizationId?: string): McpCallRecord[] {
    return (this.calls.get(server) ?? [])
      .filter((c) => !organizationId || !c.organizationId || c.organizationId === organizationId)
      .slice(-limit)
      .reverse();
  }

  /** Each server's newest call from one box (the ring holds the last 200 per server). */
  lastCallsOfBox(boxId: string): Map<string, McpCallRecord> {
    const out = new Map<string, McpCallRecord>();
    for (const [server, list] of this.calls) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]!.boxId === boxId) {
          out.set(server, list[i]!);
          break;
        }
      }
    }
    return out;
  }

  /** A throwaway session: `initialize` + `tools/list`. */
  async test(
    def: McpServerDef,
    signal: AbortSignal,
  ): Promise<{ init: McpInitializeResult; tools: McpLiveTool[] }> {
    const probe = `${PROBE_PREFIX}${Math.random().toString(36).slice(2)}`;
    try {
      const entry = await this.listAll(probe, def, signal);
      return {
        init: entry.init,
        tools: [...entry.tools.values()].map((t) => ({
          ...t,
          policy: resolveToolPolicy(def.tools, t),
        })),
      };
    } finally {
      this.drop(probe, def.name);
    }
  }

  /**
   * The last tool list any session fetched, with the policy the current
   * definition gives each tool; null when none was fetched (or the url changed).
   */
  cachedTools(def: McpServerDef): { fetchedAt: string; tools: McpLiveTool[] } | null {
    const hit = this.lastTools.get(def.name);
    if (!hit || hit.url !== (def.url ?? '')) return null;
    return {
      fetchedAt: hit.at,
      tools: hit.tools.map((t) => ({ ...t, policy: resolveToolPolicy(def.tools, t) })),
    };
  }

  /** Close every session of a box (stop, destroy). */
  closeBox(boxId: string): void {
    for (const k of [...this.sessions.keys()]) {
      if (k.startsWith(`${boxId}\0`)) this.drop(boxId, k.slice(boxId.length + 1));
    }
  }

  /** Close every session of a server (its definition changed or it was removed). */
  closeServer(name: string): void {
    for (const k of [...this.sessions.keys()]) {
      const [boxId, server] = k.split('\0') as [string, string];
      if (server === name) this.drop(boxId, server);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, e] of [...this.ready]) {
      const [boxId, server] = k.split('\0') as [string, string];
      // A probe closes its own session; it is not a box.
      if (boxId.startsWith(PROBE_PREFIX)) continue;
      if (now - e.lastUsed > MCP_SESSION_IDLE_MS || !this.deps.boxAlive(boxId)) {
        this.drop(boxId, server);
      }
    }
  }

  sessionCount(): number {
    return this.sessions.size;
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const k of [...this.sessions.keys()]) {
      const [boxId, server] = k.split('\0') as [string, string];
      this.drop(boxId, server);
    }
  }
}

export type McpAuthReason = 'missing' | 'login' | 'expired';

/**
 * The reason when `err` is an {@link McpNeedsAuth}. By name, not instanceof:
 * server.ts and the Next route chunks each load their own copy of this module.
 */
export function needsAuthReason(err: unknown): McpAuthReason | null {
  if (!(err instanceof Error) || err.name !== 'McpNeedsAuth') return null;
  const reason = (err as { reason?: unknown }).reason;
  return reason === 'missing' || reason === 'login' || reason === 'expired' ? reason : null;
}

export class McpNeedsAuth extends Error {
  constructor(
    readonly reason: McpAuthReason,
    message: string,
  ) {
    super(message);
    this.name = 'McpNeedsAuth';
  }
}
