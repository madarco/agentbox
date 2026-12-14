/**
 * The PC side of `pc` placement (docs/mcp-servers-plan.md, "Phase 3
 * implementation notes"): the library MCP servers this machine runs for boxes.
 *
 * One {@link PcMcpHost} per relay process. A box's message reaches it in-process
 * on a local hub, or as a drained `mcp.pc` host-reach action from a control box.
 * Every message is checked against this machine's `mcp.yaml` grants first (re-read
 * each time, fail closed), then forwarded to one session per `(box, server)`:
 * a stdio child process, or an HTTP MCP client for a remote server. This relay
 * is the MCP client of that session: it advertises no client capability except
 * `roots` (only when the box has a checkout here) and answers every server
 * request itself, because the bridge back to the box is request/response only.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import {
  expandMcpGrantValue,
  findMcpGrant,
  mcpDangerousEnvKeys,
  mcpGrantPin,
  mcpGrantProjectRoot,
  McpGrantFileError,
  mcpPinDifferences,
  tryGetMachineId,
  type McpGrant,
} from '@agentbox/config';
import {
  matchesToolGlob,
  mcpApprovalBudgetMs,
  mcpForwardTimeoutMs,
  parseMcpServerInput,
  resolveToolPolicy,
  summarizeToolArguments,
  type McpApprovalRequest,
  type McpCallAudit,
  type McpServerDef,
} from '@agentbox/core';
import { SseFrameReader } from './sse-read.js';

/** JSON-RPC codes this module answers with (the same as the relay router's). */
export const PC_MCP_NOT_FOUND = -32601;
export const PC_MCP_INTERNAL = -32603;
export const PC_MCP_UNAVAILABLE = -32001;

export class PcMcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'PcMcpError';
  }
}

export interface PcMcpCall {
  boxId: string;
  def: McpServerDef;
  message: unknown;
  /** The box's checkout of its repo on this machine, when there is one. */
  folder?: string;
  /** How the user names this machine, for messages. */
  machineLabel?: string;
  /**
   * Sent by a control box through host-reach. Such a box is not in this relay's
   * own store, so the box-exists sweep never judges it (its servers close on
   * `mcp.pc.close` or when idle).
   */
  routed?: boolean;
  /** The box's name, for an approval. */
  boxName?: string;
  /**
   * The box client connection that sent it (`mcp.message {client}`). Request
   * ids are per client, so calls and cancels are keyed by client and id.
   */
  clientId?: string;
  /**
   * Ask a person about a tool the policy says to confirm. Absent: such a call
   * is refused (nobody to ask is not a yes).
   */
  approve?: (req: McpApprovalRequest) => Promise<boolean>;
  /** The host's redaction, applied to an approval's argument summary. */
  redact?: (bytes: Uint8Array) => Promise<Uint8Array>;
  /** Receives one record per `tools/call` (never its arguments or result). */
  audit?: (rec: McpCallAudit) => void;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PcMcpHostOptions {
  /** The env servers inherit. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /**
   * Parent of the per-server working folders a server runs in unless its grant
   * says `cwd: checkout`. Defaults to `~/.agentbox/mcp/cwd`.
   */
  neutralDir?: string;
  /** This machine's id, to refuse a definition pinned to another PC. Defaults to `tryGetMachineId`. */
  machineId?: () => string | undefined;
  /** Live sessions this PC keeps at most. Default {@link DEFAULT_MAX_SESSIONS}. */
  maxSessions?: number;
  /** Messages this PC handles at once at most. Default {@link DEFAULT_MAX_IN_FLIGHT}. */
  maxInFlight?: number;
  /** Close a session idle this long. Default 10 min. */
  idleMs?: number;
  /** Idle sweep period. Default 60 s. */
  sweepMs?: number;
  /** Grant files (tests). */
  grantFiles?: { global?: string; project?: string };
  fetch?: FetchLike;
  /**
   * Whether a box of THIS relay still exists, checked by the idle sweep so a box
   * destroyed by any path loses its servers. Never asked about a routed session.
   */
  boxExists?: (boxId: string) => Promise<boolean>;
  log?: (line: string) => void;
}

interface JsonRpc {
  jsonrpc: '2.0';
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'agentbox-pc-relay', version: '1' };
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_SWEEP_MS = 60_000;
const KILL_GRACE_MS = 3_000;
const STDERR_LINE_MAX = 400;
export const DEFAULT_MAX_SESSIONS = 32;
export const DEFAULT_MAX_IN_FLIGHT = 16;

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isRequest(m: JsonRpc): boolean {
  return typeof m.method === 'string' && (typeof m.id === 'string' || typeof m.id === 'number');
}

function isNotification(m: JsonRpc): boolean {
  return typeof m.method === 'string' && m.id === undefined;
}

/**
 * This PC's own tool policy from the grant (`tools.allow` / `tools.deny`),
 * applied on top of the definition's policy (Phase 2's `resolveToolPolicy`),
 * which the grant pins. The hub cannot loosen it.
 */
export function pcGrantToolGate(
  grant: Pick<McpGrant, 'tools'>,
  tool: string,
): { decision: 'allow' } | { decision: 'deny'; reason: string } {
  if (matchesToolGlob(grant.tools?.deny, tool)) {
    return { decision: 'deny', reason: `tool '${tool}' is denied by this PC's grant` };
  }
  const allow = grant.tools?.allow;
  // An empty list allows nothing, as in the definition's policy.
  if (allow !== undefined && !matchesToolGlob(allow, tool)) {
    return { decision: 'deny', reason: `tool '${tool}' is not in this PC's allowed tools` };
  }
  return { decision: 'allow' };
}

/**
 * What a stdio server inherits from the relay's env without asking for it: what
 * a program needs to find its runtime and talk to the desktop. Nothing else,
 * because the relay may be the hub process, whose env holds its database URL,
 * its git credential wiring and its tokens.
 */
const INHERITED_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'COLORTERM',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  '__CF_USER_TEXT_ENCODING',
  'NVM_DIR',
  'NVM_BIN',
  'PNPM_HOME',
  'VOLTA_HOME',
  'VIRTUAL_ENV',
  'JAVA_HOME',
  'GOPATH',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);
