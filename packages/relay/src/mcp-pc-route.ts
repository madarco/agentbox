/**
 * The relay's handler for `pc` placement (docs/mcp-servers-plan.md, "Phase 3
 * implementation notes"): where a box's message to a `pc` server runs.
 *
 * The box only names the server. Which PC runs it comes from the library
 * definition (`pcHostId`) or the box's registration (its origin PC), never from
 * the box. A local hub runs it in-process (it IS the PC); a control box parks it
 * on the host-reach queue for that one device, and answers at once, naming the
 * PC, when that device is not connected.
 */
import {
  mcpForwardTimeoutMs,
  type McpBoxScope,
  type McpCallAudit,
  type McpProxyHandler,
} from '@agentbox/core';
import { candidateBoxFromRegistration } from './checkouts/resolve.js';
import type { CheckoutRecord } from './checkouts/types.js';
import type { HostReachQueue } from './host-reach.js';
import { MCP_ROUTE_NOT_FOUND, MCP_ROUTE_TIMEOUT, McpRouteError } from './mcp-route.js';
import { PcMcpError, type PcMcpHost } from './pc-mcp.js';
import type { BoxRegistration } from './types.js';

/** The host-reach methods of `pc` placement. */
export const MCP_PC_METHOD = 'mcp.pc';
export const MCP_PC_CLOSE_METHOD = 'mcp.pc.close';
/** Stop an `mcp.pc` action the PC took and the hub has given up on: `{actionId}`. */
export const MCP_PC_CANCEL_METHOD = 'mcp.pc.cancel';

export function isMcpPcMethod(method: string): boolean {
  return (
    method === MCP_PC_METHOD || method === MCP_PC_CLOSE_METHOD || method === MCP_PC_CANCEL_METHOD
  );
}

/** What an `mcp.pc` action's result carries in its stdout. */
export type McpPcWireResult =
  | { message: unknown; audit?: McpCallAudit }
  | { error: { code: number; message: string }; audit?: McpCallAudit };

type PcReg = Pick<
  BoxRegistration,
  | 'boxId'
  | 'name'
  | 'backend'
  | 'repoKey'
  | 'originUrl'
  | 'projectSlug'
  | 'originMachineId'
  | 'originMachineLabel'
  | 'originFolder'
  | 'worktrees'
  | 'ownerUserId'
  | 'autoApproveSafeHostActions'
>;

export interface McpPcRouteDeps {
  reg: PcReg;
  /** This machine's id; undefined when it has none. */
  machineId: () => string | undefined;
  machineLabel: () => string | undefined;
  /** Local hub: this relay's own server host. */
  local: PcMcpHost | null;
  /** Local hub: the box's checkout on this machine. */
  localFolder?: () => Promise<string | undefined>;
  /** Control box: the queue a PC drains. Present = route, never run here. */
  hostReach: HostReachQueue | null;
  /** Control box: the checkouts every PC reported. */
  checkouts?: () => Promise<readonly CheckoutRecord[]>;
  /** Control box: who an enrolled device belongs to (user id, null = nobody, undefined = no device). */
  deviceOwner?: (deviceId: string) => string | null | undefined;
  /** Control box: a device's label. */
  deviceLabel?: (deviceId: string) => string | undefined;
  /** Record a tool call where the hub keeps its MCP call log. */
  audit?: (scope: McpBoxScope, rec: McpCallAudit) => void;
  /** Control box: remember that this device runs servers for this box (closed on destroy). */
  noteDevice?: (boxId: string, deviceId: string) => void;
}

function pcName(deps: McpPcRouteDeps, deviceId: string): string {
  const label =
    deviceId === deps.reg.originMachineId
      ? (deps.reg.originMachineLabel ?? deps.deviceLabel?.(deviceId))
      : deps.deviceLabel?.(deviceId);
  return label ? `'${label}'` : `'${deviceId}'`;
}

