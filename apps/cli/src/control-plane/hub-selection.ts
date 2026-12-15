/**
 * Which hub this CLI process talks to (docs/plans/multi-hub-plan.md, "the
 * selection slice"): `--hub` > `hub.default` (user config, project then global)
 * > `hub.active` (global) > the machine's control box (`relay.controlPlaneUrl`)
 * > `local`. Resolved once per command by the root `preAction` hook
 * ({@link applyHubSelection}) and applied as an in-process override of
 * `relay.controlPlaneUrl`, so every reader of that key follows it while the
 * files and child processes keep the machine's own value.
 */
import { readFileSync } from 'node:fs';
import {
  getControlPlaneUrlOverride,
  loadEffectiveConfig,
  loadGlobalConfigValues,
  setControlPlaneUrlOverride,
} from '@agentbox/config';
import {
  controlPlaneDeployPath,
  deployedHubApiTarget,
  hubBearerFor,
  LOCAL_HUB_NAME,
  normalizeHubUrl,
  pinMachineHubEnv,
  readHubRegistry,
  suggestHubName,
} from '@agentbox/sandbox-core';

/** A remote hub this machine can talk to. */
export interface KnownHub {
  name: string;
  url: string;
  /** The machine's control box (`relay.controlPlaneUrl`). */
  controlBox: boolean;
}

export type HubChoiceSource = 'flag' | 'project' | 'global' | 'active' | 'control-box' | 'default';

export interface HubChoice {
  name: string;
  /** null: this machine's hub. */
  url: string | null;
  source: HubChoiceSource;
}

export class UnknownHubError extends Error {
  constructor(
    readonly hubName: string,
    readonly from: string,
    readonly known: readonly string[],
  ) {
    super(`no hub named ${hubName} (${from}); known hubs: ${known.join(', ')}`);
    this.name = 'UnknownHubError';
  }
}

/** The machine's control box from the GLOBAL config, untouched by any override. */
export async function machineControlPlaneUrl(): Promise<string | undefined> {
  const values = await loadGlobalConfigValues().catch(() => ({}) as Record<string, never>);
  const url = (values as { relay?: { controlPlaneUrl?: unknown } }).relay?.controlPlaneUrl;
  return typeof url === 'string' && url.trim() ? normalizeHubUrl(url) : undefined;
}