const INHERITED_ENV_PREFIXES = ['LC_', 'XDG_'];

/**
 * The env a stdio server gets: a small base from the relay's env
 * ({@link INHERITED_ENV}); the PC's values of the keys the definition names
 * as secrets (hub secrets never travel to a PC, the PC supplies them); the
 * definition's literal values; the grant's PC-side values.
 */
export function pcServerEnv(
  base: NodeJS.ProcessEnv,
  def: Pick<McpServerDef, 'env'>,
  grant: Pick<McpGrant, 'env'>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (INHERITED_ENV.has(k) || INHERITED_ENV_PREFIXES.some((p) => k.startsWith(p))) out[k] = v;
  }
  for (const [k, v] of Object.entries(def.env ?? {})) {
    if ('literal' in v) out[k] = v.literal;
    else if (base[k] !== undefined && !k.startsWith('AGENTBOX_')) out[k] = base[k];
  }
  for (const [k, v] of Object.entries(grant.env ?? {})) out[k] = expandMcpGrantValue(v, base);
  return out;
}

/** The headers of a remote `pc` server: literal ones from the definition, then the grant's. */
export function pcServerHeaders(
  base: NodeJS.ProcessEnv,
  def: Pick<McpServerDef, 'headers'>,
  grant: Pick<McpGrant, 'headers'>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(def.headers ?? {})) {
    if ('literal' in v) out[k] = v.literal;
  }
  for (const [k, v] of Object.entries(grant.headers ?? {})) out[k] = expandMcpGrantValue(v, base);
  return out;
}

/** The one transport-level surface a session drives. */
interface Wire {
  request(msg: JsonRpc, signal: AbortSignal): Promise<JsonRpc>;
  notify(msg: JsonRpc): Promise<void>;
  close(): Promise<void>;
  readonly dead: boolean;
}

/** What a server request gets from this client (Phase 0: never left unanswered). */
function answerServerRequest(req: JsonRpc, folder: string | undefined): JsonRpc {
  if (req.method === 'roots/list' && folder) {
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: { roots: [{ uri: pathToFileURL(folder).href, name: 'workspace' }] },
    };
  }
  return {
    jsonrpc: '2.0',
    id: req.id ?? null,
    error: { code: -32601, message: `${req.method ?? 'request'} is not supported by this client` },
  };
}

class StdioWire implements Wire {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string | number,
    { resolve: (m: JsonRpc) => void; reject: (e: Error) => void }
  >();
  private exited: string | null = null;

