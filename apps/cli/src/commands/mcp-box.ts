/**
 * A box's library MCP servers from the host (docs/mcp-servers-plan.md, Phase 5):
 * `agentbox mcp sync <box>` and the MCP section of `agentbox status <box>`, both
 * through the box's owning hub (`/api/v1/boxes/{id}/mcp`).
 */
import { log } from '@clack/prompts';
import { Command } from 'commander';
import { boxOwningHubIsLocal, type BoxRecord } from '@agentbox/core';
import type { BoxMcpStatusView } from '@agentbox/hub-api';
import { resolveBoxOrExit } from '../box-ref.js';
import { HubApiClient } from '../control-plane/hub-api-client.js';
import { reportBoxNotOnAnyHub, withOwningHub } from '../control-plane/with-hub.js';
import { handleLifecycleError } from './_errors.js';

const PLACEMENT: Record<string, string> = { box: 'box', hub: 'hub', pc: 'pc' };

/** One line per server the box holds or is about to gain or lose; empty when there are none. */
export function renderBoxMcpLines(view: BoxMcpStatusView, boxRef = '<box>'): string[] {
  const rows = view.servers.filter((s) => s.held || s.wanted);
  if (rows.length === 0) {
    return view.library ? ['  (none)'] : [];
  }
  const width = Math.max(...rows.map((s) => s.name.length));
  const lines = rows.map((s) => {
    const state =
      s.held && !s.wanted
        ? 'removed at next sync'
        : !s.held
          ? 'added at next sync'
          : s.behind
            ? 'changed: updated at next sync'
            : 'in box';
    const call = s.lastCall
      ? `  last call ${s.lastCall.tool} (${s.lastCall.decision}, ${s.lastCall.at})`
      : '';
    const bound = s.binding ? `  box binding: ${s.binding === 'include' ? 'on' : 'off'}` : '';
    return printable(
      `  ${s.name.padEnd(width)}  ${(PLACEMENT[s.placement] ?? s.placement).padEnd(3)}  ${state}${bound}${call}`,
    );
  });
  if (rows.some((s) => s.behind)) {
    lines.push(`  apply with: agentbox mcp sync ${boxRef}`);
  }
  return lines;
}

/** How long `status` waits on hubs for its MCP section, health probe included. */
const STATUS_DEADLINE_MS = 5_000;

/**
 * The box's MCP view from the hub that owns it, the other hub on a miss (as
 * `withOwningHub` does), or null when no hub answers in time. Best effort:
 * `status` must never wait on a hub. One deadline covers both hubs: once it
 * passes, the in-flight request is aborted and the second hub is not asked.
 */
export async function fetchBoxMcpQuiet(
  box: Pick<BoxRecord, 'id'> & Parameters<typeof boxOwningHubIsLocal>[0],
): Promise<BoxMcpStatusView | null> {
  // Loaded before the clock starts: the client imports the hub contract on its
  // first call, which alone can outlast the deadline on a cold machine (#696).
  await import('../control-plane/hub-contract-client.js');
  const { resolveHubApiTarget } = await import('./control-plane.js');
  const ownerLocal = boxOwningHubIsLocal(box);
  const ac = new AbortController();
  // No health probe (it has no timeout of its own): the route itself carries
  // the signal. An older hub answers it with an error, which reads as "no section".
  const ask = async (preferLocal: boolean): Promise<BoxMcpStatusView | null> => {
    if (ac.signal.aborted) return null;
    try {
      const target = await resolveHubApiTarget(undefined, { quiet: true, preferLocal });
      if (!target || ac.signal.aborted) return null;
      return await new HubApiClient(target).boxMcpStatus(box.id, { signal: ac.signal });
    } catch {
      return null;
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve(null);
    }, STATUS_DEADLINE_MS);
    timer.unref();
  });
  try {
    return await Promise.race([
      (async () => (await ask(ownerLocal)) ?? (await ask(!ownerLocal)))(),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Box-supplied text without control characters, before it reaches a terminal. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

export const mcpSyncCommand = new Command('sync')
  .description(
    "Sync a box's library MCP servers now: the box re-reads its set and running agents refresh their tools",
  )
  .argument('<box>', 'box ref: project index, id, id prefix or name')
  .action(async (ref: string) => {
    try {
      const box = await resolveBoxOrExit(ref);
      const outcome = await withOwningHub(box, async (client) => {
        const r = await client.syncBoxMcp(box.id);
        if (r.status === 'failed') {
          log.error(`${box.name}: sync failed: ${printable(r.detail ?? '')}`);
          process.exitCode = 1;
          return;
        }
        if (r.status === 'not-running') {
          log.info(`${box.name}: not running; it syncs when it is started or resumed`);
          return;
        }
        log.success(`${box.name}: synced${r.detail ? ` (${printable(r.detail)})` : ''}`);
      });
      if (outcome === 'not-found') reportBoxNotOnAnyHub(box);
    } catch (err) {
      handleLifecycleError(err);
    }
  });