/** The `pc` entry of the router's handlers for one box. */
export function mcpPcHandler(deps: McpPcRouteDeps): McpProxyHandler {
  return async (scope: McpBoxScope, def, message, { signal, client }) => {
    const { reg } = deps;
    const here = deps.machineId();
    const pinned = def.pcHostId ?? reg.originMachineId;

    if (!deps.hostReach) {
      // A local hub is the PC it runs on, and reaches no other.
      if (!deps.local) {
        throw new McpRouteError(
          MCP_ROUTE_NOT_FOUND,
          `MCP server '${def.name}': this relay runs no pc servers`,
        );
      }
      // With no machine id here, only a server neither pinned nor tied to an
      // origin can be taken to mean this machine.
      if (pinned !== undefined && pinned !== here) {
        throw new McpRouteError(
          MCP_ROUTE_NOT_FOUND,
          `MCP server '${def.name}' runs on PC ${pcName(deps, pinned)}, which this hub cannot reach: a local hub runs pc servers only on its own machine${deps.machineLabel() ? ` ('${deps.machineLabel()!}')` : ''}`,
        );
      }
      const folder = await deps.localFolder?.();
      try {
        return await deps.local.handle(
          {
            boxId: reg.boxId,
            def,
            message,
            ...(folder ? { folder } : {}),
            ...(deps.machineLabel() ? { machineLabel: deps.machineLabel()! } : {}),
            boxName: scope.boxName,
            ...(client ? { clientId: client } : {}),
            approve: (req) => scope.approve(req),
            redact: (bytes) => scope.redact(bytes),
            audit: (rec) => deps.audit?.(scope, rec),
          },
          signal,
        );
      } catch (err) {
        if (err instanceof PcMcpError) throw new McpRouteError(err.code, err.message);
        throw err;
      }
    }

    // A control box: route to that one device.
    const target = pinned;
    if (!target) {
      throw new McpRouteError(
        MCP_ROUTE_NOT_FOUND,
        `MCP server '${def.name}' runs on a PC (pc placement), but the box has no origin PC and the server names none: set its pcHostId`,
      );
    }
    // The control box is never the PC: a server pinned to its own machine would
    // run with the hub's env and files.
    if (here === undefined) {
      throw new McpRouteError(
        MCP_ROUTE_NOT_FOUND,
        `MCP server '${def.name}' runs on a PC, and this hub has no machine id, so it cannot tell its own machine from that PC: run any \`agentbox\` command on the hub's machine once to give it one`,
      );
    }
    if (target === here) {
      throw new McpRouteError(
        MCP_ROUTE_NOT_FOUND,
        def.pcHostId === here
          ? `MCP server '${def.name}' is pinned to the hub's own machine, which runs no pc servers: set its pcHostId to a PC`
          : `MCP server '${def.name}' would run on this box's origin, which is the hub's own machine and runs no pc servers: set the server's pcHostId to a PC`,
      );
    }
    // A box with no owner may run code on nobody's PC: its origin machine id
    // came from whoever created it, so it vouches for nothing.
    const owner = reg.ownerUserId;
    if (!owner) {
      throw new McpRouteError(
        MCP_ROUTE_NOT_FOUND,
        `MCP server '${def.name}' runs on a PC, and this box has no owner on the hub, so it may not reach one: create the box as a signed-in user`,
      );
    }
    // On a hub with users a server runs on its owner's own computer, or on the
    // computer the box came from while that is no one else's.
    if (deps.deviceOwner) {
      const of = deps.deviceOwner(target);
      const mine = of === owner;
      const origin = target === reg.originMachineId && typeof of !== 'string';
      if (!mine && !origin) {
        throw new McpRouteError(
          MCP_ROUTE_NOT_FOUND,
          `MCP server '${def.name}' runs on PC ${pcName(deps, target)}, which is not a computer of this box's owner`,
        );
      }
    }
    const pc = pcName(deps, target);
    if (!deps.hostReach.isDevicePresent(target)) {
      throw new McpRouteError(
        MCP_ROUTE_TIMEOUT,
        `MCP server '${def.name}' runs on PC ${pc}, which is offline (its AgentBox relay is not connected to this hub). Start AgentBox on that PC and try again.`,
      );
    }
    const box = candidateBoxFromRegistration(reg);
    const root = box.repos[0];
    const repoKey = root?.repoKey;
    const isOrigin = target === reg.originMachineId;
    const folder =
      isOrigin && root?.originFolder
        ? root.originFolder
        : repoKey
          ? (await deps.checkouts?.().catch(() => []))?.find(
              (c) => c.machineId === target && c.repoKey === repoKey,
            )?.folder
          : undefined;
    deps.noteDevice?.(reg.boxId, target);
    const label = deps.deviceLabel?.(target) ?? (isOrigin ? reg.originMachineLabel : undefined);
    const method = (message as { method?: unknown } | null)?.method;
    const outcome = await deps.hostReach.request(
      reg.boxId,
      MCP_PC_METHOD,
      {
        server: def.name,
        def,
        message,
        timeoutMs: mcpForwardTimeoutMs(def),
        ...(client ? { client } : {}),
      },
      {
        signal,
        // The box saw this call fail: a PC that already took it must not finish it.
        onWithdrawnDelivered: (actionId, deviceId) => {
          void deps.hostReach!.request(
            reg.boxId,
            MCP_PC_CANCEL_METHOD,
            { actionId },
            { route: { candidates: [{ deviceId: deviceId ?? target }] } },
          );
        },
        // A tool call may already have run on the PC that took it: a relay that
        // restarted must not be handed it again.
        ...(method === 'tools/call' ? { noReoffer: true } : {}),
        route: {
          candidates: [
            {
              deviceId: target,
              role: isOrigin ? 'origin' : 'owner',
              ...(label ? { label } : {}),
              ...(folder ? { folder } : {}),
            },
          ],
          ...(repoKey ? { repoKey } : {}),
          box: {
            name: reg.name,
            ...(reg.backend ? { backend: reg.backend } : {}),
            ...(reg.originMachineId ? { originMachineId: reg.originMachineId } : {}),
            ...(reg.autoApproveSafeHostActions === true
              ? { autoApproveSafeHostActions: true }
              : {}),
          },
        },
      },
    );
    if (signal.aborted) return null;
    if (outcome.kind === 'unreachable') {
      const t = outcome.tried?.[0];
      throw new McpRouteError(
        MCP_ROUTE_TIMEOUT,
        t?.reason === 'declined'
          ? `MCP server '${def.name}': PC ${pc} declined (${t.detail ?? 'no reason given'})`
          : t?.reason === 'went-away'
            ? `MCP server '${def.name}': PC ${pc} went offline before answering`
            : `MCP server '${def.name}' runs on PC ${pc}, which is offline`,
      );
    }
    return decodeMcpPcResult(def.name, pc, outcome.result, (rec) => deps.audit?.(scope, rec));
  };
}

/** Turn a PC's `mcp.pc` result back into the message, or the error it carries. */
export function decodeMcpPcResult(
  name: string,
  pc: string,
  result: { exitCode: number; stdout: string; stderr: string },
  audit?: (rec: McpCallAudit) => void,
): unknown {
  if (result.exitCode !== 0) {
    throw new McpRouteError(
      -32603,
      `MCP server '${name}' failed on PC ${pc}: ${result.stderr.trim() || `exit ${String(result.exitCode)}`}`,
    );
  }
  let parsed: McpPcWireResult;
  try {
    parsed = JSON.parse(result.stdout) as McpPcWireResult;
  } catch {
    throw new McpRouteError(-32603, `MCP server '${name}': PC ${pc} answered with no message`);
  }
  if (parsed.audit && audit) audit(parsed.audit);
  if ('error' in parsed) throw new McpRouteError(parsed.error.code, parsed.error.message);
  return parsed.message;
}

/** Encode what {@link PcMcpHost.handle} gave as an `mcp.pc` result. */
export function encodeMcpPcResult(v: McpPcWireResult): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  return { exitCode: 0, stdout: JSON.stringify(v), stderr: '' };
}
