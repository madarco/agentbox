/**
 * Which relay does a given box actually talk to?
 *
 * A docker box (and a cloud box created with no control box configured) uses the
 * laptop's own loopback relay. A box created against a control box registers
 * THERE instead — its host-action approvals, status and registry row all live on
 * the VPS. Anything on this host that reaches for "the relay" has to ask which
 * one, or it silently talks to the wrong mailbox: that is why the attach footer
 * and `agentbox agent approvals` used to show nothing for a hub box.
 */
import type { BoxRecord } from '@agentbox/core';
import { HubApiClient } from './hub-api-client.js';
import { boxOwningHubIsLocal } from '@agentbox/core';

/**
 * - a target      — the control box this box registered with, plus its bearer.
 * - `none`        — no control box in play; the local relay is the whole story.
 * - `no-token`    — a control box we can name but can't authenticate to.
 */
export type BoxPlane = { url: string; adminToken: string } | 'none' | 'no-token';

/**
 * The bits of a box that decide which relay it uses. Deliberately narrower than
 * `BoxRecord`: a box that exists only on the control box has no local record at
 * all, and the dashboard must still resolve its plane from the merged listing
 * row (`DashboardBox`) to show its approval marker.
 */
export type PlaneAddressable = Pick<BoxRecord, 'provider' | 'cloud'>;

/**
 * True when this box's relay, mailbox and status all live on THIS machine's hub,
 * so there is no plane to resolve at all.
 *
 * Two signals, in this order:
 *   1. A RECORDED plane wins. `cloud.controlPlaneUrl` is written by the
 *      hub-create and adopt paths, i.e. exactly on the boxes a control box owns
 *      — including a `remote-docker` box it built on its own engine
 *      (`docker:hub`), which the provider family alone would misroute back here.
 *   2. Otherwise the owning-hub family decides, via {@link boxOwningHubIsLocal}
 *      and NOT an inline `provider === 'docker'` test. `remote-docker` is a
 *      container on another machine's engine, but the box registers with the
 *      LOCAL relay (the local hub drives that engine over SSH), so its approvals
 *      and its status snapshot are here. Calling it remote sent both reads to a
 *      hub that never wrote them.
 */
export function boxAnswersOnLocalHub(box: PlaneAddressable): boolean {
  if (box.cloud?.controlPlaneUrl) return false;
  return boxOwningHubIsLocal(box);
}

/**
 * Resolve the control box holding this box's state, and the bearer for it.
 *
 * The URL comes from the box's own record first: `cloud.controlPlaneUrl` is the
 * plane it actually registered with, which survives a later config change (or
 * removal) on this host — exactly the case where box state would otherwise
 * become unreachable forever. Only then does it fall back to
 * `relay.controlPlaneUrl`.
 *
 * The token isn't persisted per box, so it always comes from the environment /
 * the setup-written env file. Distinguishing `no-token` from `none` matters: no
 * plane at all means there is genuinely nothing to ask, while a known plane we
 * can't authenticate to is an answer we never got.
 *
 * A box the local hub owns short-circuits to `none` — see
 * {@link boxAnswersOnLocalHub}, the same rule `mergeHubBoxes` applies.
 *
 * Imports lazily: this runs on paths that also serve hosts with no control box
 * at all (every attach, every destroy), which shouldn't pay to load config +
 * relay code.
 */
export async function resolveBoxPlane(box: PlaneAddressable): Promise<BoxPlane> {
  if (boxAnswersOnLocalHub(box)) return 'none';
  const { loadEffectiveConfig } = await import('@agentbox/config');
  const { loadControlPlaneEnv } = await import('./env-file.js');
  const cfg = await loadEffectiveConfig(process.cwd()).catch(() => null);
  const configured = cfg?.effective.relay.controlPlaneUrl;
  // The legacy shared-key fallback is for the machine's own hub, never a `--hub` override.
  const machineHub = cfg?.layers.global.values.relay?.controlPlaneUrl;
  const url = (box.cloud?.controlPlaneUrl ?? configured ?? '').replace(/\/+$/, '');
  if (!url) return 'none';
  loadControlPlaneEnv();
  // Per URL: the box may belong to an older hub than the configured one, and a
  // credential must never reach a hub that did not issue it.
  const { hubBearerFor } = await import('@agentbox/sandbox-core');
  const adminToken = hubBearerFor(url, 'admin', { configuredUrl: machineHub });
  return adminToken ? { url, adminToken } : 'no-token';
}

/**
 * The hub that owns a box's approvals, resolved to its `/api/v1` target.
 *
 * Mirrors {@link resolveBoxPlane} but for the *client* surface: the URL comes
 * from `cloud.controlPlaneUrl` first (survives a config change on this host),
 * else `relay.controlPlaneUrl`, and the Bearer is the hub API key
 * (`AGENTBOX_HUB_API_KEY`) — not the admin token. A box the local hub owns
 * short-circuits to `none` (see {@link boxAnswersOnLocalHub}).
 */
