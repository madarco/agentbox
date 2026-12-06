/**
 * What the running vz VMs of this Mac really cost, read from each helper's `memory` op
 * (docs/plans/vz-memory-plan.md). The hub's box payload (`memory`) and `agentbox doctor` read it.
 */
import { totalmem } from 'node:os';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { probeHelper, type HelperState, type MemoryResult } from './helper-client.js';
import { vzBakesDir, vzBoxDir, vzBoxesDir } from './paths.js';

/**
 * VZ's own overhead on top of the guest's size: the largest seen in Phase 0 (8723 MiB on an
 * 8192 MiB box restored from a save).
 */
export const VZ_MEMORY_OVERHEAD_MIB = 600;

const DEFAULT_TIMEOUT_MS = 1_500;

export interface VzBoxMemory {
  /** What the VM holds on this Mac, counted as {@link countedMemoryMiB} says. */
  usedMiB: number;
  /** The configured size (`--size`). */
  sizeMiB: number;
}

/**
 * What a VM counts for. The footprint is honest for a cold-booted VM but reads high after a
 * restore (which commits the whole guest at once), so a restored VM counts as its size plus
 * overhead, and no VM counts above that. Null before the VM has started.
 */
export function countedMemoryMiB(
  m: Pick<MemoryResult, 'configuredMiB' | 'footprintMiB'>,
  bootedFrom: HelperState['bootedFrom'],
): number | null {
  if (m.footprintMiB === undefined) return null;
  const cap = m.configuredMiB + VZ_MEMORY_OVERHEAD_MIB;
  return bootedFrom === 'restore' ? cap : Math.min(m.footprintMiB, cap);
}

interface ReadOptions {
  /** HOME whose `~/.agentbox/vz` holds the boxes (tests and scratch runs). */
  home?: string;
  /** Per helper request. A helper that does not answer in time is skipped. */
  timeoutMs?: number;
}

interface DirMemory extends VzBoxMemory {
  phase: HelperState['phase'];
  hostname?: string;
}

/**
 * `exited` when no helper runs for `dir`; `unreadable` when one runs but gives no reading (busy,
 * its VM not started yet, or a helper older than the `memory` op).
 */
async function dirMemory(
  dir: string,
  timeoutMs: number,
): Promise<DirMemory | 'exited' | 'unreadable'> {
  try {
    const p = await probeHelper(dir, { timeoutMs });
    if (p.status === 'exited') return 'exited';
    if (p.status !== 'running') return 'unreadable';
    const m = await p.client.memory(timeoutMs);
    const usedMiB = countedMemoryMiB(m, p.state.bootedFrom);
    if (usedMiB === null) return 'unreadable';
    return {
      usedMiB,
      sizeMiB: m.configuredMiB,
      phase: p.state.phase,
      ...(p.state.hostname ? { hostname: p.state.hostname } : {}),
    };
  } catch {
    return 'unreadable';
  }
}

/** One box's memory, or null when it cannot be read now. Never throws. */
export async function vzBoxMemory(
  sandboxId: string,
  opts: ReadOptions = {},
): Promise<VzBoxMemory | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(sandboxId)) return null;
  const m = await dirMemory(vzBoxDir(sandboxId, opts.home), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return typeof m === 'string' ? null : { usedMiB: m.usedMiB, sizeMiB: m.sizeMiB };
}

export interface VzMemoryVm extends VzBoxMemory {
  /** The box's sandbox id, or the bake dir's name for a bake builder. */
  id: string;
  /** The guest's hostname (the box name) when the helper knows it. */
  name?: string;
  bake: boolean;
  paused: boolean;
}

export interface VzMemoryReport {
  vms: VzMemoryVm[];
  /** VMs whose helper runs but did not answer `memory` (busy, or a helper older than the op). */
  unreadable: string[];
  hostBytes: number;
  /** RAM the admission never hands to boxes. */
  reserveBytes: number;
}

/** Every running VM of this Mac, boxes and bake builders, as admission sees them. */
export async function vzMemoryReport(
  opts: ReadOptions & { reserveBytes: (hostBytes: number) => number; hostBytes?: number },
): Promise<VzMemoryReport> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const roots = [
    { root: vzBoxesDir(opts.home), bake: false },
    { root: vzBakesDir(opts.home), bake: true },
  ];
  const dirs = (
    await Promise.all(
      roots.map(async ({ root, bake }) =>
        (await readdir(root).catch(() => [] as string[])).map((id) => ({
          id,
          dir: join(root, id),
          bake,
        })),
      ),
    )
  ).flat();
  const vms: VzMemoryVm[] = [];
  const unreadable: string[] = [];
  await Promise.all(
    dirs.map(async ({ id, dir, bake }) => {
      const m = await dirMemory(dir, timeoutMs);
      if (m === 'exited') return;
      if (m === 'unreadable') {
        unreadable.push(id);
        return;
      }
      vms.push({
        id,
        ...(m.hostname ? { name: m.hostname } : {}),
        bake,
        paused: m.phase === 'paused',
        usedMiB: m.usedMiB,
        sizeMiB: m.sizeMiB,
      });
    }),
  );
  vms.sort((a, b) => a.id.localeCompare(b.id));
  unreadable.sort();
  const hostBytes = opts.hostBytes ?? totalmem();
  return { vms, unreadable, hostBytes, reserveBytes: opts.reserveBytes(hostBytes) };
}