  constructor(
    command: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string>; folder: string | undefined },
    private readonly label: string,
    private readonly log: (line: string) => void,
  ) {
    // Its own process group, so `npx`-style launchers die with their child.
    // A built argv (strings only, copied) and options of our own: nothing from
    // the definition may reach spawn's options.
    this.child = spawn(command, args.map(String), {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', (err) => this.fail(`could not start: ${err.message}`));
    this.child.on('exit', (code, sig) =>
      this.fail(`exited with ${sig ? `signal ${sig}` : `code ${String(code)}`}`),
    );
    this.child.stdin.on('error', () => {});
    const out = createInterface({ input: this.child.stdout });
    out.on('line', (line) => this.onLine(line, opts.folder));
    // stderr stays on this machine: a server may print its env or tokens.
    const err = createInterface({ input: this.child.stderr });
    err.on('line', (line) => this.log(`${this.label}: ${line.slice(0, STDERR_LINE_MAX)}`));
  }

  get dead(): boolean {
    return this.exited !== null;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private fail(why: string): void {
    if (this.exited !== null) return;
    this.exited = why;
    // The leader is gone; anything it started in its group goes with it.
    if (this.child.pid !== undefined) killGroup(this.child.pid, 'SIGKILL', true);
    this.log(`${this.label}: ${why}`);
    const err = new PcMcpError(PC_MCP_INTERNAL, `${this.label} ${why}`);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private onLine(line: string, folder: string | undefined): void {
    const text = line.trim();
    if (!text) return;
    let msg: JsonRpc;
    try {
      msg = JSON.parse(text) as JsonRpc;
    } catch {
      this.log(`${this.label}: non-JSON line on stdout dropped`);
      return;
    }
    if (!isObject(msg)) return;
    if (isRequest(msg)) {
      this.write(answerServerRequest(msg, folder));
      return;
    }
    if (msg.method !== undefined) return; // a notification: no return stream to the box
    const id = msg.id;
    if (id === undefined || id === null) return;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.resolve(msg);
  }

  private write(msg: JsonRpc): void {
    if (this.exited !== null) return;
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  request(msg: JsonRpc, signal: AbortSignal): Promise<JsonRpc> {
    if (this.exited !== null) {
      return Promise.reject(new PcMcpError(PC_MCP_INTERNAL, `${this.label} ${this.exited}`));
    }
    if (signal.aborted) {
      return Promise.reject(
        new PcMcpError(PC_MCP_UNAVAILABLE, `${this.label} did not answer in time`),
      );
    }
    const id = msg.id!;
    return new Promise<JsonRpc>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        this.write({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'timed out' },
        });
        reject(new PcMcpError(PC_MCP_UNAVAILABLE, `${this.label} did not answer in time`));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (m) => {
          signal.removeEventListener('abort', onAbort);
          resolve(m);
        },
        reject: (e) => {
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
      this.write(msg);
    });
  }

  notify(msg: JsonRpc): Promise<void> {
    this.write(msg);
    return Promise.resolve();
  }

  async close(): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (this.exited !== null) {
      killGroup(pid, 'SIGKILL', true);
      return;
    }
    this.child.stdin.end();
    killGroup(pid, 'SIGTERM');
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        killGroup(pid, 'SIGKILL');
        done();
      }, KILL_GRACE_MS);
      t.unref?.();
      this.child.once('exit', () => {
        clearTimeout(t);
        done();
      });
    });
  }

  /** Synchronous last resort (process exit). */
  killNow(): void {
    const pid = this.child.pid;
    if (pid !== undefined) killGroup(pid, 'SIGKILL', this.exited !== null);
  }
}

/**
 * Signal a server's process group. `groupOnly` once the leader has exited: its
 * pid may already belong to another process, so only the group is signalled.
 */
function killGroup(pid: number, sig: NodeJS.Signals, groupOnly = false): void {
  try {
    process.kill(-pid, sig);
  } catch {
    if (groupOnly) return;
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}

/** Streamable HTTP, as a client: POST each message, JSON or SSE answer. */
class HttpWire implements Wire {
  private sessionId: string | undefined;
  private closed = false;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    private readonly folder: string | undefined,
    private readonly fetchImpl: FetchLike,
    private readonly label: string,
  ) {}

  get dead(): boolean {
    return this.closed;
  }

  private headersFor(): Record<string, string> {
    return {
      ...this.headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async post(msg: JsonRpc, signal?: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: this.headersFor(),
        body: JSON.stringify(msg),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new PcMcpError(PC_MCP_UNAVAILABLE, `${this.label} did not answer in time`);
      }
      throw new PcMcpError(
        PC_MCP_INTERNAL,
        `${this.label} at ${this.url} is not reachable from this PC (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new PcMcpError(
        PC_MCP_INTERNAL,
        `${this.label} refused this PC (HTTP ${String(res.status)}): put its credential in this PC's grant (\`headers:\` in mcp.yaml)`,
      );
    }
    if (res.status === 404 && this.sessionId && msg.method !== 'initialize') {
      await res.body?.cancel().catch(() => {});
      this.sessionId = undefined;
      this.closed = true;
      throw new PcMcpError(PC_MCP_INTERNAL, `${this.label} ended its session; try again`);
    }
    if (res.status < 200 || res.status >= 300) {
      const text = await res.text().catch(() => '');
      throw new PcMcpError(
        PC_MCP_INTERNAL,
        `${this.label} answered HTTP ${String(res.status)}${text ? `: ${text.slice(0, 200)}` : ''}`,
      );
    }
    return res;
  }

  async request(msg: JsonRpc, signal: AbortSignal): Promise<JsonRpc> {
    // As the stdio wire does: a call given up on here is cancelled upstream too.
    const onAbort = (): void => {
      void this.post({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: msg.id, reason: 'cancelled' },
      })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.requestOnce(msg, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async requestOnce(msg: JsonRpc, signal: AbortSignal): Promise<JsonRpc> {
    const res = await this.post(msg, signal);
    const type = res.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream')) return this.readSse(res, msg.id!, signal);
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PcMcpError(PC_MCP_INTERNAL, `${this.label} answered with no JSON-RPC body`);
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const hit = list.find((m) => isObject(m) && m.id === msg.id && m.method === undefined);
    if (!hit) throw new PcMcpError(PC_MCP_INTERNAL, `${this.label} answered another request`);
    return hit as JsonRpc;
  }

  private async readSse(res: Response, id: string | number, signal: AbortSignal): Promise<JsonRpc> {
    const body = res.body;
    if (!body) throw new PcMcpError(PC_MCP_INTERNAL, `${this.label} sent an empty stream`);
    const reader = body.getReader();
    const frames = new SseFrameReader();
    const decoder = new TextDecoder();
    const onAbort = (): void => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const frame of frames.push(decoder.decode(value, { stream: true }))) {
          let m: JsonRpc;
          try {
            m = JSON.parse(frame.data) as JsonRpc;
          } catch {
            continue;
          }
          if (!isObject(m)) continue;
          if (isRequest(m)) {
            const answer = await this.post(answerServerRequest(m, this.folder)).catch(() => null);
            await answer?.body?.cancel().catch(() => {});
            continue;
          }
          if (m.method === undefined && m.id === id) return m;
        }
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      void reader.cancel().catch(() => {});
    }
    if (signal.aborted) {
      throw new PcMcpError(PC_MCP_UNAVAILABLE, `${this.label} did not answer in time`);
    }
    throw new PcMcpError(PC_MCP_INTERNAL, `${this.label} closed the stream without answering`);
  }

  async notify(msg: JsonRpc): Promise<void> {
    const res = await this.post(msg);
    await res.body?.cancel().catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.sessionId) return;
    await this.fetchImpl(this.url, { method: 'DELETE', headers: this.headersFor() })
      .then((r) => r.body?.cancel())
      .catch(() => {});
  }
}

