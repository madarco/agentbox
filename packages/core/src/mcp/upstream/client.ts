/**
 * An MCP client for one remote server, used by the hub to call a `hub`-placement
 * server on a box's behalf (docs/mcp-servers-plan.md, Phase 2). Streamable HTTP
 * (POST, a JSON or SSE answer, `Mcp-Session-Id`) and the legacy HTTP+SSE
 * transport (a GET stream announcing a POST endpoint).
 *
 * It is the MCP client the upstream sees, so it advertises no client
 * capabilities and answers any request the server still sends with `-32601`
 * at once: a server waiting on an unanswered `roots/list` stalls the call for
 * its own timeout (Phase 0 results, item 2).
 */
import { readCappedText } from './body.js';
import { readSse } from './sse.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The protocol version this client asks for; the server may answer an older one. */
export const MCP_CLIENT_PROTOCOL_VERSION = '2025-06-18';
/** How long a legacy SSE stream may take to announce its POST endpoint. */
const SSE_ENDPOINT_TIMEOUT_MS = 15_000;

export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string; [k: string]: unknown };
  instructions?: string;
}

/** An HTTP-level failure: `status` 401 / 403 carry the `WWW-Authenticate` challenge. */
export class McpUpstreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly wwwAuthenticate?: string | null,
  ) {
    super(message);
    this.name = 'McpUpstreamError';
  }
  get unauthorized(): boolean {
    return this.status === 401;
  }
  /** The server forgot our session (Streamable HTTP answers 404 to its id). */
  sessionGone = false;
}

export interface McpUpstreamOptions {
  url: string;
  transport: 'http' | 'sse';
  /** Headers for every request (the server's resolved headers, the OAuth bearer). */
  headers: () => Promise<Record<string, string>>;
  fetch?: FetchLike;
  clientInfo?: { name: string; version: string };
  /** Applied to upstream error text before it is cut and kept (the server's credentials). */
  redact?: (text: string) => string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asMessages(v: unknown): JsonRpcMessage[] {
  const list = Array.isArray(v) ? v : [v];
  return list.filter((m): m is JsonRpcMessage => isObject(m) && m.jsonrpc === '2.0');
}

function isServerRequest(m: JsonRpcMessage): boolean {
  return typeof m.method === 'string' && m.id !== undefined;
}

function refusal(id: string | number): JsonRpcMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'the AgentBox hub proxy supports no client requests' },
  };
}

/** A JSON-RPC answer may not be larger than this. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Server requests refused at once may not pile up (a server flooding them). */
const MAX_REFUSALS_IN_FLIGHT = 8;
const REFUSAL_TIMEOUT_MS = 5_000;

async function readError(
  res: Response,
  redact: (s: string) => string = (s) => s,
): Promise<McpUpstreamError> {
  let text = '';
  try {
    // Redact before cutting: a secret on the cut would survive as a fragment.
    text = redact(await readCappedText(res, 16 * 1024)).slice(0, 300);
  } catch {
    // The body is only for the message.
  }
  const err = new McpUpstreamError(
    `the server answered HTTP ${String(res.status)}${text ? `: ${text.replace(/\s+/g, ' ').trim()}` : ''}`,
    res.status,
    res.headers.get('www-authenticate'),
  );
  return err;
}

/** One client session with one upstream server. */
export class McpUpstreamSession {
  private readonly fetch: FetchLike;
  private nextId = 1;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private initialized: McpInitializeResult | undefined;
  /** Legacy SSE: the stream, its POST endpoint and the calls waiting on it. */
  private sse:
    | {
        ctrl: AbortController;
        endpoint: string;
        pending: Map<string | number, (m: JsonRpcMessage | McpUpstreamError) => void>;
        closed: Promise<void>;
      }
    | undefined;
  private closed = false;
  /** Legacy SSE: the stream (and with it the server's session) ended. */
  private sseGone = false;

  constructor(private readonly opts: McpUpstreamOptions) {
    this.fetch = opts.fetch ?? ((input, init) => fetch(input, init));
  }

  get serverInfo(): McpInitializeResult | undefined {
    return this.initialized;
  }

