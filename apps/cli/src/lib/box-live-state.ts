/**
 * A cloud box's live state, and bringing it up, from a PC that may hold no
 * credential for its provider.
 *
 * A teammate's PC reaches a box the control box built (`agentbox hub adopt`)
 * with its own SSH key, but has no Hetzner (or Vercel, ...) token: asking the
 * provider's API from here can only fail, and `probeState` reads every failure
 * as `missing`. For a hub box this PC holds no credential for, the hub answers
 * instead (its box payload carries the state) and starts the box when it is
 * down. And for a hub box a local probe calls `missing`, the hub confirms it
 * first: a refused token is not a destroyed box.
 */
import {
  isOtherHubDockerBox,
  UserFacingError,
  type BoxRecord,
  type BoxRuntimeState,
  type Provider,
} from '@agentbox/core';
import { hasLocalProviderCredential } from '../provider/registry.js';
import { HubApiError, type HubApiClient } from '../control-plane/hub-api-client.js';

/** What the hub can say about, and do to, a box it manages. */
export interface HubBoxOps {
  /** Its state as the hub reports it; null when the hub could not say. */
  state(box: BoxRecord): Promise<BoxRuntimeState | null>;
  /** Start it on the hub (the hub holds the provider credential). */
  start(box: BoxRecord): Promise<void>;
}

export interface LiveStateDeps {
  hub?: HubBoxOps;
  hasCredential?: (provider: string) => Promise<boolean>;
  /** How long a hub start may take to show `running`. */
  startTimeoutMs?: number;
  pollMs?: number;
}

const isHubBox = (box: BoxRecord): boolean => Boolean(box.cloud?.controlPlaneUrl);

/** The hub payload's state as a runtime state; null for one that is none (pure). */
export function runtimeStateOf(state: string | undefined): BoxRuntimeState | null {
  switch (state) {
    case 'running':
    case 'paused':
    case 'stopped':
    case 'missing':
      return state;
    case 'destroyed':
      return 'missing';
    default:
      return null;
  }
}

/** True when this PC must ask the hub for `box` (a hub box, and no credential here for its provider). */
export async function needsHub(box: BoxRecord, deps: LiveStateDeps = {}): Promise<boolean> {
  if (!isHubBox(box)) return false;
  // Its container is on the control box's engine: no local probe can see it.
  if (isOtherHubDockerBox(box)) return true;
  const has = deps.hasCredential ?? hasLocalProviderCredential;
  return !(await has(box.provider ?? 'docker'));
}

/** `provider.probeState`, answered by the hub where this PC cannot ask the provider. */
export async function probeBoxState(
  provider: Provider,
  box: BoxRecord,
  deps: LiveStateDeps = {},
): Promise<BoxRuntimeState> {
  if (!isHubBox(box)) return provider.probeState(box);
  const hub = deps.hub ?? defaultHubOps();
  if (await needsHub(box, deps)) {
    const s = await hub.state(box).catch(() => null);
    if (s === null) {
      throw new UserFacingError(
        `this computer has no ${box.provider ?? 'cloud'} credential, and the hub did not answer for ${box.name}; check \`agentbox hub status\``,
      );
    }
    return s;
  }
  const local = await provider.probeState(box);
  if (local !== 'missing') return local;
  // A refused or expired token reads as `missing` too: the hub decides.
  return (await hub.state(box).catch(() => null)) ?? 'missing';
}

/** `provider.start`, through the hub where this PC cannot reach the provider. */
export async function startBoxVia(
  provider: Provider,
  box: BoxRecord,
  deps: LiveStateDeps = {},
): Promise<BoxRecord> {
  if (!(await needsHub(box, deps))) return provider.start(box);
  const hub = deps.hub ?? defaultHubOps();
  await hub.start(box);
  const deadline = Date.now() + (deps.startTimeoutMs ?? 5 * 60_000);
  const pollMs = deps.pollMs ?? 3000;
  for (;;) {
    const state = await hub.state(box).catch(() => null);
    // The record is returned as it was: an SSH box (hetzner, digitalocean)
    // keeps its address across a start, and this PC cannot ask the provider
    // for anything newer.
    if (state === 'running') return box;
    if (state === 'missing') {
      throw new UserFacingError(`the hub says ${box.name} no longer exists; was it destroyed?`);
    }
    if (Date.now() > deadline) {
      throw new UserFacingError(
        `the hub started ${box.name}, but it is not running yet; try again in a minute`,
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Run `fn` against the hub at `url` (undefined: the configured hub), quietly. */
export type RunOnHub = <T>(
  url: string | undefined,
  fn: (c: HubApiClient) => Promise<T>,
) => Promise<{ ok: true; value: T } | { ok: false; error: string }>;

const isNotFound = (err: unknown): boolean =>
  err instanceof HubApiError && (err.status === 404 || err.code === 'not_found');

/**
 * The hub's view of a box and its start. The box is looked up by id, and by
 * name only when the hub says the id is unknown (a 404): a refusal (403) must
 * never land on another box that happens to share the name. A read may fall
 * back from the box's own hub to the configured one; a start acts only on the
 * box's own hub.
 */
export function hubBoxOps(run: RunOnHub): HubBoxOps {
  const lookup = (box: BoxRecord) => async (c: HubApiClient) => {
    try {
      return await c.getBox(box.id);
    } catch (err) {
      if (isNotFound(err)) return c.getBox(box.name);
      throw err;
    }
  };
  const own = (box: BoxRecord): string | undefined => box.cloud?.controlPlaneUrl;
  return {
    async state(box) {
      const first = own(box) ? await run(own(box), lookup(box)) : null;
      const r = first?.ok ? first : await run(undefined, lookup(box));
      return r.ok ? runtimeStateOf(r.value.state ?? r.value.status) : null;
    },
    async start(box) {
      const r = await run(own(box), async (c) => {
        const b = await lookup(box)(c);
        await c.lifecycle(b.id, 'start');
      });
      if (!r.ok) throw new UserFacingError(`the hub could not start ${box.name}: ${r.error}`);
    },
  };
}

function defaultHubOps(): HubBoxOps {
  return hubBoxOps(async (url, fn) => {
    const { withHubClientQuiet } = await import('../control-plane/with-hub.js');
    return withHubClientQuiet(url ? { url } : {}, fn);
  });
}