/** One `(box, server)`: the wire plus the handshake and id bookkeeping on top of it. */
class PcSession {
  initResult: unknown;
  /** The one `initialize` in flight, so concurrent first messages share it. */
  initializing: Promise<void> | undefined;
  initializedSent = false;
  lastUsed = Date.now();
  /** Box messages being handled now; the reaper never closes a busy session. */
  busy = 0;
  /** The last tool list, by name, so a call's policy sees its annotations. */
  tools = new Map<string, { name: string; annotations?: unknown }>();
  listedAt = 0;
  private nextId = 1;
  /** Request key (client + box id, {@link requestKey}) -> our id, for `notifications/cancelled`. */
  private readonly inFlight = new Map<string, number>();
  /**
   * Box request id -> the abort of a `tools/call` in progress, so the box's
   * `notifications/cancelled` stops it even while it waits for an approval.
   */
  readonly cancellers = new Map<string, AbortController>();
  /** Replaced by a session for a newer definition: closed once its calls finish. */
  retiring = false;

  constructor(
    readonly key: string,
    readonly boxId: string,
    readonly fingerprint: string,
    readonly wire: Wire,
    readonly folder: string | undefined,
    readonly routed: boolean,
  ) {}

  async request(method: string, params: unknown, signal: AbortSignal, reqKey?: string) {
    const id = this.nextId++;
    if (reqKey !== undefined) this.inFlight.set(reqKey, id);
    try {
      return await this.wire.request(
        { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) },
        signal,
      );
    } finally {
      if (reqKey !== undefined) this.inFlight.delete(reqKey);
    }
  }

  ourId(reqKey: string): number | undefined {
    return this.inFlight.get(reqKey);
  }
}

/** A tool call for a name the session has not listed re-lists at most this often. */
const RELIST_MIN_MS = 5_000;

/** Pages of `tools/list` this client follows at most (a server's own paging). */
const MAX_TOOL_PAGES = 20;

/** Record one page of tools; the first page (no cursor) starts a new list. */
function rememberTools(session: PcSession, tools: unknown[], firstPage = true): void {
  if (firstPage) session.tools.clear();
  for (const t of tools) {
    if (isObject(t) && typeof t.name === 'string') {
      session.tools.set(t.name, { name: t.name, annotations: t.annotations });
    }
  }
  session.listedAt = Date.now();
}

/**
 * A box request's key: its id within its client's connection. Two agent
 * clients of one box number their ids alike, and share one session per server.
 */
function requestKey(clientId: string | undefined, id: unknown): string | undefined {
  if (typeof id !== 'string' && typeof id !== 'number') return undefined;
  return `${clientId ?? ''}\0${typeof id}:${String(id)}`;
}

/**
 * A changed definition, grant or folder starts a new session. The definition
 * counts by what this PC parsed and pinned, never by the hub's `version`
 * (which moves on any secret rotation, even one this PC never sees).
 */
function sessionFingerprint(def: McpServerDef, grant: McpGrant, folder: string | undefined) {
  return createHash('sha256')
    .update(JSON.stringify([mcpGrantPin(def), def.timeoutMs ?? null, grant, folder ?? null]))
    .digest('hex')
    .slice(0, 16);
}

/** Drop `listChanged`: no notification travels back to the box. */
function withoutListChanged(result: unknown): unknown {
  if (!isObject(result) || !isObject(result.capabilities)) return result;
  const caps: Record<string, unknown> = { ...result.capabilities };
  for (const k of ['tools', 'prompts', 'resources']) {
    const c = caps[k];
    if (isObject(c) && 'listChanged' in c) {
      const rest = { ...c };
      delete rest.listChanged;
      caps[k] = rest;
    }
  }
  return { ...result, capabilities: caps };
}

