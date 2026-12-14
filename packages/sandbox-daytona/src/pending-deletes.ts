/**
 * Daytona images AgentBox tried to delete while a live sandbox still used them.
 *
 * Daytona refuses `images.delete` with a 409 while any sandbox boots from the
 * image. A base replaced by a re-bake stops being recorded in
 * `daytona-prepared.json`, so without this list nothing would ever retry it and
 * it would bill for storage indefinitely. Kept in
 * `~/.agentbox/daytona-pending-image-deletes.json`; retried at the next
 * `prepare` and after a Daytona box is destroyed.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

interface PendingDelete {
  /** The image id (or name) to delete. */
  ref: string;
  /** When the first delete was refused (ISO). */
  since: string;
}

export function pendingDeletesPath(): string {
  return resolve(homedir(), '.agentbox', 'daytona-pending-image-deletes.json');
}

function read(): PendingDelete[] {
  const path = pendingDeletesPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (p): p is PendingDelete =>
            typeof p === 'object' && p !== null && typeof (p as PendingDelete).ref === 'string',
        )
      : [];
  } catch {
    return [];
  }
}

function write(list: PendingDelete[]): void {
  const path = pendingDeletesPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Remember an image whose delete Daytona refused, to retry it later. */
export function queueImageDelete(ref: string): void {
  const list = read();
  if (list.some((p) => p.ref === ref)) return;
  list.push({ ref, since: new Date().toISOString() });
  write(list);
}

/** The images still waiting for a delete. */
export function pendingImageDeletes(): string[] {
  return read().map((p) => p.ref);
}

/**
 * Try every queued delete once. `remove` resolves when the image is gone (or
 * already was) and throws while Daytona still refuses it. Returns how many were
 * deleted and how many are still waiting.
 */
export async function retryPendingImageDeletes(
  remove: (ref: string) => Promise<void>,
): Promise<{ deleted: string[]; waiting: string[] }> {
  const list = read();
  if (list.length === 0) return { deleted: [], waiting: [] };
  const keep: PendingDelete[] = [];
  const deleted: string[] = [];
  for (const p of list) {
    try {
      await remove(p.ref);
      deleted.push(p.ref);
    } catch {
      keep.push(p);
    }
  }
  write(keep);
  return { deleted, waiting: keep.map((p) => p.ref) };
}
