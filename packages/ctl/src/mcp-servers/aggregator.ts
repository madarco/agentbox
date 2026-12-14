/**
 * `agentbox-ctl mcp servers`: the box's library MCP servers behind ONE stable
 * entry in every agent's config (docs/mcp-servers-plan.md, Phase 1 notes). The
 * entry is the same in every box, so an agent config several docker boxes
 * share holds one correct line for all of them and no launch flag is needed;
 * each box's set is resolved here, at runtime, over the relay.
 *
 * To the agent it is one MCP server whose tools, prompts and resources are the
 * union of its children's: `box` servers it runs itself, `hub` and `pc` servers
 * it reaches through the box's relay, the channel the `agentbox` entry uses. Tool and prompt names are prefixed `<server>__`;
 * resource URIs pass through and a read goes to the server that listed it.
 */
import { createInterface } from 'node:readline';
import { MCP_FORWARD_MARGIN_MS, mcpForwardTimeoutMs } from '@agentbox/core';
import type { McpConnection } from './connection.js';
import type { BoxMcpServer, McpServersSet } from './launch.js';

type Json = Record<string, unknown>;
type Id = string | number;

export const SEP = '__';
const CHILD_INIT_TIMEOUT_MS = 120_000;
const CHILD_CALL_TIMEOUT_MS = 10 * 60_000;
const FALLBACK_PROTOCOL = '2025-06-18';
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const MAX_RESTARTS = 3;
const MAX_START_RETRIES = 5;
const FIRST_START_WAIT_MS = 15_000;

function isRecord(v: unknown): v is Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** A JSON-RPC client over one child connection. */
export class McpChild {
  private next = 1;
  private readonly pending = new Map<
    Id,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  closed: string | null = null;
  closedByUs = false;
  private exitListeners: (() => void)[] = [];
  capabilities: Json = {};
  instructions?: string;

  constructor(
    readonly server: BoxMcpServer,
    private readonly conn: McpConnection,
    private readonly onNotification: (method: string) => void,
  ) {
    conn.onMessage((m) => this.receive(m));
    conn.onClose((why) => {
      this.closed = why;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`${server.name}: ${why}`));
      }
      this.pending.clear();
      for (const cb of this.exitListeners) cb();
    });
  }

  onExit(cb: () => void): void {
    if (this.closed) cb();
    else this.exitListeners.push(cb);
  }

  private receive(m: unknown): void {
    if (!isRecord(m)) return;
    const id = m.id as Id | undefined;
    if (typeof m.method === 'string') {
      // The spec has every party answer a ping; sampling, roots and
      // elicitation are not offered.
      if (id !== undefined && m.method === 'ping') {
        this.conn.send({ jsonrpc: '2.0', id, result: {} });
      } else if (id !== undefined) {
        this.conn.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `${m.method} is not supported through AgentBox` },
        });
      } else {
        this.onNotification(m.method);
      }
      return;
    }
    if (id === undefined) return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (isRecord(m.error)) {
      p.reject(new RpcError(Number(m.error.code) || -32603, String(m.error.message ?? 'error')));
    } else {
      p.resolve(m.result);
    }
  }

  /**
   * A hub / pc server is waited on by the relay forward (its own limit plus
   * the margin); this cap sits just past that, so the forward answers first.
   * A box server keeps the local caps.
   */
  private cap(localMs: number): number {
    if (this.server.placement === 'box') return localMs;
    return mcpForwardTimeoutMs(this.server) + MCP_FORWARD_MARGIN_MS + 5_000;
  }

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    const limit = this.cap(timeoutMs ?? CHILD_CALL_TIMEOUT_MS);
    if (this.closed) return Promise.reject(new Error(`${this.server.name}: ${this.closed}`));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.server.name}: ${method} timed out`));
      }, limit);
      this.pending.set(id, { resolve, reject, timer });
      this.conn.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.closed) {
      this.conn.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
    }
  }

  close(): void {
    this.closedByUs = true;
    // In-flight requests fail now rather than at their (up to 10 min) cap.
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.server.name}: closed`));
    }
    this.pending.clear();
    this.conn.close();
  }
}

