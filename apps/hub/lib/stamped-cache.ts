// Reuse of facts the hub reads from disk on every state read, while the files
// they come from are unchanged.
import { stat } from 'node:fs/promises';

/** A file's change stamp: inode, size and mtime, or `-` when it does not exist. */
export async function fileStamp(file: string): Promise<string> {
  try {
    const s = await stat(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return '-';
  }
}

/**
 * A cache whose entry is reused only while the caller's stamp is the one it was
 * computed under, and for at most `maxAgeMs` (a fact may depend on a file the
 * stamp does not cover). The value is kept as a promise, so concurrent readers
 * of a missing entry share one computation; `keep` drops a value that only
 * reports a failure.
 */
export function createStampedCache<T>(maxAgeMs: number, keep: (value: T) => boolean = () => true) {
  const entries = new Map<string, { stamp: string; at: number; value: Promise<T> }>();
  return (key: string, stamp: string, compute: () => Promise<T>): Promise<T> => {
    const hit = entries.get(key);
    const now = Date.now();
    if (hit && hit.stamp === stamp && now - hit.at < maxAgeMs) return hit.value;
    const value = compute();
    entries.set(key, { stamp, at: now, value });
    // A failed computation, or one `keep` declines, is not reused.
    const forget = () => {
      if (entries.get(key)?.value === value) entries.delete(key);
    };
    value.then((v) => {
      if (!keep(v)) forget();
    }, forget);
    return value;
  };
}
