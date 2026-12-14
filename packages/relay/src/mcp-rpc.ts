import {
  AGENTBOX_MCP_SERVER_NAME,
  type McpApprovalRequest,
  type McpBoxHandler,
  type McpBoxScope,
} from '@agentbox/core';
import { McpRouteError, routeMcpMessage, type McpRouteDeps } from './mcp-route.js';
import {
  askPrompt,
  type PendingPrompts,
  type PromptMirror,
  type PromptSubscribers,
} from './prompts.js';

/** An MCP approval (a proposal) left unanswered resolves to no after a day. */
export const MCP_APPROVAL_TTL_MS = 24 * 60 * 60_000;

/**
 * Park an MCP approval (a `memory_propose`, a skill proposal or install) in the prompt mailbox, where the
 * web UI, the tray and an attached footer answer it. Never auto-denied for want
 * of an attached client: it waits for a human until the TTL.
 */
export function askMcpApproval(
  prompts: PendingPrompts,
  subscribers: PromptSubscribers,
  boxId: string,
  req: McpApprovalRequest,
  opts: {
    autoApproveSafe?: boolean;
    /** Mirror this ask alone, as a PC serving a control box does (see `PendingPrompts.add`). */
    mirror?: PromptMirror;
  } = {},
): Promise<boolean> {
  const params = {
    kind: 'confirm' as const,
    message: req.message,
    ...(req.detail ? { detail: req.detail } : {}),
    defaultAnswer: 'n' as const,
    context: { command: req.command ?? 'memory_propose' },
    ...(req.summary ? { richDetail: { type: 'text' as const, summary: req.summary } } : {}),
  };
  if (req.signal?.aborted) return Promise.resolve(false);
  // `box.autoApproveSafeHostActions` covers read-only actions only, with a trail.
  if (req.safe && opts.autoApproveSafe && !req.noAutoApprove) {
    prompts.noteAutoApprove(boxId, params, 'read-only MCP tool');
    return Promise.resolve(true);
  }
  let askedId: string | undefined;
  const onAbort = (): void => {
    if (askedId && prompts.resolve(askedId, 'n', true)) {
      subscribers.broadcast(boxId, 'prompt-resolved', { id: askedId });
    }
  };
  req.signal?.addEventListener('abort', onAbort, { once: true });
  return askPrompt(prompts, subscribers, boxId, params, {
    ttlMs: req.ttlMs ?? MCP_APPROVAL_TTL_MS,
    ...(req.noAutoApprove ? { noAutoApprove: true } : {}),
    ...(opts.mirror ? { mirror: opts.mirror } : {}),
    onAsk: (id) => {
      askedId = id;
      if (req.signal?.aborted) onAbort();
    },
  })
    .then((r) => r.answer === 'y' && r.cancelled !== true)
    .finally(() => req.signal?.removeEventListener('abort', onAbort));
}

/** A box client connection id (`mcp.message {client}`). */
export const MCP_CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface McpRpcResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * `mcp.message` for one authenticated box (docs/agent-history-plan.md, Phase 6):
 * `{message, server?}` in, `{message}` out, where `message` is one JSON-RPC message for
 * the hub's MCP server. The single handler behind server.ts `/rpc` and the
 * cloud executor. Always exit 0, so ctl can tell an MCP error from a dead
 * transport; a relay with no hub answers every request with a JSON-RPC error.
 */
export async function runMcpRpc(
  handler: McpBoxHandler | null,
  scope: () => Promise<McpBoxScope>,
  method: string,
  params: unknown,
  route?: McpRouteDeps,
): Promise<McpRpcResult> {
  if (method !== 'mcp.message') {
    return { exitCode: 64, stdout: '', stderr: `unknown mcp method '${method}'\n` };
  }
  const p = params as { message?: unknown; server?: unknown; client?: unknown } | null;
  const message = p?.message;
  const server = p?.server;
  const client =
    typeof p?.client === 'string' && MCP_CLIENT_ID_RE.test(p.client) ? p.client : undefined;
  const reply = (v: unknown): McpRpcResult => ({
    exitCode: 0,
    stdout: JSON.stringify({ message: v ?? null }),
    stderr: '',
  });
  const id = (message as { id?: unknown } | null)?.id;
  const isRequest =
    typeof (message as { method?: unknown } | null)?.method === 'string' &&
    (typeof id === 'string' || typeof id === 'number');
  const error = (code: number, text: string): McpRpcResult =>
    reply(isRequest ? { jsonrpc: '2.0', id, error: { code, message: text } } : null);
  // Absent or `agentbox` = the hub's own server; any other name is a library
  // server, routed by its placement (./mcp-route.ts).
  if (server !== undefined && server !== AGENTBOX_MCP_SERVER_NAME) {
    const name = typeof server === 'string' ? server.slice(0, 64) : String(server);
    if (!route) return error(-32601, `MCP server '${name}': this relay has no MCP library`);
    try {
      return reply(await routeMcpMessage(route, scope, name, message, client));
    } catch (e) {
      if (e instanceof McpRouteError) return error(e.code, e.message);
      return error(-32603, `MCP server '${name}': ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!handler) return error(-32601, 'this relay has no hub: AgentBox MCP is not available');
  try {
    return reply(await handler(await scope(), message));
  } catch (e) {
    return error(-32603, e instanceof Error ? e.message : String(e));
  }
}