export class PcMcpHost {
  private readonly sessions = new Map<string, PcSession>();
  /** Sessions a newer definition replaced, still finishing calls. */
  private readonly retired = new Set<PcSession>();
  /** One open in flight per key, so two first calls do not spawn two processes. */
  private readonly opening = new Map<string, Promise<PcSession>>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly neutralDir: string;
  private readonly idleMs: number;
  private readonly log: (line: string) => void;
  private readonly fetchImpl: FetchLike;
  private sweep: NodeJS.Timeout | null = null;
  private closed = false;
  private inFlight = 0;
  private readonly maxSessions: number;
  private readonly maxInFlight: number;
  private readonly onExit = (): void => this.killAllNow();

  constructor(private readonly opts: PcMcpHostOptions = {}) {
    this.env = opts.env ?? process.env;
    this.neutralDir = opts.neutralDir ?? join(homedir(), '.agentbox', 'mcp', 'cwd');
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxInFlight = opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.log = opts.log ?? (() => {});
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.sweep = setInterval(() => void this.reapIdle(), opts.sweepMs ?? DEFAULT_SWEEP_MS);
    this.sweep.unref?.();
    process.once('exit', this.onExit);
  }

  /** Live sessions (tests, diagnostics). */
  sessionKeys(): string[] {
    return [...this.sessions.keys()];
  }

  /** The pid of a stdio session's process (tests, diagnostics). */
  pidOf(boxId: string, server: string): number | undefined {
    const wire = this.sessions.get(`${boxId}\0${server}`)?.wire;
    return wire instanceof StdioWire ? wire.pid : undefined;
  }

  /**
   * One message from a box to one of its `pc` servers. Resolves with the
   * JSON-RPC message to hand back (null for a notification); throws
   * {@link PcMcpError} with the code to answer.
   */
  async handle(call: PcMcpCall, signal: AbortSignal): Promise<unknown> {
    if (this.closed) throw new PcMcpError(PC_MCP_UNAVAILABLE, 'this PC relay is stopping');
    // The definition came from a hub: this PC checks its shape itself before it
    // pins, spawns or reads anything from it.
    const parsed = parseMcpServerInput(call.def);
    if (!parsed.ok || parsed.value.placement !== 'pc') {
      const why = parsed.ok ? 'it is not in pc placement' : parsed.error;
      throw new PcMcpError(PC_MCP_NOT_FOUND, `this PC refuses the MCP server definition: ${why}`);
    }
    const rawVersion = (call.def as { version?: unknown }).version;
    call = {
      ...call,
      def: {
        ...parsed.value,
        version: typeof rawVersion === 'string' ? rawVersion.slice(0, 128) : '',
      },
    };
    const pinnedTo = call.def.pcHostId;
    if (pinnedTo !== undefined && pinnedTo !== (this.opts.machineId ?? tryGetMachineId)()) {
      throw new PcMcpError(
        PC_MCP_NOT_FOUND,
        `MCP server '${call.def.name}' is pinned to another PC (${pinnedTo}), not this one`,
      );
    }
    const msg = (isObject(call.message) ? call.message : {}) as unknown as JsonRpc;
    // A cancel never waits for capacity, a grant or a session: it only stops a
    // call that is already running, and never starts a process.
    if (msg.method === 'notifications/cancelled' && msg.id === undefined) {
      await this.cancelRequest(call, msg);
      return null;
    }
    if (this.inFlight >= this.maxInFlight) {
      throw new PcMcpError(
        PC_MCP_UNAVAILABLE,
        `this PC is already handling ${String(this.maxInFlight)} MCP messages; try again shortly`,
      );
    }
    this.inFlight += 1;
    try {
      return await this.handleOne(call, signal);
    } finally {
      this.inFlight -= 1;
    }
  }

  private async handleOne(call: PcMcpCall, signal: AbortSignal): Promise<unknown> {
    const { def } = call;
    const where = call.machineLabel ? `this PC (${call.machineLabel})` : 'this PC';
    const grant = await this.grantFor(call, where);
    const key = `${call.boxId}\0${def.name}`;
    const msg = (isObject(call.message) ? call.message : {}) as unknown as JsonRpc;

    // A response from the box: there is never a server request outstanding to the box.
    if (msg.method === undefined) return null;
    const session = await this.sessionFor(key, call, grant);
    session.lastUsed = Date.now();
    session.busy += 1;
    try {
      return await this.forward(session, call, grant, msg, signal);
    } finally {
      session.busy -= 1;
      session.lastUsed = Date.now();
      if (session.retiring && session.busy === 0) {
        this.retired.delete(session);
        void session.wire.close();
      }
    }
  }