type BoxHubTarget = { url: string; apiKey: string } | 'none' | 'no-token';

async function resolveBoxHubTarget(box: PlaneAddressable): Promise<BoxHubTarget> {
  if (boxAnswersOnLocalHub(box)) return 'none';
  const { loadEffectiveConfig } = await import('@agentbox/config');
  const { loadControlPlaneEnv } = await import('./env-file.js');
  const cfg = await loadEffectiveConfig(process.cwd()).catch(() => null);
  const configured = cfg?.effective.relay.controlPlaneUrl;
  // The legacy shared-key fallback is for the machine's own hub, never a `--hub` override.
  const machineHub = cfg?.layers.global.values.relay?.controlPlaneUrl;
  const url = (box.cloud?.controlPlaneUrl ?? configured ?? '').replace(/\/+$/, '');
  if (!url) return 'none';
  loadControlPlaneEnv();
  const { hubBearerFor } = await import('@agentbox/sandbox-core');
  const apiKey = hubBearerFor(url, 'api', { configuredUrl: machineHub });
  return apiKey ? { url, apiKey } : 'no-token';
}

/** Where to read/answer this box's host-action approvals, over the hub `/api/v1`. */
export interface BoxPromptSource {
  /** For list/answer (`agent approvals`/`approve`). */
  client: HubApiClient;
  /** For the footer's low-level SSE prompt stream. */
  baseUrl: string;
  apiKey?: string;
  /** True when `baseUrl` is a control box rather than this laptop's hub. */
  remote: boolean;
  /**
   * Set when the box lives on a control box we couldn't authenticate to. The
   * source falls back to the local hub (which will simply have nothing), so
   * callers can degrade quietly but still explain the silence.
   */
  unauthenticatedPlane?: string;
}

/**
 * Resolve the prompt mailbox for a box as a hub `/api/v1` client + SSE target.
 *
 * A box the local hub owns (or a cloud box with no control box) answers on the **local hub**,
 * which is auto-started here so `/api/v1` is actually available (a bare relay
 * can't serve it). A cloud box on a plane answers on that control box, keyed by
 * the hub API key. A named-but-unauthenticated plane degrades to the local hub
 * and sets `unauthenticatedPlane` so callers can explain the silence.
 *
 * Returns null only when even the local hub can't be resolved/started (`quiet`
 * suppresses the autostart + error print — used by the dashboard TUI, which owns
 * the screen and must not spawn a spinner mid-render).
 */
export async function resolveBoxPromptSource(
  box: PlaneAddressable,
  opts: { quiet?: boolean } = {},
): Promise<BoxPromptSource | null> {
  const target = await resolveBoxHubTarget(box).catch(() => 'none' as const);
  if (target === 'none' || target === 'no-token') {
    const { resolveHubApiTarget } = await import('../commands/control-plane.js');
    const local = await resolveHubApiTarget(undefined, { preferLocal: true, quiet: opts.quiet });
    if (!local) return null;
    return {
      client: new HubApiClient(local),
      baseUrl: local.url,
      apiKey: local.apiKey,
      remote: false,
      ...(target === 'no-token'
        ? { unauthenticatedPlane: box.cloud?.controlPlaneUrl ?? '(configured control box)' }
        : {}),
    };
  }
  return {
    client: new HubApiClient(target),
    baseUrl: target.url,
    apiKey: target.apiKey,
    remote: true,
  };
}

/** Warn at most once per process — an attach may resolve this several times. */
let warnedNoToken = false;

/**
 * The `runWrappedAttach` options that point the attach footer's prompt stream at
 * the right hub. Spread into the call: `...(await attachRelayOptions(box))`.
 *
 * A box on a plane we can't authenticate to degrades to the local hub — the
 * footer then behaves exactly as it did before this existed (silent) — but says
 * so once, since a silent footer on a blocked box is otherwise unexplainable. A
 * hub that can't be resolved at all yields an empty base URL, which
 * `subscribePrompts` treats as a no-op stream — attach never breaks over it.
 */
export async function attachRelayOptions(
  box: PlaneAddressable,
): Promise<{ hubBaseUrl: string; hubApiKey?: string }> {
  const source = await resolveBoxPromptSource(box);
  if (!source) return { hubBaseUrl: '' };
  if (source.unauthenticatedPlane !== undefined && !warnedNoToken) {
    warnedNoToken = true;
    process.stderr.write(
      `note: this box's approvals live on ${source.unauthenticatedPlane}, but no hub API key is available here,\n` +
        "      so the attach footer can't show them. Set AGENTBOX_HUB_API_KEY, or answer them with\n" +
        '      `agentbox hub approvals list` / `agentbox hub approvals answer`.\n',
    );
  }
  return { hubBaseUrl: source.baseUrl, hubApiKey: source.apiKey };
}