  /** `initialize` + `notifications/initialized`, once. */
  async initialize(signal?: AbortSignal): Promise<McpInitializeResult> {
    if (this.initialized) return this.initialized;
    if (this.opts.transport === 'sse') await this.openSse(signal);
    const res = await this.request(
      'initialize',
      {
        protocolVersion: MCP_CLIENT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: this.opts.clientInfo ?? { name: 'agentbox-hub', version: '1' },
      },
      signal,
    );
    if (res.error) throw new McpUpstreamError(`initialize failed: ${res.error.message}`);
    const result = res.result as McpInitializeResult | undefined;
    if (!isObject(result) || typeof result.protocolVersion !== 'string') {
      throw new McpUpstreamError('initialize answered no protocolVersion');
    }
    this.protocolVersion = result.protocolVersion;
    this.initialized = {
      protocolVersion: result.protocolVersion,
      capabilities: isObject(result.capabilities) ? result.capabilities : {},
      ...(isObject(result.serverInfo) ? { serverInfo: result.serverInfo } : {}),
      ...(typeof result.instructions === 'string' ? { instructions: result.instructions } : {}),
    };
    await this.notify('notifications/initialized', undefined, signal);
    return this.initialized;
  }

  /** Send a request and wait for its response (a result or a JSON-RPC error). */
  async request(method: string, params: unknown, signal?: AbortSignal): Promise<JsonRpcMessage> {
    if (this.closed) throw new McpUpstreamError('the upstream session is closed');
    const id = this.nextId++;
    const message: JsonRpcMessage = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (this.opts.transport === 'sse') return this.requestSse(message, signal);
    return this.requestHttp(message, signal);
  }

