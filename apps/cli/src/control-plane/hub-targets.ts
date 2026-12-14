/**
 * Every hub this machine works with, for `agentbox hub target --json --all`, the
 * merged `ls` listing and the macOS tray: the configured hub, plus this machine's
 * own hub when a control box on another machine is configured and boxes live
 * here too (a vz VM, a local docker box). At most two entries until multi-hub;
 * the shape is multi-hub's (docs/plans/local-hub-exception-plan.md).
 */
import { boxOwningHubIsLocal, type HubOwned } from '@agentbox/core';
import type { HubTarget } from '../commands/hub.js';
import type { HubApiClient } from './hub-api-client.js';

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

/** How a hub is headed when a command shows more than one: `This Mac`, `Control box <host>`. */
export function hubHeading(hub: { name: HubName; url: string }): string {
  if (hub.name === 'local') return process.platform === 'darwin' ? 'This Mac' : 'This computer';
  try {
    return `Control box ${new URL(hub.url).host}`;
  } catch {
    return 'Control box';
  }
}

/** One hub a command asks, with the client to ask it through (null: it could not be reached). */
export interface HubClientEntry {
  name: HubName;
  url: string;
  active: boolean;
  /** This machine's hub owns boxes here (always false on the active entry). */
  owns: boolean;
  client: HubApiClient | null;
}

/**
 * A client per hub of {@link resolveHubTargets}, for the commands that read or
 * act on every hub (`hub approvals`, `credentials renew`). `urlFlag` pins one
 * hub, as it always did. This machine's hub beside a control box is started
 * only when it owns boxes here; otherwise its client is still returned, and a
 * call to it failing means it has nothing to say.
 */
export async function resolveHubClients(urlFlag?: string): Promise<HubClientEntry[]> {
  const { resolveHubApiTarget } = await import('../commands/control-plane.js');
  const { HubApiClient } = await import('./hub-api-client.js');
  const toClient = (t: { url: string; apiKey: string } | null): HubApiClient | null =>
    t ? new HubApiClient(t) : null;
  const entries = urlFlag
    ? (await resolveHubTargets(urlFlag)).slice(0, 1)
    : await resolveHubTargets();
  return Promise.all(
    entries.map(async (e): Promise<HubClientEntry> => {
      const owns = !e.active && (e.localBoxes ?? 0) > 0;
      const target = e.active
        ? await resolveHubApiTarget(urlFlag)
        : await resolveHubApiTarget(undefined, { preferLocal: true, quiet: !owns }).catch(
            () => null,
          );
      return { name: e.name, url: e.url, active: e.active, owns, client: toClient(target) };
    }),
  );
}