  private async forward(
    session: PcSession,
    call: PcMcpCall,
    grant: McpGrant,
    msg: JsonRpc,
    signal: AbortSignal,
  ): Promise<unknown> {
    const { def } = call;

    if (isNotification(msg)) {
      if (msg.method === 'notifications/initialized') {
        if (session.initializing) await session.initializing.catch(() => {});
        if (session.initResult !== undefined && !session.initializedSent) {
          session.initializedSent = true;
          await session.wire.notify({ jsonrpc: '2.0', method: msg.method });
        }
        return null;
      }
      // Nothing else from the box goes through as a notification: a `tools/call`
      // sent without an id would skip the tool gate.
      return null;
    }
    if (!isRequest(msg)) return null;
    const boxId = msg.id as string | number;
    const answer = (res: JsonRpc): JsonRpc => ({ ...res, jsonrpc: '2.0', id: boxId });

    if (msg.method === 'initialize') {
      await this.ready(session, msg.params, signal);
      return { jsonrpc: '2.0', id: boxId, result: session.initResult };
    }
    // A process reaped on idle, or one a previous agent session started: the box
    // still thinks it is connected, so handshake on its behalf.
    await this.ready(session, undefined, signal);
    if (!session.initializedSent) {
      session.initializedSent = true;
      await session.wire.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    }

    const rk = requestKey(call.clientId, boxId)!;
    if (msg.method === 'tools/call') {
      const cancel = new AbortController();
      session.cancellers.set(rk, cancel);
      try {
        return await this.callTool(
          session,
          call,
          grant,
          boxId,
          rk,
          msg.params,
          AbortSignal.any([signal, cancel.signal]),
        );
      } finally {
        if (session.cancellers.get(rk) === cancel) session.cancellers.delete(rk);
      }
    }
    const res = await session.request(msg.method!, msg.params, signal, rk);
    if (msg.method === 'tools/list' && isObject(res.result) && Array.isArray(res.result.tools)) {
      const all = res.result.tools as unknown[];
      const cursor = isObject(msg.params) ? msg.params.cursor : undefined;
      rememberTools(session, all, cursor === undefined);
      const tools = all.filter((t) => {
        if (!isObject(t) || typeof t.name !== 'string') return false;
        if (pcGrantToolGate(grant, t.name).decision === 'deny') return false;
        return resolveToolPolicy(def.tools, t as { name: string }).decision !== 'deny';
      });
      return answer({ ...res, result: { ...res.result, tools } });
    }
    return answer(res);
  }

