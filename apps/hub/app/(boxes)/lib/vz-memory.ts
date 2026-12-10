// A running vz box's memory on this Mac (docs/plans/vz-memory-plan.md, Phase 1),
// read from its helper when the box list is built. The list is polled (the web
// UI, the tray, every SSE refetch), so a reading is kept a few seconds, and a
// helper that does not answer costs one short timeout and is then left alone
// for longer: the list never waits on a dead helper twice in a row.
import type { Box, BoxMemory } from '../../../lib/boxes/types';

const VZ_PROVIDERS: ReadonlySet<string> = new Set(['vz', 'vz-omarchy', 'vz-macos']);
export const MEMORY_TTL_MS = 5_000;
export const MEMORY_MISS_TTL_MS = 30_000;
const READ_TIMEOUT_MS = 1_500;

export interface VzMemoryDeps {
  read?: (sandboxId: string) => Promise<BoxMemory | null>;
  /** The guest's own memory in use (MiB), from the box's resource samples. */
  guestUsed?: (boxId: string) => number | null;
  now?: () => number;
}

function guestUsedFromPerf(boxId: string): number | null {
  return globalThis.__AGENTBOX_HUB_PERF?.guestMemory(boxId)?.usedMiB ?? null;
}

async function readFromHelper(sandboxId: string): Promise<BoxMemory | null> {
  const vz = await import('@agentbox/sandbox-vz');
  // The read is a state probe then the `memory` op, each with its own timeout:
  // one bound on the whole read keeps a hung helper to one timeout of list time.
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([vz.vzBoxMemory(sandboxId, { timeoutMs: READ_TIMEOUT_MS }), late]);
  } finally {
    clearTimeout(timer);
  }
}

export function createVzMemory(deps: VzMemoryDeps = {}): { apply(box: Box): Promise<Box> } {
  const read = deps.read ?? readFromHelper;
  const guestUsed = deps.guestUsed ?? guestUsedFromPerf;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { at: number; value: BoxMemory | null }>();
  const inflight = new Map<string, Promise<BoxMemory | null>>();

  async function memoryOf(sandboxId: string): Promise<BoxMemory | null> {
    // A destroyed box just stops being listed; drop what has aged out.
    for (const [id, e] of cache) if (now() - e.at >= MEMORY_MISS_TTL_MS) cache.delete(id);
    const hit = cache.get(sandboxId);
    if (hit && now() - hit.at < (hit.value ? MEMORY_TTL_MS : MEMORY_MISS_TTL_MS)) return hit.value;
    const pending = inflight.get(sandboxId);
    if (pending) return pending;
    const p = read(sandboxId)
      .catch(() => null)
      .then((value) => {
        cache.set(sandboxId, { at: now(), value });
        inflight.delete(sandboxId);
        return value;
      });
    inflight.set(sandboxId, p);
    return p;
  }

  return {
    async apply(box) {
      if (!VZ_PROVIDERS.has(box.provider ?? '') || !box.sandboxId) return box;
      if ((box.state ?? box.status) !== 'running') {
        // A stopped box's next start is a new VM: read it fresh then.
        cache.delete(box.sandboxId);
        return box;
      }
      const memory = await memoryOf(box.sandboxId);
      if (!memory) return box;
      // VZ never takes memory back from a guest, so a box holds its size on the
      // Mac after any busy moment; what it uses now is the guest's own reading.
      const guest = guestUsed(box.id);
      return {
        ...box,
        memory: guest === null ? memory : { ...memory, guestUsedMiB: Math.round(guest) },
      };
    },
  };
}
