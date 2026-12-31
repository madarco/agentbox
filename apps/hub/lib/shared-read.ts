interface Entry<T> {
  gen: number;
  stamp: string;
  /** When the result landed; null while it is being computed. */
  at: number | null;
  value: Promise<T>;
}

/**
 * One computation shared by every caller that asks for the same key while it
 * runs, and its result reused for `maxAgeMs` after that. `invalidate()` makes the
 * next caller compute again, and a computation that was running when it was
 * called is not reused: it may have read the state from before the change. A
 * different `stamp` does the same for one key.
 * A failed computation is never reused.
 */
export function createSharedRead<T>(maxAgeMs: number, now: () => number = Date.now) {
  const entries = new Map<string, Entry<T>>();
  let gen = 0;
  return {
    read(key: string, compute: () => Promise<T>, stamp = ''): Promise<T> {
      const hit = entries.get(key);
      const current = hit && hit.gen === gen && hit.stamp === stamp;
      if (current && (hit.at === null || now() - hit.at < maxAgeMs)) return hit.value;
      const entry: Entry<T> = { gen, stamp, at: null, value: compute() };
      entries.set(key, entry);
      entry.value.then(
        () => {
          // Fresh from now on, not from when it started: a slow computation
          // would otherwise be stale the moment it lands.
          entry.at = now();
        },
        () => {
          if (entries.get(key) === entry) entries.delete(key);
        },
      );
      return entry.value;
    },
    invalidate(): void {
      gen += 1;
    },
  };
}
