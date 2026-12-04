import type { ListedBox } from '@agentbox/sandbox-docker';
import { providerForBox } from '../provider/registry.js';
import type { BoxRuntimeState } from '@agentbox/core';
import { needsHub, probeBoxState, runtimeStateOf } from './box-live-state.js';

/** Per-box probe budget. A hung cloud SDK call must not stall the whole list. */
const PROBE_TIMEOUT_MS = 4000;

/**
 * Overwrite the optimistic `state` that `listBoxes()` hardcodes to `'running'`
 * for cloud boxes (it skips the SDK round-trip — see lifecycle.ts) with a real
 * `provider.probeState()`. Docker boxes already carry a live `docker inspect`
 * state and are left untouched.
 *
 * Mutates `boxes` in place. Probes run in parallel; a probe that throws or
 * exceeds {@link PROBE_TIMEOUT_MS} leaves that box's existing state as-is so the
 * command stays responsive (e.g. missing/expired cloud creds, a wedged SDK call)
 * rather than blocking or blanking every cloud row.
 */
export async function applyLiveCloudStates(boxes: ListedBox[]): Promise<void> {
  const cloud = boxes.filter((b) => b.provider && b.provider !== 'docker');
  // A hub box this PC holds no credential for: the hub's list answers for all
  // of them in one call, instead of a round trip per box.
  const viaHub = new Set<ListedBox>();
  for (const b of cloud) if (await needsHub(b)) viaHub.add(b);
  const hubStates = viaHub.size > 0 ? await withTimeout(hubListStates(), PROBE_TIMEOUT_MS) : null;
  await Promise.all(
    cloud.map(async (b) => {
      if (viaHub.has(b)) {
        const state = hubStates?.get(b.id) ?? hubStates?.get(b.name);
        if (state) b.state = state;
        return;
      }
      try {
        const provider = await providerForBox(b);
        const state = await withTimeout(probeBoxState(provider, b), PROBE_TIMEOUT_MS);
        if (state !== null) b.state = state;
      } catch {
        // Leave b.state at the listBoxes literal — best-effort freshness.
      }
    }),
  );
}

/** The configured hub's box states by id and by name; empty when it does not answer. */
async function hubListStates(): Promise<Map<string, BoxRuntimeState>> {
  const out = new Map<string, BoxRuntimeState>();
  const { withHubClientQuiet } = await import('../control-plane/with-hub.js');
  const r = await withHubClientQuiet({}, (c) => c.listBoxes());
  if (!r.ok) return out;
  for (const hb of r.value) {
    const state = runtimeStateOf(hb.state ?? hb.status);
    if (!state) continue;
    out.set(hb.id, state);
    if (hb.name) out.set(hb.name, state);
  }
  return out;
}

/** Resolve to the promise's value, or `null` if it doesn't settle within `ms`. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    if (typeof t.unref === 'function') t.unref();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      () => {
        clearTimeout(t);
        resolve(null);
      },
    );
  });
}
