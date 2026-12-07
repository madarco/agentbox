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
import {
  reportBoxNotOnAnyHub,
  withHubClientQuiet,
  withOwningHub,
} from '../control-plane/with-hub.js';
import { handleLifecycleError } from './_errors.js';

const PLACEMENT: Record<string, string> = { box: 'box', hub: 'hub', pc: 'pc' };

/** One line per server the box holds or is about to gain or lose; empty when there are none. */
export function renderBoxMcpLines(view: BoxMcpStatusView): string[] {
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
    return `  ${s.name.padEnd(width)}  ${(PLACEMENT[s.placement] ?? s.placement).padEnd(3)}  ${state}${bound}${call}`;
  });
  if (rows.some((s) => s.behind)) {
    lines.push('  apply with: agentbox mcp sync <box>');
  }
  return lines;
}

/** The box's MCP view from its owning hub, or null when no hub answers (best effort). */
export async function fetchBoxMcpQuiet(
  box: Pick<BoxRecord, 'id'> & Parameters<typeof boxOwningHubIsLocal>[0],
): Promise<BoxMcpStatusView | null> {
  const r = await withHubClientQuiet({ preferLocal: boxOwningHubIsLocal(box) }, (client) =>
    client.boxMcpStatus(box.id, { timeoutMs: 5_000 }),
  );
  return r.ok ? r.value : null;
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
          log.error(`${box.name}: sync failed: ${r.detail ?? ''}`);
          process.exitCode = 1;
          return;
        }
        if (r.status === 'not-running') {
          log.info(`${box.name}: not running; it syncs when it starts`);
          return;
        }
        log.success(`${box.name}: synced${r.detail ? ` (${r.detail})` : ''}`);
      });
      if (outcome === 'not-found') reportBoxNotOnAnyHub(box);
    } catch (err) {
      handleLifecycleError(err);
    }
  });
