// Web and VNC links for a box this machine adopted from its control box.
//
// A hetzner/DO box's links are SSH forwards on the loopback of whichever hub
// opens them, so the control box answers with a port on ITS machine. This hub
// resolves them itself instead (`boxLinksResolveOnThisMachine`): the box's own
// ControlMaster from here, plus the Portless route. Two facts are still the
// control box's: whether the box is running (this machine may hold no token for
// the cloud the box lives in, and the control box owns its lifecycle anyway) and
// the VNC password (it lives only in the box and in the control box's record).
import {
  noVncPasswordOf,
  withAdoptedLinkFields,
  type BoxRecord,
  type BoxRuntimeState,
} from '@agentbox/core';
import type { ControlBoxTarget } from '@agentbox/relay';

/** Bound on each round-trip to the control box: this sits on a click. */
const FETCH_MS = 5000;

const RUNTIME_STATES = new Set<BoxRuntimeState>(['running', 'paused', 'stopped', 'missing']);

/** What this hub asks the box's owning hub. Every method answers null when it cannot say. */
export interface OwningHubLinks {
  box(id: string): Promise<{ state?: BoxRuntimeState; vncEnabled?: boolean } | null>;
  /** The owning hub's noVNC viewer URL, which carries the password. */
  vncUrl(id: string): Promise<string | null>;
}

/** The control box's public `/api/v1`, as {@link OwningHubLinks}. */
export function controlBoxLinks(
  target: ControlBoxTarget,
  fetchImpl: typeof fetch = fetch,
): OwningHubLinks {
  const get = async (path: string): Promise<unknown> => {
    try {
      const res = await fetchImpl(`${target.url}/api/v1${path}`, {
        headers: { Authorization: `Bearer ${target.apiKey}` },
        signal: AbortSignal.timeout(FETCH_MS),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  };
  return {
    async box(id) {
      const b = (await get(`/boxes/${encodeURIComponent(id)}`)) as {
        state?: unknown;
        vncEnabled?: unknown;
      } | null;
      if (!b || typeof b !== 'object') return null;
      return {
        ...(RUNTIME_STATES.has(b.state as BoxRuntimeState)
          ? { state: b.state as BoxRuntimeState }
          : {}),
        ...(typeof b.vncEnabled === 'boolean' ? { vncEnabled: b.vncEnabled } : {}),
      };
    },
    async vncUrl(id) {
      const r = (await get(`/boxes/${encodeURIComponent(id)}/vnc`)) as { url?: unknown } | null;
      return typeof r?.url === 'string' ? r.url : null;
    },
  };
}

export interface AdoptedLinkInput {
  box: BoxRecord;
  kind: 'web' | 'vnc';
  /** Null when no control box is configured or reachable from this hub. */
  owner: OwningHubLinks | null;
  rejectsProxyHeaders: boolean;
  /** Aliases other boxes on this machine hold (`aliasesHeldByOthers`). */
  takenAliases?: ReadonlySet<string>;
  persist: (box: BoxRecord) => Promise<void>;
}

export interface AdoptedLinkResult {
  /** The record with the link fields this machine needs, persisted when they changed. */
  box: BoxRecord;
  /** The owning hub's state for the box; undefined when it could not say (probe instead). */
  state?: BoxRuntimeState;
}

/**
 * Fill in what an adopted record lacks to be opened from here: the Portless
 * aliases a create registers, `vncEnabled` as the owning hub reports it, and for
 * a desktop link the VNC password, read off the owning hub's viewer URL once and
 * kept on the record. A record adopted before this existed gets the same fields
 * on its first click.
 */
export async function prepareAdoptedLinks(input: AdoptedLinkInput): Promise<AdoptedLinkResult> {
  const { box, kind, owner } = input;
  const view = owner ? await owner.box(box.id) : null;
  const vncEnabled = view?.vncEnabled ?? box.vncEnabled;
  let vncPassword: string | undefined;
  // The owning hub mints a viewer URL only for a running box it answered for:
  // asking it anything else would only add a round-trip (or a timeout) per click.
  if (
    kind === 'vnc' &&
    owner &&
    view?.state === 'running' &&
    vncEnabled === true &&
    !box.vncPassword
  ) {
    const url = await owner.vncUrl(box.id);
    vncPassword = url ? noVncPasswordOf(url) : undefined;
  }
  const next = withAdoptedLinkFields(box, {
    ...(vncEnabled === undefined ? {} : { vncEnabled }),
    ...(vncPassword ? { vncPassword } : {}),
    rejectsProxyHeaders: input.rejectsProxyHeaders,
    ...(input.takenAliases ? { takenAliases: input.takenAliases } : {}),
  });
  if (next !== box) await input.persist(next);
  return { box: next, ...(view?.state ? { state: view.state } : {}) };
}