export interface AggregatorDeps {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  fetchSet: () => Promise<McpServersSet>;
  connect: (server: BoxMcpServer) => Promise<McpConnection>;
  log?: (line: string) => void;
}

interface ChildSlot {
  version: string;
  ready: Promise<McpChild | null>;
  child?: McpChild;
  /** Settled: `ready` has resolved (up or not). */
  settled?: boolean;
  /** The start failed: the next refresh starts it again. */
  failed?: boolean;
  /** A second or later try (after a failure or a crash): nothing waits on it. */
  retry?: boolean;
  /** A list already waited on this start once: later ones answer without it. */
  waited?: boolean;
}

/**
 * The aggregator's state, separate from its stdio loop so a test can drive it
 * message by message.
 */
export class McpAggregator {
  private readonly children = new Map<string, ChildSlot>();
  private clientInit: Json | null = null;
  private resourceOwner = new Map<string, string>();
  private warnedUris = new Set<string>();
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly deps: Omit<AggregatorDeps, 'input' | 'output'>,
    private readonly emit: (message: unknown) => void,
    /** How long a list or call waits on a server's first start (tests shorten it). */
    private readonly firstStartWaitMs: number = FIRST_START_WAIT_MS,
  ) {}

  private log(line: string): void {
    this.deps.log?.(line);
  }

  private dirty = false;
  private closed = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private fetchFailures = 0;
  /** Restarts after an unexpected exit, per server name (a crash loop stops at the cap). */
  private restarts = new Map<string, number>();

  /**
   * Read the box's set again and start, stop or restart children to match it.
   * A request while one runs (an `mcp sync` mid-refresh) runs once more after
   * it, so a newer set is never missed.
   */
  refresh(): Promise<void> {
    if (this.refreshing) {
      this.dirty = true;
      // The running loop picks `dirty` up if it has not finished its last
      // pass; if it has (its promise is settling), run once more after it.
      return this.refreshing.then(() => (this.dirty ? this.refresh() : undefined));
    }
    this.refreshing = (async () => {
      do {
        this.dirty = false;
        await this.doRefresh();
      } while (this.dirty && !this.closed);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private startFailures = new Map<string, number>();
  private startTimer: NodeJS.Timeout | null = null;

  /** A server that failed to start is tried again with backoff, a few times. */
  private retryStart(name: string): void {
    const n = (this.startFailures.get(name) ?? 0) + 1;
    this.startFailures.set(name, n);
    if (this.closed || n > MAX_START_RETRIES || this.startTimer) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(n - 1, 6));
    this.startTimer = setTimeout(() => {
      this.startTimer = null;
      void this.refresh();
    }, delay);
    this.startTimer.unref?.();
  }

  /** A failed read (relay not up yet, a transient bridge error) is retried with backoff. */
  private retryLater(): void {
    if (this.closed || this.retryTimer) return;
    this.fetchFailures += 1;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.fetchFailures - 1, 6));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.refresh();
    }, delay);
    this.retryTimer.unref?.();
  }

  private async doRefresh(): Promise<void> {
    let set: McpServersSet;
    try {
      set = await this.deps.fetchSet();
    } catch (err) {
      this.log(`mcp servers: could not read this box's servers: ${(err as Error).message}`);
      this.retryLater();
      return;
    }
    this.fetchFailures = 0;
    // Every placement is a child: `box` is spawned here, `hub` and `pc` are
    // reached through the relay (`mcp.message {server}`), which answers them
    // from Phases 2 and 3 on. Until then their `initialize` is refused and they
    // are left out of the lists, reported once.
    const want = new Map(set.servers.map((s) => [s.name, s] as const));
    let removed = false;
    for (const [name, slot] of this.children) {
      const w = want.get(name);
      if (!w || w.version !== slot.version) {
        this.children.delete(name);
        void slot.ready.then((c) => c?.close());
        removed = true;
      }
    }
    for (const [name, server] of want) {
      // A server whose start failed is tried again on every refresh (a sync,
      // or the backoff below), not left out for the rest of the session.
      const prev = this.children.get(name);
      if (prev && !prev.failed) continue;
      this.startSlot(server, Boolean(prev) || this.startFailures.has(name));
    }
    if (removed) this.announceChange();
  }

  /**
   * Start one server in its own slot. Nothing awaits the start as a whole: a
   * list or a call uses the servers that are up, so one that hangs (a remote
   * server waiting on a browser login) holds up no other.
   */
  private startSlot(server: BoxMcpServer, retry: boolean): void {
    const name = server.name;
    const slot: ChildSlot = { version: server.version, ready: Promise.resolve(null), retry };
    slot.ready = this.start(server, slot).then((child) => {
      slot.settled = true;
      if (this.children.get(name) !== slot) {
        child?.close();
        return null;
      }
      if (child === null) {
        slot.failed = true;
        this.retryStart(name);
      } else {
        this.startFailures.delete(name);
        this.announceChange();
      }
      return child;
    });
    this.children.set(name, slot);
  }

  private changePending = false;

  /** Tell the agent its lists changed, once per burst of changes. */
  private announceChange(): void {
    if (!this.clientInit || this.changePending) return;
    this.changePending = true;
    queueMicrotask(() => {
      this.changePending = false;
      for (const n of ['tools', 'prompts', 'resources']) {
        this.emit({ jsonrpc: '2.0', method: `notifications/${n}/list_changed` });
      }
    });
  }

  /**
   * Start `server` for `slot`. A start that finishes after a sync replaced its
   * slot (a newer version) is closed and dropped: it must never land in, or
   * blank, the slot that replaced it.
   */
  private async start(server: BoxMcpServer, slot: ChildSlot): Promise<McpChild | null> {
    if (!this.clientInit) await this.waitForInit();
    let child: McpChild;
    try {
      const conn = await this.deps.connect(server);
      child = new McpChild(server, conn, (method) => this.childNotification(method));
    } catch (err) {
      this.log(`mcp servers: ${server.name} did not start: ${(err as Error).message}`);
      return null;
    }
    try {
      const init = (await child.request(
        'initialize',
        {
          protocolVersion: this.clientInit?.protocolVersion ?? FALLBACK_PROTOCOL,
          capabilities: {},
          clientInfo: { name: 'agentbox-servers', version: '1' },
        },
        CHILD_INIT_TIMEOUT_MS,
      )) as Json;
      child.capabilities = isRecord(init?.capabilities) ? init.capabilities : {};
      if (typeof init?.instructions === 'string') child.instructions = init.instructions;
      child.notify('notifications/initialized');
      if (this.children.get(server.name) !== slot) {
        child.close();
        return null;
      }
      slot.child = child;
      this.watchExit(server, child);
      return child;
    } catch (err) {
      this.log(`mcp servers: ${server.name} failed to initialize: ${(err as Error).message}`);
      child.close();
      return null;
    }
  }

  /**
   * A child that dies on its own (not closed by us) leaves the lists at once and
   * is started again, up to {@link MAX_RESTARTS} times per session.
   */
  private watchExit(server: BoxMcpServer, child: McpChild): void {
    child.onExit(() => {
      if (this.closed || child.closedByUs) return;
      const slot = this.children.get(server.name);
      if (slot?.child !== child) return;
      this.children.delete(server.name);
      this.log(`mcp servers: ${server.name} stopped (${child.closed ?? 'gone'})`);
      for (const n of ['tools', 'prompts', 'resources']) {
        this.emit({ jsonrpc: '2.0', method: `notifications/${n}/list_changed` });
      }
      const n = (this.restarts.get(server.name) ?? 0) + 1;
      this.restarts.set(server.name, n);
      if (n <= MAX_RESTARTS) {
        if (this.clientInit) this.startSlot(server, true);
      } else this.log(`mcp servers: ${server.name} stopped ${String(n)} times; not restarting it`);
    });
  }

  private initWaiters: (() => void)[] = [];
  private waitForInit(): Promise<void> {
    return new Promise((r) => this.initWaiters.push(r));
  }

  private childNotification(method: string): void {
    if (/^notifications\/(tools|prompts|resources)\/list_changed$/.test(method)) {
      this.emit({ jsonrpc: '2.0', method });
    }
  }

  /**
   * The slot's child once it is up. A first start is waited on for at most
   * {@link FIRST_START_WAIT_MS}; a retry is never waited on.
   */
  private async upOrSkip(slot: ChildSlot): Promise<McpChild | null> {
    if (!slot.settled) {
      if (slot.retry || slot.waited) return null;
      slot.waited = true;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<null>((r) => {
        timer = setTimeout(() => r(null), this.firstStartWaitMs);
      });
      await Promise.race([slot.ready, late]);
      clearTimeout(timer);
    }
    const c = slot.child;
    return c && c.closed === null ? c : null;
  }

  private async ready(): Promise<McpChild[]> {
    // Only the read of the set is waited on, never the servers' starts.
    if (this.refreshing) await this.refreshing;
    const all = await Promise.all([...this.children.values()].map((s) => this.upOrSkip(s)));
    return all.filter((c): c is McpChild => c !== null);
  }

  private async childFor(prefixed: string): Promise<{ child: McpChild; name: string }> {
    if (this.refreshing) await this.refreshing;
    // Longest server name first: `a__b` beats `a` for `a__b__tool`.
    const entry = [...this.children.entries()]
      .filter(([name]) => prefixed.startsWith(`${name}${SEP}`))
      .sort((a, b) => b[0].length - a[0].length)[0];
    if (!entry) throw new RpcError(-32602, `unknown tool or prompt '${prefixed}'`);
    const [name, slot] = entry;
    const child = await this.upOrSkip(slot);
    if (!child) throw new RpcError(-32603, `MCP server '${name}' is not running yet`);
    return { child, name: prefixed.slice(name.length + SEP.length) };
  }

  /** Every page of one list method from one child. */
  private async listAll(child: McpChild, method: string, key: string): Promise<Json[]> {
    const out: Json[] = [];
    let cursor: unknown;
    for (let page = 0; page < 50; page++) {
      const r = (await child.request(method, cursor ? { cursor } : {})) as Json;
      const items = Array.isArray(r?.[key]) ? (r[key] as unknown[]) : [];
      out.push(...items.filter(isRecord));
      cursor = r?.nextCursor;
      if (typeof cursor !== 'string' || !cursor) break;
    }
    return out;
  }

  private async gather(capability: string, method: string, key: string) {
    const children = (await this.ready()).filter((c) => isRecord(c.capabilities[capability]));
    const lists = await Promise.all(
      children.map(async (c) => {
        try {
          return { child: c, items: await this.listAll(c, method, key) };
        } catch (err) {
          this.log(`mcp servers: ${c.server.name} ${method} failed: ${(err as Error).message}`);
          return { child: c, items: [] };
        }
      }),
    );
    return lists;
  }

  private async handle(method: string, params: Json): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        this.clientInit = params;
        for (const w of this.initWaiters.splice(0)) w();
        const protocolVersion =
          typeof params.protocolVersion === 'string' ? params.protocolVersion : FALLBACK_PROTOCOL;
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: true },
            prompts: { listChanged: true },
            resources: { listChanged: true },
          },
          serverInfo: { name: 'agentbox-servers', version: '1' },
          instructions:
            "This box's MCP servers from the AgentBox library. Each tool is named <server>__<tool>.",
        };
      }
      case 'ping':
        return {};
      case 'tools/list': {
        const lists = await this.gather('tools', 'tools/list', 'tools');
        return {
          tools: lists.flatMap(({ child, items }) =>
            items.map((t) => ({
              ...t,
              name: `${child.server.name}${SEP}${String(t.name)}`,
              description:
                `[${child.server.name}] ${typeof t.description === 'string' ? t.description : ''}`.trim(),
            })),
          ),
        };
      }
      case 'tools/call': {
        const { child, name } = await this.childFor(String(params.name ?? ''));
        return child.request('tools/call', { ...params, name });
      }
      case 'prompts/list': {
        const lists = await this.gather('prompts', 'prompts/list', 'prompts');
        return {
          prompts: lists.flatMap(({ child, items }) =>
            items.map((p) => ({ ...p, name: `${child.server.name}${SEP}${String(p.name)}` })),
          ),
        };
      }
      case 'prompts/get': {
        const { child, name } = await this.childFor(String(params.name ?? ''));
        return child.request('prompts/get', { ...params, name });
      }
      case 'resources/list': {
        const lists = await this.gather('resources', 'resources/list', 'resources');
        // Children are gathered in a stable (set) order, and the first server
        // to list a URI owns it; a duplicate is dropped and named once.
        lists.sort((a, b) => a.child.server.name.localeCompare(b.child.server.name));
        this.resourceOwner = new Map();
        const resources: Json[] = [];
        for (const { child, items } of lists) {
          for (const r of items) {
            const uri = String(r.uri);
            const owner = this.resourceOwner.get(uri);
            if (owner === undefined) {
              this.resourceOwner.set(uri, child.server.name);
              resources.push(r);
            } else if (owner !== child.server.name && !this.warnedUris.has(uri)) {
              this.warnedUris.add(uri);
              this.log(
                `mcp servers: ${child.server.name} and ${owner} both list ${uri}; ${owner}'s is used`,
              );
            }
          }
        }
        return { resources };
      }
      case 'resources/templates/list': {
        const lists = await this.gather(
          'resources',
          'resources/templates/list',
          'resourceTemplates',
        );
        return { resourceTemplates: lists.flatMap(({ items }) => items) };
      }
      case 'resources/read': {
        const uri = String(params.uri ?? '');
        const children = (await this.ready()).filter((c) => isRecord(c.capabilities.resources));
        const owner = this.resourceOwner.get(uri);
        const ordered = owner ? [...children.filter((c) => c.server.name === owner)] : children;
        let last: unknown = new RpcError(-32602, `no server has resource '${uri}'`);
        for (const c of ordered) {
          try {
            return await c.request('resources/read', params);
          } catch (err) {
            last = err;
          }
        }
        throw last;
      }
      case 'logging/setLevel':
        for (const c of await this.ready()) {
          if (isRecord(c.capabilities.logging))
            void c.request('logging/setLevel', params).catch(() => undefined);
        }
        return {};
      default:
        throw new RpcError(-32601, `method '${method}' is not supported`);
    }
  }

  /** One message from the agent. Answers requests through `emit`. */
  async receive(message: unknown): Promise<void> {
    if (!isRecord(message) || typeof message.method !== 'string') return;
    const id = message.id as Id | undefined;
    const params = isRecord(message.params) ? message.params : {};
    if (id === undefined) return;
    try {
      const result = await this.handle(message.method, params);
      this.emit({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : -32603;
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.startTimer) clearTimeout(this.startTimer);
    for (const slot of this.children.values()) void slot.ready.then((c) => c?.close());
    this.children.clear();
  }
}

/** Serve stdin -> children -> stdout until stdin closes. */
export async function runMcpAggregator(
  deps: AggregatorDeps & { onReady?: (agg: McpAggregator) => void },
): Promise<void> {
  const agg = new McpAggregator(deps, (m) => deps.output.write(`${JSON.stringify(m)}\n`));
  deps.onReady?.(agg);
  // Start the children while the agent is still connecting; they initialize
  // once its `initialize` names the protocol version.
  void agg.refresh();
  const rl = createInterface({ input: deps.input });
  const inflight = new Set<Promise<void>>();
  for await (const line of rl) {
    const t = line.trim();
    if (!t) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(t);
    } catch {
      deps.output.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`,
      );
      continue;
    }
    const p = agg.receive(msg);
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  }
  // The agent is gone: close the children at once (their in-flight requests
  // fail), then let the answers that no one will read settle.
  agg.close();
  await Promise.allSettled([...inflight]);
}
