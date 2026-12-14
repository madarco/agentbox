// The API side of `pc` placement's `PC <device>` (docs/mcp-servers-plan.md,
// "Phase 3 implementation notes"): which PC a `pc` server is pinned to and
// whether it is connected, for the library rows, and the check that a pinned
// PC is one this hub knows. The machine list is the skills page's (enrolled
// devices plus the hub's own machine when it is a PC), so both pages agree.
import type { McpServerDef } from '@agentbox/core';

export interface McpPcMachine {
  id: string;
  label: string;
  /** The hub's own machine. */
  self: boolean;
  online: boolean;
}

export interface McpPcHostDeps {
  /** Every machine a `pc` server may name; null when this hub cannot tell. */
  machines(): Promise<McpPcMachine[] | null>;
}

export interface McpPcHostView extends McpPcMachine {
  /** False when the id names no machine this hub knows (revoked, or never enrolled). */
  known: boolean;
}

/** The `pcHost` of each `pc` server that names one. */
export async function withPcHosts<T extends { def: Pick<McpServerDef, 'placement' | 'pcHostId'> }>(
  records: T[],
  deps: McpPcHostDeps,
): Promise<(T & { pcHost?: McpPcHostView })[]> {
  const pinned = records.filter((r) => r.def.placement === 'pc' && r.def.pcHostId);
  if (pinned.length === 0) return records;
  const machines = await deps.machines().catch(() => null);
  if (!machines) return records;
  return records.map((r) => {
    const id = r.def.placement === 'pc' ? r.def.pcHostId : undefined;
    if (!id) return r;
    const m = machines.find((x) => x.id === id);
    return {
      ...r,
      pcHost: m
        ? { ...m, known: true }
        : { id, label: id, self: false, online: false, known: false },
    };
  });
}

/**
 * Why a written `pcHostId` is refused, or null. Only checked when the hub can
 * list its machines; a value that is not a string is the library's to refuse.
 */
export async function pcHostIdProblem(value: unknown, deps: McpPcHostDeps): Promise<string | null> {
  if (typeof value !== 'string' || value.length === 0) return null;
  const machines = await deps.machines().catch(() => null);
  if (!machines) return null;
  if (machines.some((m) => m.id === value)) return null;
  return `pcHostId '${value}' is not an enrolled PC of this hub (or this hub's own machine); list them with GET /api/v1/skill-machines`;
}
