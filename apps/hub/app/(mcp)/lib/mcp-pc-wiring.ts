// The relay seams the hub <-> PC MCP slice (`mcp-pc.ts`) runs on: the hub's own
// machine executes `pcmcp.*` in-process, an enrolled device gets it through the
// control box's host-reach queue, routed to that device only (as `pcskills.*`).
import { tryGetMachineId } from '@agentbox/config';
import {
  executePcMcpSyncAction,
  isPcMcpSyncMethod,
  pcSkillsActionId,
  type RelayServerHandle,
} from '@agentbox/relay';
import { createMcpPcBackend, type McpPcBackend, type McpPcReach } from './mcp-pc';

export function createHubMcpPcBackend(handle: RelayServerHandle): McpPcBackend {
  const hostReach = handle.hostReach;
  return createMcpPcBackend({
    store: () => globalThis.__AGENTBOX_HUB_CUSTODY ?? null,
    async machines() {
      const backend = globalThis.__AGENTBOX_HUB_BACKEND;
      return backend ? (await backend.skillMachines()).machines : [];
    },
    async runSelf(method, params): Promise<McpPcReach> {
      if (!isPcMcpSyncMethod(method)) throw new Error(`not a pcmcp method: ${method}`);
      const hostId = tryGetMachineId();
      // No confirm: the click in this hub's own UI is the owner's act on this machine.
      const r = await executePcMcpSyncAction(method, params, {
        ...(hostId ? { hostId } : {}),
        log: (m) => console.warn(`[hub] ${m}`),
      });
      return { kind: 'result', ...r };
    },
    ...(hostReach
      ? {
          async runDevice(deviceId, label, method, params, signal): Promise<McpPcReach> {
            const outcome = await hostReach.request(pcSkillsActionId(deviceId), method, params, {
              route: { candidates: [{ deviceId, label }] },
              ...(signal ? { signal } : {}),
            });
            if (outcome.kind === 'result') return { kind: 'result', ...outcome.result };
            const t = outcome.tried?.[0];
            return {
              kind: 'unreachable',
              detail:
                t?.reason === 'declined'
                  ? `${label} declined: ${t.detail ?? 'no reason given'}`
                  : t?.reason === 'went-away'
                    ? `${label} went away before answering`
                    : `${label} is offline`,
            };
          },
        }
      : {}),
    serversChanged(names) {
      for (const n of names) globalThis.__AGENTBOX_HUB_MCP_PROXY?.proxy.closeServer(n);
    },
  });
}