/** The box-facing URL of a hub exposed on THIS machine (`hub expose`), if any. */
function exposedPublicUrl(): string | undefined {
  try {
    const rec = JSON.parse(readFileSync(controlPlaneDeployPath(), 'utf8')) as {
      provider?: string;
      publicUrl?: string;
    };
    return rec.provider === 'local' && rec.publicUrl ? normalizeHubUrl(rec.publicUrl) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The remote hubs, registry order, plus the machine's control box when it is not
 * registered (under `remote`, today's name, when free). A hub exposed on this
 * machine is `local`, never listed here. Pure on its inputs.
 */
export function knownHubsFrom(
  registry: readonly { name: string; url: string }[],
  controlBoxUrl: string | undefined,
  exposedUrl: string | undefined,
): KnownHub[] {
  const cb = controlBoxUrl ? normalizeHubUrl(controlBoxUrl) : undefined;
  const out: KnownHub[] = registry
    .filter((h) => h.url !== exposedUrl)
    .map((h) => ({ name: h.name, url: h.url, controlBox: h.url === cb }));
  if (cb && cb !== exposedUrl && !out.some((h) => h.url === cb)) {
    const taken = new Set(out.map((h) => h.name));
    const name = taken.has('remote') ? suggestHubName(cb) : 'remote';
    out.unshift({ name, url: cb, controlBox: true });
  }
  return out;
}

export async function knownHubs(): Promise<KnownHub[]> {
  return knownHubsFrom(readHubRegistry(), await machineControlPlaneUrl(), exposedPublicUrl());
}

/**
 * Resolve the ladder. Pure on its inputs; `known` is {@link knownHubs}. Throws
 * {@link UnknownHubError} for a name nothing knows.
 */
export function chooseHub(input: {
  flag?: string;
  defaultName?: string;
  defaultFrom?: 'project' | 'global';
  active?: string;
  known: readonly KnownHub[];
  /** Given: a config name nothing knows is reported here and the ladder goes on. */
  onUnknown?: (err: UnknownHubError) => void;
}): HubChoice {
  const pick = (name: string, source: HubChoiceSource, from: string): HubChoice => {
    if (name === LOCAL_HUB_NAME) return { name, url: null, source };
    const hub = input.known.find((h) => h.name === name);
    if (!hub) {
      throw new UnknownHubError(name, from, [LOCAL_HUB_NAME, ...input.known.map((h) => h.name)]);
    }
    return { name, url: hub.url, source };
  };
  const lenient = (name: string, source: HubChoiceSource, from: string): HubChoice | null => {
    try {
      return pick(name, source, from);
    } catch (err) {
      if (!input.onUnknown || !(err instanceof UnknownHubError)) throw err;
      input.onUnknown(err);
      return null;
    }
  };
  if (input.flag) return pick(input.flag, 'flag', '--hub');
  if (input.defaultName) {
    const from = input.defaultFrom ?? 'project';
    const c = lenient(input.defaultName, from, `hub.default in the ${from} config`);
    if (c) return c;
  }
  if (input.active) {
    const c = lenient(input.active, 'active', 'hub.active');
    if (c) return c;
  }
  const cb = input.known.find((h) => h.controlBox);
  if (cb) return { name: cb.name, url: cb.url, source: 'control-box' };
  return { name: LOCAL_HUB_NAME, url: null, source: 'default' };
}

/** {@link chooseHub} for this machine's config and `cwd`. */
export async function resolveHubChoice(
  flag?: string,
  cwd: string = process.cwd(),
  onUnknown?: (err: UnknownHubError) => void,
): Promise<HubChoice> {
  const cfg = await loadEffectiveConfig(cwd);
  const src = cfg.sources['hub.default'];
  return chooseHub({
    flag,
    defaultName: cfg.effective.hub.default || undefined,
    defaultFrom: src === 'global' ? 'global' : 'project',
    active: cfg.effective.hub.active || undefined,
    known: await knownHubs(),
    onUnknown,
  });
}

let applied: HubChoice | null = null;

/** The choice the root hook applied for this command, or null (none applied). */
export function appliedHubChoice(): HubChoice | null {
  return applied;
}

/**
 * The hub URL a resolver must treat as named on purpose: an explicit `--url`, or
 * a remote hub the selection points at. Such a URL skips the exposed-loopback
 * shortcut, which only applies to this machine's own hub.
 */
export function explicitHubUrl(urlFlag?: string): string | undefined {
  if (urlFlag) return urlFlag;
  const ov = getControlPlaneUrlOverride();
  return typeof ov === 'string' ? ov : undefined;
}

/** True when the selection points at this machine's hub over a configured control box. */
export function localHubSelected(): boolean {
  return getControlPlaneUrlOverride() === null;
}

/**
 * Apply the selection for this process. Nothing changes when it lands on the
 * machine's default (its control box, or `local` with none). Otherwise
 * `relay.controlPlaneUrl` is overridden in-process, and for another remote hub
 * the two credential keys the CLI exported for the machine's control box are
 * re-scoped to that hub's own bearers (pinned first, so a daemon spawned during
 * the command still gets the machine's).
 */
export async function applyHubSelection(
  flag?: string,
  onUnknown?: (err: UnknownHubError) => void,
): Promise<HubChoice | null> {
  // A control box's own processes are the hub; they never follow a selection.
  if (deployedHubApiTarget()) return null;
  const choice = await resolveHubChoice(flag, process.cwd(), onUnknown);
  applied = choice;
  const machine = await machineControlPlaneUrl();
  if (choice.url === null) {
    // `local` on a machine with no control box, or one exposed here, is the default.
    if (machine && machine !== exposedPublicUrl()) setControlPlaneUrlOverride(null);
    return choice;
  }
  if (choice.url === machine) return choice;
  setControlPlaneUrlOverride(choice.url);
  pinMachineHubEnv();
  for (const [key, kind] of [
    ['AGENTBOX_HUB_API_KEY', 'api'],
    ['AGENTBOX_RELAY_ADMIN_TOKEN', 'admin'],
  ] as const) {
    // An explicitly exported key wins inside hubBearerFor, so it survives here.
    const bearer = hubBearerFor(choice.url, kind, { configuredUrl: machine });
    if (bearer) process.env[key] = bearer;
    else delete process.env[key];
  }
  return choice;
}

/** Test seam. */
export function resetHubSelection(): void {
  applied = null;
  setControlPlaneUrlOverride(undefined);
}
