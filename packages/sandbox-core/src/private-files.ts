import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Make `dir` (and any missing parents) and leave `dir` itself readable by its
 * owner only, also when it already existed with a looser mode. For
 * `~/.agentbox`: it holds the hub's log, tokens and logins, and a home that is
 * 0755 under umask 022 would otherwise let any local user list and read it.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Not ours to change (a shared mount): the file modes below still hold.
  }
}

/**
 * Open `path` for appending, created 0600 and tightened to 0600 when it already
 * existed. Returns the fd; the caller hands it to a child or closes it.
 */
export function openPrivateAppend(path: string): number {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
  } catch {
    // A filesystem without modes: nothing more to do.
  }
  return fd;
}

/** Create `path` 0600 (or tighten it) without writing to it, for a log another process opens. */
export function ensurePrivateFile(path: string): void {
  closeSync(openPrivateAppend(path));
}
