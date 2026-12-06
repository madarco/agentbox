/**
 * Every hub this machine works with, for `agentbox hub target --json --all`, the
 * merged `ls` listing and the macOS tray: the configured hub, plus this machine's
 * own hub when a control box on another machine is configured and boxes live
 * here too (a vz VM, a local docker box). At most two entries until multi-hub;
 * the shape is multi-hub's (docs/plans/local-hub-exception-plan.md).
 */
import { boxOwningHubIsLocal, type HubOwned } from '@agentbox/core';
import type { HubTarget } from '../commands/hub.js';

/** `local` is the hub on this machine, `remote` a control box elsewhere. */
export type HubName = 'local' | 'remote';

/** One `hub target --json --all` entry. Key order is the wire order the tray reads. */
export interface HubTargetEntry extends HubTarget {
  name: HubName;
  /** The hub the CLI talks to by default (the configured one). */
  active: boolean;
  /** Boxes this machine's hub owns, on the inactive local entry only. */
  localBoxes?: number;
}

function entry(name: HubName, t: HubTarget, active: boolean, localBoxes?: number): HubTargetEntry {
  return {
    name,
    mode: t.mode,
    url: t.url,
    token: t.token,
    onThisMachine: t.onThisMachine,
    active,
    ...(localBoxes === undefined ? {} : { localBoxes }),
  };
}

/**
 * The entries from the configured hub (`primary`) and this machine's hub
 * (`local`, resolved with `preferLocal`). Pure.
 *
 *   - no control box, or the control box IS this machine (`hub expose`): one
 *     entry, named `local`;
 *   - a control box elsewhere: `remote` (active) then `local` (inactive) with
 *     the count of boxes it owns.
 */
export function hubTargetsFrom(
  primary: HubTarget,
  local: HubTarget | null,
  localBoxes: number,
): HubTargetEntry[] {
  if (primary.onThisMachine || !local || local.url === primary.url) {
    return [entry(primary.onThisMachine ? 'local' : 'remote', primary, true)];
  }
  return [entry('remote', primary, true), entry('local', local, false, localBoxes)];
}

/**
 * How many records in this machine's state.json its own hub owns. Adopted
 * control-box boxes sit in state.json too, so count by the ownership predicate,
 * not by record.
 */
export function countLocallyOwned(records: readonly HubOwned[]): number {
  return records.filter((r) => boxOwningHubIsLocal(r)).length;
}

/** {@link countLocallyOwned} over `~/.agentbox/state.json`; 0 when it cannot be read. */
export async function localBoxCount(): Promise<number> {
  const { readState } = await import('@agentbox/sandbox-core');
  const state = await readState().catch(() => ({ boxes: [] }));
  return countLocallyOwned(state.boxes);
}

/** Resolve {@link hubTargetsFrom} for this machine's config. */
export async function resolveHubTargets(urlFlag?: string): Promise<HubTargetEntry[]> {
  const { resolveHubTarget } = await import('../commands/hub.js');
  const primary = await resolveHubTarget(urlFlag);
  if (primary.onThisMachine) return hubTargetsFrom(primary, null, 0);
  const [local, count] = await Promise.all([
    resolveHubTarget(undefined, { preferLocal: true }).catch(() => null),
    localBoxCount(),
  ]);
  return hubTargetsFrom(primary, local, count);
}
