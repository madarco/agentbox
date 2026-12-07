// The live side of the MCP library: the test route and the tray summary, over
// the hub's upstream proxy (./upstream-hub.ts) and its OAuth flows.
import { listMcpServers, type McpLibraryStore, type McpServerDef } from '@agentbox/core';
import type { McpStatusView, McpTestResultView } from '@agentbox/hub-api';
import type { McpOAuthFlows } from './oauth-flows';
import type { McpRequestApprovals } from './request-approvals';
import { pendingMcpRequestNames } from './requests';
import { needsAuthReason, type McpHubProxy } from './upstream-hub';

export interface McpLive {
  proxy: McpHubProxy;
  oauth: McpOAuthFlows;
  /** Pending project requests as approvals; re-synced after a report or an answer. */
  requests: McpRequestApprovals;
}

const TEST_TIMEOUT_MS = 30_000;

/** `initialize` + `tools/list` with the hub's credentials; a failure is an answer, not a throw. */
export async function testServer(
  live: Pick<McpLive, 'proxy' | 'oauth'>,
  def: McpServerDef,
): Promise<McpTestResultView> {
  if (def.placement === 'pc') {
    return {
      ok: false,
      error:
        'this server runs on a PC (pc placement), so the hub cannot start it: run `agentbox mcp test <name>` on that PC',
    };
  }
  if (def.placement === 'box') {
    return {
      ok: false,
      error: 'box placement runs in the box: test it there with `agentbox-ctl mcp run`',
    };
  }
  try {
    const { init, tools } = await live.proxy.test(def, AbortSignal.timeout(TEST_TIMEOUT_MS));
    live.oauth.noteOk(def.name);
    return {
      ok: true,
      protocolVersion: init.protocolVersion,
      ...(init.serverInfo ? { serverInfo: init.serverInfo } : {}),
      toolCount: tools.length,
    };
  } catch (err) {
    const reason = needsAuthReason(err);
    if (reason) {
      live.oauth.noteNeedsAuth(def.name, reason);
      return { ok: false, error: (err as Error).message, needsAuth: reason };
    }
    return {
      ok: false,
      error: live.proxy.scrub(def.name, err instanceof Error ? err.message : String(err)),
    };
  }
}

/** `GET /mcp-status`: what needs a person, in one call for the tray. */
export async function mcpStatus(
  store: McpLibraryStore,
  live: Pick<McpLive, 'oauth'>,
  organizationId?: string,
  /** Live boxes of the caller's organization whose next sync changes them. */
  boxes: () => Promise<McpStatusView['boxes']> = async () => [],
): Promise<McpStatusView> {
  const { servers } = await listMcpServers(store);
  const needsAuth: McpStatusView['needsAuth'] = [];
  for (const { def } of servers) {
    if (def.enabled === false || def.placement !== 'hub') continue;
    const reason = await live.oauth.needsAuth(def).catch(() => null);
    if (reason) needsAuth.push({ name: def.name, reason });
  }
  const requests = await pendingMcpRequestNames(store, organizationId);
  return { needsAuth, requests, boxes: await boxes().catch(() => []) };
}