  /**
   * One `tools/call`: this PC's grant policy, then the definition's policy
   * (Phase 2's, with the tool's annotations), an approval when it says ask,
   * the call, and one audit record whatever happened.
   */
  private async callTool(
    session: PcSession,
    call: PcMcpCall,
    grant: McpGrant,
    id: string | number,
    rk: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<JsonRpc> {
    const { def } = call;
    const started = Date.now();
    const name = isObject(params) && typeof params.name === 'string' ? params.name : '';
    const record = (decision: McpCallAudit['decision'], why: string, error?: string): void => {
      call.audit?.({
        server: def.name,
        tool: name,
        decision,
        why,
        durationMs: Date.now() - started,
        ...(error ? { error: error.slice(0, 200) } : {}),
      });
    };
    const toolError = (text: string): JsonRpc => ({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }], isError: true },
    });
    if (!name) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'tools/call needs a tool name' },
      };
    }
    const own = pcGrantToolGate(grant, name);
    if (own.decision === 'deny') {
      record('denied', 'pc-grant');
      return toolError(own.reason);
    }
    // Annotations decide the policy: list first if this session has not.
    if (!session.tools.has(name) && Date.now() - session.listedAt > RELIST_MIN_MS) {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        const listed = await session.request('tools/list', cursor ? { cursor } : {}, signal);
        if (!isObject(listed.result) || !Array.isArray(listed.result.tools)) break;
        rememberTools(session, listed.result.tools as unknown[], page === 0);
        const next = listed.result.nextCursor;
        if (typeof next !== 'string' || next.length === 0) break;
        cursor = next;
      }
    }
    const tool = session.tools.get(name);
    if (!tool) {
      record('denied', 'unknown-tool');
      return toolError(`MCP server '${def.name}' has no tool '${name}'`);
    }
    const policy = resolveToolPolicy(def.tools, tool);
    if (policy.decision === 'deny') {
      record('denied', policy.why);
      return toolError(`The policy for MCP server '${def.name}' does not allow '${name}'.`);
    }
    let decision: McpCallAudit['decision'] = 'allowed';
    if (policy.decision === 'ask') {
      let yes = false;
      if (call.approve) {
        const args = isObject(params) ? params.arguments : undefined;
        let summary = summarizeToolArguments(args);
        if (call.redact) {
          summary = Buffer.from(await call.redact(Buffer.from(summary, 'utf8'))).toString('utf8');
        }
        yes = await call.approve({
          message: `Box ${call.boxName ?? call.boxId} wants to call ${name} on MCP server ${def.name} (on ${call.machineLabel ?? 'this PC'})`,
          detail: summary,
          command: `mcp ${def.name}.${name}`,
          ...(policy.safe ? { safe: true } : {}),
          ttlMs: mcpApprovalBudgetMs(mcpForwardTimeoutMs(def)),
          signal,
        });
      }
      if (!yes) {
        record(
          'refused',
          policy.why,
          signal.aborted ? 'cancelled, or no answer before the server timeout' : undefined,
        );
        return toolError(`The call to '${name}' on MCP server '${def.name}' was not approved.`);
      }
      decision = 'approved';
    }
    // Cancelled by the box (or timed out) while it waited: it never runs.
    if (signal.aborted) {
      record('refused', policy.why, 'cancelled before it ran');
      return toolError(`The call to '${name}' on MCP server '${def.name}' was cancelled.`);
    }
    try {
      const res = await session.request('tools/call', params, signal, rk);
      record(decision, policy.why, res.error ? res.error.message : undefined);
      return { ...res, jsonrpc: '2.0', id };
    } catch (err) {
      record(decision, policy.why, err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  private ready(session: PcSession, params: unknown, signal: AbortSignal): Promise<void> {
    if (session.initResult !== undefined) return Promise.resolve();
    session.initializing ??= this.initialize(session, params, signal).finally(() => {
      session.initializing = undefined;
    });
    return session.initializing;
  }

  private async initialize(session: PcSession, params: unknown, signal: AbortSignal) {
    const p = isObject(params) ? params : {};
    const res = await session.request(
      'initialize',
      {
        protocolVersion:
          typeof p.protocolVersion === 'string' ? p.protocolVersion : PROTOCOL_VERSION,
        clientInfo: isObject(p.clientInfo) ? p.clientInfo : CLIENT_INFO,
        // Phase 0: nothing the box would have to answer; roots only when there
        // is a checkout here to answer them with.
        capabilities: session.folder ? { roots: {} } : {},
      },
      signal,
    );
    if (res.error) {
      throw new PcMcpError(
        PC_MCP_INTERNAL,
        `MCP server '${session.key.split('\0')[1] ?? ''}' refused initialize: ${res.error.message}`,
      );
    }
    session.initResult = withoutListChanged(res.result);
  }

  private async grantFor(call: PcMcpCall, where: string): Promise<McpGrant> {
    const name = call.def.name;
    const refuse = async (message: string): Promise<never> => {
      await this.closeKey(`${call.boxId}\0${name}`);
      throw new PcMcpError(PC_MCP_NOT_FOUND, message);
    };
    let found;
    try {
      found = await findMcpGrant(name, call.folder, this.opts.grantFiles ?? {});
    } catch (err) {
      if (!(err instanceof McpGrantFileError)) throw err;
      // The parser's message can quote the file (a token on the wrong line):
      // the detail stays in this PC's log.
      this.log(`pc-mcp: ${err.message}`);
      return refuse(
        `MCP server '${name}': a grant file on ${where} is broken, so no MCP server runs there. On that PC, \`agentbox mcp grants\` names the file and the problem.`,
      );
    }
    if (!found) {
      const cmd = `agentbox mcp grant ${name}`;
      const project = call.folder ? basename(await mcpGrantProjectRoot(call.folder)) : undefined;
      return refuse(
        project
          ? `MCP server '${name}' is not granted on ${where}. On that PC, in its checkout of project '${project}', run \`${cmd}\` (this project), or run \`${cmd} --global\` (every project).`
          : `MCP server '${name}' is not granted on ${where}, and the box has no checkout there. On that PC run \`${cmd} --global\`.`,
      );
    }
    const again = `\`agentbox mcp grant ${name}${found.scope === 'global' ? ' --global' : ''}\``;
    const diff = mcpPinDifferences(found.grant.pin, mcpGrantPin(call.def));
    if (diff.length > 0) {
      return refuse(
        `MCP server '${name}' changed on the hub since it was granted on ${where} (${diff.join(', ')}). Review it there and run ${again} again.`,
      );
    }
    const dangerous = mcpDangerousEnvKeys(call.def, found.grant);
    if (dangerous.length > 0) {
      return refuse(
        `MCP server '${name}' asks for ${dangerous.join(', ')}, which ${where} hands a server only when its grant names it. Review it there and run ${again} with --allow-env ${dangerous.join(' --allow-env ')}.`,
      );
    }
    return found.grant;
  }

  private async sessionFor(key: string, call: PcMcpCall, grant: McpGrant): Promise<PcSession> {
    const fingerprint = sessionFingerprint(call.def, grant, call.folder);
    const current = this.sessions.get(key);
    if (current && !current.wire.dead && current.fingerprint === fingerprint) return current;
    const pendingOpen = this.opening.get(key);
    if (pendingOpen) return pendingOpen;
    const open = (async (): Promise<PcSession> => {
      if (current) {
        this.sessions.delete(key);
        // Calls still running on the old definition finish there; the session
        // closes when the last one does (see handleOne).
        if (current.busy > 0 && !current.wire.dead) {
          current.retiring = true;
          this.retired.add(current);
        } else {
          await current.wire.close();
        }
      }
      if (this.sessions.size >= this.maxSessions) await this.reapIdle();
      if (this.sessions.size >= this.maxSessions) {
        throw new PcMcpError(
          PC_MCP_UNAVAILABLE,
          `this PC already runs ${String(this.maxSessions)} MCP servers for boxes; try again when one is idle`,
        );
      }
      const session = new PcSession(
        key,
        call.boxId,
        fingerprint,
        this.openWire(call, grant),
        call.folder,
        call.routed === true,
      );
      this.sessions.set(key, session);
      return session;
    })();
    this.opening.set(key, open);
    try {
      return await open;
    } finally {
      this.opening.delete(key);
    }
  }

  private openWire(call: PcMcpCall, grant: McpGrant): Wire {
    const { def } = call;
    const label = `MCP server '${def.name}'`;
    if (def.transport === 'stdio') {
      if (!def.command) throw new PcMcpError(PC_MCP_INTERNAL, `${label} has no command`);
      // The checkout holds content the box wrote (`.npmrc`, `node_modules/.bin`, a
      // `uv.toml`) that can change what a pinned `npx` or `uvx` runs, so a server
      // runs there only when its grant says so. The checkout still reaches it as
      // its root (`roots/list`).
      const own = join(this.neutralDir, def.name);
      const cwd = grant.cwd === 'checkout' && call.folder ? call.folder : own;
      if (cwd === own) {
        try {
          mkdirSync(own, { recursive: true });
        } catch (err) {
          // The path is under this PC's home: it stays in this PC's log.
          this.log(
            `pc-mcp: cannot create ${own}: ${err instanceof Error ? err.message : String(err)}`,
          );
          throw new PcMcpError(
            PC_MCP_INTERNAL,
            `${label} could not get a working folder on this PC (see its relay log)`,
          );
        }
      }
      this.log(`pc-mcp: starting ${def.name} for box ${call.boxId} in ${cwd}`);
      return new StdioWire(
        def.command,
        def.args ?? [],
        { cwd, env: pcServerEnv(this.env, def, grant), folder: call.folder },
        `pc-mcp ${def.name} (box ${call.boxId})`,
        this.log,
      );
    }
    if (def.transport === 'sse') {
      throw new PcMcpError(
        PC_MCP_INTERNAL,
        `${label} uses the legacy SSE transport, which pc placement does not support yet; use its Streamable HTTP url`,
      );
    }
    if (!def.url) throw new PcMcpError(PC_MCP_INTERNAL, `${label} has no url`);
    return new HttpWire(
      def.url,
      pcServerHeaders(this.env, def, grant),
      call.folder,
      this.fetchImpl,
      label,
    );
  }

  private async closeKey(key: string): Promise<void> {
    const s = this.sessions.get(key);
    if (!s) return;
    this.sessions.delete(key);
    await s.wire.close();
  }

  /**
   * A box's `notifications/cancelled`: stop the call it names, in the session
   * that holds it (current or retired). Nothing is opened or spawned.
   */
  private async cancelRequest(call: PcMcpCall, msg: JsonRpc): Promise<void> {
    const p = isObject(msg.params) ? msg.params : {};
    const rk = requestKey(call.clientId, p.requestId);
    if (!rk) return;
    const key = `${call.boxId}\0${call.def.name}`;
    const holders = [
      ...(this.sessions.has(key) ? [this.sessions.get(key)!] : []),
      ...[...this.retired].filter((r) => r.key === key),
    ];
    for (const session of holders) {
      // A tool call in progress (asking, or running): its abort withdraws the
      // ask, or tells the server through the wire.
      const canceller = session.cancellers.get(rk);
      if (canceller) {
        canceller.abort();
        return;
      }
      const ours = session.ourId(rk);
      if (ours !== undefined) {
        await session.wire.notify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { ...p, requestId: ours },
        });
        return;
      }
    }
  }

  /**
   * Close a box's sessions (it was destroyed). `routedOnly`: only the ones a
   * control box asked for, as `mcp.pc.close` from a control box may not close
   * this PC's own boxes.
   */
  async closeBox(boxId: string, opts: { routedOnly?: boolean } = {}): Promise<number> {
    const mine = (x: PcSession): boolean => x.boxId === boxId && (!opts.routedOnly || x.routed);
    for (const r of [...this.retired].filter(mine)) {
      this.retired.delete(r);
      await r.wire.close();
    }
    const keys = [...this.sessions.values()].filter(mine).map((s) => s.key);
    await Promise.all(keys.map((k) => this.closeKey(k)));
    if (keys.length > 0)
      this.log(`pc-mcp: closed ${String(keys.length)} server(s) of box ${boxId}`);
    return keys.length;
  }

  async reapIdle(now: number = Date.now()): Promise<void> {
    const all = [...this.sessions.values()];
    const gone = new Set<string>();
    if (this.opts.boxExists) {
      for (const boxId of new Set(all.filter((s) => !s.routed).map((s) => s.boxId))) {
        if (!(await this.opts.boxExists(boxId).catch(() => true))) gone.add(boxId);
      }
    }
    const idle = all.filter(
      (s) =>
        s.wire.dead ||
        (!s.routed && gone.has(s.boxId)) ||
        (s.busy === 0 && now - s.lastUsed >= this.idleMs),
    );
    await Promise.all(idle.map((s) => this.closeKey(s.key)));
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweep) clearInterval(this.sweep);
    this.sweep = null;
    process.removeListener('exit', this.onExit);
    const retired = [...this.retired];
    this.retired.clear();
    await Promise.all([
      ...[...this.sessions.keys()].map((k) => this.closeKey(k)),
      ...retired.map((r) => r.wire.close()),
    ]);
  }

  private killAllNow(): void {
    for (const s of [...this.sessions.values(), ...this.retired]) {
      if (s.wire instanceof StdioWire) s.wire.killNow();
    }
  }
}
