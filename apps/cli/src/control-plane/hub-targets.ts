/**
 * The hubs this machine works with. {@link resolveHubTargets} is the working
 * pair the merged `ls` listing reads: the selected hub, plus this machine's own
 * hub when the selected one is elsewhere and boxes live here too (a vz VM, a
 * local docker box). {@link resolveAllHubTargets} adds every other registered
 * hub, for `agentbox hub target --json --all`, `hub ls` and the macOS tray
 * (docs/plans/multi-hub-plan.md).
 */
import { boxOwningHubIsLocal, type HubOwned } from '@agentbox/core';
import type { HubTarget } from '../commands/hub.js';
import type { HubApiClient } from './hub-api-client.js';

/** `local` is the hub on this machine; any other name is a registered hub (`remote` by default). */
export type HubName = string;

/** One `hub target --json --all` entry. Key order is the wire order the tray reads. */
export interface HubTargetEntry extends HubTarget {
  name: HubName;
  /** The hub this command talks to (`--hub`, `hub.default`, `hub.active`, else the control box). */
  active: boolean;
  /** This machine's control box (`relay.controlPlaneUrl`). */
  controlBox: boolean;
  /** Boxes this machine's hub owns, on the inactive local entry only. */
  localBoxes?: number;
}

function entry(
  name: HubName,
  t: HubTarget,
  active: boolean,
  controlBox: boolean,
  localBoxes?: number,
): HubTargetEntry {
  return {
    name,
    mode: t.mode,
    url: t.url,
    token: t.token,
    onThisMachine: t.onThisMachine,
    active,
    controlBox,
    ...(localBoxes === undefined ? {} : { localBoxes }),
  };
}

/**
 * The entries from the selected hub (`primary`, named `primaryName`) and this
 * machine's hub (`local`, resolved with `preferLocal`). Pure.
 *
 *   - the selected hub is this machine's (no control box, `hub expose`, or
 *     `--hub local`): one entry, named `local`;
 *   - a hub elsewhere: it (active) then `local` (inactive) with the count of
 *     boxes this machine's hub owns.
 */
export function hubTargetsFrom(
  primary: HubTarget,
  local: HubTarget | null,
  localBoxes: number,
  primaryName: HubName = 'remote',
  controlBoxUrl?: string,
): HubTargetEntry[] {
  const isControlBox = (t: HubTarget): boolean => !!controlBoxUrl && t.url === controlBoxUrl;
  if (primary.onThisMachine || !local || local.url === primary.url) {
    const name = primary.onThisMachine ? 'local' : primaryName;
    return [entry(name, primary, true, isControlBox(primary))];
  }
  return [
    entry(primaryName, primary, true, isControlBox(primary)),
    entry('local', local, false, false, localBoxes),
  ];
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

/** Resolve {@link hubTargetsFrom} for this machine's config and the command's hub. */
export async function resolveHubTargets(urlFlag?: string): Promise<HubTargetEntry[]> {
  const { resolveHubTarget } = await import('../commands/hub.js');
  const { knownHubs } = await import('./hub-selection.js');
  const [primary, known] = await Promise.all([resolveHubTarget(urlFlag), knownHubs()]);
  const normalized = primary.url.replace(/\/+$/, '');
  const name = known.find((h) => h.url === normalized)?.name ?? 'remote';
  const controlBoxUrl = known.find((h) => h.controlBox)?.url;
  if (primary.onThisMachine) return hubTargetsFrom(primary, null, 0, name, controlBoxUrl);
  const [local, count] = await Promise.all([
    resolveHubTarget(undefined, { preferLocal: true }).catch(() => null),
    localBoxCount(),
  ]);
  return hubTargetsFrom(primary, local, count, name, controlBoxUrl);
}

/**
 * {@link resolveHubTargets}, then every other registered hub (inactive, with its
 * own token, '' when this machine has none for it). The order the tray reads:
 * the selected hub first, then `local`, then the rest.
 */
export async function resolveAllHubTargets(urlFlag?: string): Promise<HubTargetEntry[]> {
  const pair = await resolveHubTargets(urlFlag);
  const { resolveHubTarget } = await import('../commands/hub.js');
  const { knownHubs } = await import('./hub-selection.js');
  const known = await knownHubs();
  const out = [...pair];
  // `local` is always listed, so a picker can switch back to it.
  if (!out.some((e) => e.name === 'local')) {
    const local = await resolveHubTarget(undefined, { preferLocal: true }).catch(() => null);
    if (local) out.push(entry('local', local, false, false, await localBoxCount()));
  }
  for (const hub of known) {
    if (out.some((e) => e.url === hub.url || e.name === hub.name)) continue;
    const t = await resolveHubTarget(hub.url).catch(() => null);
    if (t) out.push(entry(hub.name, t, false, hub.controlBox));
  }
  return out;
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