  async notify(method: string, params: unknown, signal?: AbortSignal): Promise<void> {
    const message: JsonRpcMessage = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    if (this.opts.transport === 'sse') {
      await this.postSse(message, signal);
      return;
    }
    const res = await this.post(message, signal);
    if (!res.ok && res.status !== 202) throw await readError(res, this.opts.redact);
    await res.body?.cancel().catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sse) {
      this.sse.ctrl.abort();
      for (const done of this.sse.pending.values()) {
        done(new McpUpstreamError('the upstream session closed'));
      }
      this.sse = undefined;
      return;
    }
    if (this.sessionId) {
      // Best effort: tell the server it may drop our session.
      try {
        const res = await this.fetch(this.opts.url, {
          method: 'DELETE',
          headers: await this.httpHeaders(),
          signal: AbortSignal.timeout(5_000),
        });
        await res.body?.cancel().catch(() => undefined);
      } catch {
        // The session expires on the server anyway.
      }
    }
  }

  private async httpHeaders(): Promise<Record<string, string>> {
    return {
      ...(await this.opts.headers()),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'mcp-protocol-version': this.protocolVersion } : {}),
    };
  }

  private async post(message: JsonRpcMessage, signal?: AbortSignal): Promise<Response> {
    return this.fetch(this.opts.url, {
      method: 'POST',
      headers: {
        ...(await this.httpHeaders()),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(message),
      ...(signal ? { signal } : {}),
    });
  }

  private async requestHttp(
    message: JsonRpcMessage,
    signal?: AbortSignal,
  ): Promise<JsonRpcMessage> {
    const res = await this.post(message, signal);
    if (!res.ok) {
      const err = await readError(res, this.opts.redact);
      if (res.status === 404 && this.sessionId) err.sessionGone = true;
      throw err;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid && message.method === 'initialize') this.sessionId = sid;
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    if (type.includes('text/event-stream')) {
      if (!res.body) throw new McpUpstreamError('the server answered an empty event stream');
      for await (const ev of readSse(res.body, signal)) {
        if (ev.event !== 'message') continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          continue;
        }
        for (const m of asMessages(parsed)) {
          if (isServerRequest(m)) {
            void this.answerRefusal(m.id!);
            continue;
          }
          if (m.id === message.id && m.method === undefined) {
            await res.body.cancel().catch(() => undefined);
            return m;
          }
        }
      }
      throw new McpUpstreamError(
        `the server closed the stream without answering ${message.method ?? ''}`,
      );
    }
    const text = await readCappedText(res, MAX_RESPONSE_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new McpUpstreamError(`the server answered no JSON (HTTP ${String(res.status)})`);
    }
    const found = asMessages(parsed).find((m) => m.id === message.id && m.method === undefined);
    if (!found)
      throw new McpUpstreamError(`the server answered no response to ${message.method ?? ''}`);
    return found;
  }

  private refusalsInFlight = 0;

  private async answerRefusal(id: string | number): Promise<void> {
    // Past the cap a request goes unanswered: the server's own timeout ends it.
    if (this.refusalsInFlight >= MAX_REFUSALS_IN_FLIGHT) return;
    this.refusalsInFlight++;
    const signal = AbortSignal.timeout(REFUSAL_TIMEOUT_MS);
    try {
      if (this.opts.transport === 'sse') await this.postSse(refusal(id), signal);
      else {
        const res = await this.post(refusal(id), signal);
        await res.body?.cancel().catch(() => undefined);
      }
    } catch {
      // The server gives up on its request on its own.
    } finally {
      this.refusalsInFlight--;
    }
  }

  // --- legacy HTTP+SSE ----------------------------------------------------

  private async openSse(signal?: AbortSignal): Promise<void> {
    if (this.sse) return;
    const ctrl = new AbortController();
    // The caller's signal and a bound both hold until the endpoint arrives: a
    // server that never announces one must not hang the open.
    const onAbort = (): void => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const bound = setTimeout(() => ctrl.abort(), SSE_ENDPOINT_TIMEOUT_MS);
    let events: AsyncGenerator<{ event: string; data: string }>;
    let endpoint: string | undefined;
    try {
      const res = await this.fetch(this.opts.url, {
        method: 'GET',
        headers: { ...(await this.opts.headers()), accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw await readError(res, this.opts.redact);
      events = readSse(res.body, ctrl.signal);
      for (;;) {
        const next = await events.next();
        if (next.done) {
          throw new McpUpstreamError(
            ctrl.signal.aborted
              ? 'the SSE stream announced no endpoint in time'
              : 'the SSE stream ended before announcing its endpoint',
          );
        }
        if (next.value.event === 'endpoint') {
          endpoint = new URL(next.value.data.trim(), this.opts.url).toString();
          break;
        }
      }
    } catch (err) {
      ctrl.abort();
      throw err;
    } finally {
      clearTimeout(bound);
      signal?.removeEventListener('abort', onAbort);
    }
    if (new URL(endpoint).origin !== new URL(this.opts.url).origin) {
      ctrl.abort();
      throw new McpUpstreamError('the SSE endpoint is on another origin');
    }
    const pending = new Map<string | number, (m: JsonRpcMessage | McpUpstreamError) => void>();
    const stream = events;
    const closed = (async () => {
      try {
        for await (const ev of { [Symbol.asyncIterator]: () => stream }) {
          if (ev.event !== 'message') continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.data);
          } catch {
            continue;
          }
          for (const m of asMessages(parsed)) {
            if (isServerRequest(m)) void this.answerRefusal(m.id!);
            else if (m.id !== undefined && m.method === undefined) pending.get(m.id)?.(m);
          }
        }
      } catch {
        // Aborted or dropped: the waiting calls fail below.
      } finally {
        // The server's session went with its stream: a new stream would be an
        // uninitialized session, so this one is over and the caller reopens.
        this.sseGone = true;
        for (const done of pending.values()) {
          const gone = new McpUpstreamError('the SSE stream closed');
          gone.sessionGone = true;
          done(gone);
        }
        pending.clear();
        if (this.sse?.ctrl === ctrl) this.sse = undefined;
      }
    })();
    this.sse = { ctrl, endpoint, pending, closed };
  }

  private async postSse(message: JsonRpcMessage, signal?: AbortSignal): Promise<void> {
    if (!this.sse) throw new McpUpstreamError('the SSE stream is not open');
    const res = await this.fetch(this.sse.endpoint, {
      method: 'POST',
      headers: { ...(await this.opts.headers()), 'content-type': 'application/json' },
      body: JSON.stringify(message),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw await readError(res, this.opts.redact);
    await res.body?.cancel().catch(() => undefined);
  }

  private async requestSse(message: JsonRpcMessage, signal?: AbortSignal): Promise<JsonRpcMessage> {
    if (this.sseGone) {
      const gone = new McpUpstreamError('the SSE stream closed');
      gone.sessionGone = true;
      throw gone;
    }
    if (!this.sse) await this.openSse(signal);
    const sse = this.sse!;
    const id = message.id!;
    const answer = new Promise<JsonRpcMessage>((resolve, reject) => {
      const onAbort = (): void => {
        sse.pending.delete(id);
        reject(new McpUpstreamError('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      sse.pending.set(id, (m) => {
        sse.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        if (m instanceof McpUpstreamError) reject(m);
        else resolve(m);
      });
    });
    try {
      await this.postSse(message, signal);
    } catch (err) {
      sse.pending.delete(id);
      throw err;
    }
    return answer;
  }
}
