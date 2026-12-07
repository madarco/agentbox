// Builds the hub's MCP proxy (`hub` placement) and its OAuth flows for
// server.ts, which hands `live.proxy.handle` to the relay as `mcpUpstream` and
// attaches the relay once it runs (the box registry and event stream).
import type { McpLibraryStore } from '@agentbox/core';
import { tenantOfBox, type RelayServerHandle } from '@agentbox/relay';
import type { McpLive } from './live';
import { McpOAuthFlows } from './oauth-flows';
import { McpRequestApprovals } from './request-approvals';
import { McpHubProxy } from './upstream-hub';

/**
 * Where an MCP server's OAuth redirect lands: the hub's public origin when it
 * has one (a control box), else its own listener on this machine's loopback,
 * which is where the browser runs for a local hub.
 */
export function mcpCallbackBase(
  env: Partial<Record<string, string | undefined>>,
  port: number,
): string {
  for (const raw of [env.BETTER_AUTH_URL, env.AGENTBOX_HUB_PUBLIC_URL]) {
    if (!raw) continue;
    try {
      return new URL(raw).origin;
    } catch {
      // Not a URL: try the next one.
    }
  }
  return `http://127.0.0.1:${String(port)}`;
}

export function createMcpLive(opts: {
  store: McpLibraryStore;
  version: string;
  port: number;
  log: (line: string) => void;
}): {
  live: McpLive;
  attachRelay: (
    relay: Pick<RelayServerHandle, 'registry' | 'store' | 'prompts' | 'subscribers'>,
  ) => void;
} {
  let relay: Pick<RelayServerHandle, 'registry' | 'store'> | null = null;
  const requests = new McpRequestApprovals({ store: () => opts.store, log: opts.log });
  const oauth = new McpOAuthFlows({
    store: () => opts.store,
    callbackBase: () => mcpCallbackBase(process.env, opts.port),
    log: opts.log,
  });
  const proxy = new McpHubProxy({
    store: () => opts.store,
    oauth,
    version: opts.version,
    boxAlive: (boxId) => !relay || relay.registry.get(boxId) !== undefined,
    appendEvent: (boxId, type, payload) => {
      if (!relay) return;
      const r = relay;
      void tenantOfBox(r.store, boxId)
        .then((tenant) => r.store.appendEvent({ boxId, type, payload }, tenant))
        .catch(() => undefined);
    },
    log: opts.log,
  });
  return {
    live: { proxy, oauth, requests },
    attachRelay: (r) => {
      relay = r;
      requests.attach(r);
    },
  };
}
