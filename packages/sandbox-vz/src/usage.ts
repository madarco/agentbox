/**
 * What vz keeps on this Mac's disk, for `agentbox doctor`: bases, boxes (and their save files),
 * checkpoints, downloaded images and interrupted bakes. Sizes are allocated bytes. An APFS clone
 * reports the blocks it shares with its base as its own, so the per-kind totals overstate what
 * the boxes and checkpoints add; the volume's free space is the honest number.
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readExitRecord } from './helper-client.js';
import {
  helperPaths,
  LIFECYCLE_LOG,
  vzBakesDir,
  vzBoxesDir,
  vzCheckpointsDir,
  vzHome,
  vzImagesDir,
} from './paths.js';

export interface VzUsageEntry {
  count: number;
  bytes: number;
}

export interface VzDiskUsage {
  bases: VzUsageEntry;
  boxes: VzUsageEntry;
  /** Save files of stopped boxes (included in `boxes`). */
  saves: VzUsageEntry;
  checkpoints: VzUsageEntry;
  images: VzUsageEntry;
  bakes: VzUsageEntry;
  /** Checkpoint dirs no manifest names (see `orphanCheckpoints`). */
  checkpointNames: string[];
}

/** Allocated bytes under `path` (st_blocks, so a sparse disk counts what it holds). */
export async function allocatedBytes(path: string): Promise<number> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.blocks * 512;
  let total = 0;
  const names = await readdir(path).catch(() => [] as string[]);
  for (const n of names) total += await allocatedBytes(join(path, n));
  return total;
}

async function entriesOf(dir: string, depth = 1): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  if (depth <= 1) return names.map((n) => join(dir, n));
  const out: string[] = [];
  for (const n of names) out.push(...(await entriesOf(join(dir, n), depth - 1)));
  return out;
}

async function sum(paths: string[]): Promise<VzUsageEntry> {
  let bytes = 0;
  for (const p of paths) bytes += await allocatedBytes(p);
  return { count: paths.length, bytes };
}

export async function vzDiskUsage(home?: string): Promise<VzDiskUsage> {
  const boxDirs = await entriesOf(vzBoxesDir(home));
  const ckptDirs = (await entriesOf(vzCheckpointsDir(home))).filter((p) => !p.includes('.tmp-'));
  return {
    bases: await sum(await entriesOf(join(vzHome(home), 'bases'), 2)),
    boxes: await sum(boxDirs),
    saves: await sum(
      (
        await Promise.all(
          boxDirs.map(async (d) =>
            (await allocatedBytes(helperPaths(d).save)) > 0 ? helperPaths(d).save : null,
          ),
        )
      ).filter((p): p is string => p !== null),
    ),
    checkpoints: await sum(ckptDirs),
    images: await sum(await entriesOf(vzImagesDir(home))),
    bakes: await sum(await entriesOf(vzBakesDir(home))),
    checkpointNames: ckptDirs.map((p) => p.slice(p.lastIndexOf('/') + 1)),
  };
}

/** Checkpoint dirs that no cloud-checkpoint manifest names: left behind, safe to delete. */
export function orphanCheckpoints(onDisk: string[], referenced: ReadonlySet<string>): string[] {
  return onDisk.filter((n) => !referenced.has(n));
}

export interface VzColdBoot {
  sandboxId: string;
  /** The lifecycle.log line. */
  line: string;
}

/**
 * Boxes whose most recent start came back cold after a refused restore (their lifecycle.log
 * says so, and no later restore or save superseded it).
 */
export async function vzColdBoots(home?: string): Promise<VzColdBoot[]> {
  const out: VzColdBoot[] = [];
  for (const dir of await entriesOf(vzBoxesDir(home))) {
    const text = await readFile(join(dir, LIFECYCLE_LOG), 'utf8').catch(() => '');
    const lines = text.trimEnd().split('\n');
    const sandboxId = dir.slice(dir.lastIndexOf('/') + 1);
    // The last start decides: a restore, a plain cold boot, or a cold boot right after the
    // COLD note (bootAndConnect writes the two back to back).
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i] ?? '';
      if (/ restored from the save file/.test(line)) break;
      if (/ came back COLD/.test(line)) {
        out.push({ sandboxId, line });
        break;
      }
      if (/ cold boot to ssh/.test(line)) {
        const prev = lines[i - 1] ?? '';
        if (/ came back COLD/.test(prev)) out.push({ sandboxId, line: prev });
        break;
      }
    }
  }
  return out;
}

/** The helper's last exit, when it failed: a box that will not start says why here. */
export async function vzFailedExits(
  home?: string,
): Promise<{ sandboxId: string; error: string }[]> {
  const out: { sandboxId: string; error: string }[] = [];
  for (const dir of await entriesOf(vzBoxesDir(home))) {
    const rec = await readExitRecord(dir);
    if (rec?.reason === 'error' && rec.error) {
      out.push({
        sandboxId: dir.slice(dir.lastIndexOf('/') + 1),
        error: `${rec.error.code}: ${rec.error.message}`,
      });
    }
  }
  return out;
}

/** Leases in macOS's NAT DHCP server, shared by every VZ app on this Mac (about 250 fit). */
export async function natLeaseCount(path = '/var/db/dhcpd_leases'): Promise<number | null> {
  try {
    const text = await readFile(path, 'utf8');
    return (text.match(/^\{/gm) ?? []).length;
  } catch {
    return null;
  }
}
