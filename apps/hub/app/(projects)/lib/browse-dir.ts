// The folder picker's directory listing.
import { readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrowseDirResult, DirEntry } from '../../../lib/boxes/backend-types';

// A folder "looks like a project" if it already carries a git repo or an
// agentbox.yaml — the same signals `findProjectRoot` walks up to.
async function looksLikeProject(dir: string): Promise<boolean> {
  const [git, yaml] = await Promise.all([
    stat(path.join(dir, '.git'))
      .then(() => true)
      .catch(() => false),
    stat(path.join(dir, 'agentbox.yaml'))
      .then(() => true)
      .catch(() => false),
  ]);
  return git || yaml;
}

/** What a caller may list. */
export interface BrowseScope {
  /** Folders outside the hub user's home too. Dot folders are never listed. */
  outsideHome: boolean;
  /** The hub user's home; a test passes its own. */
  home?: string;
}

const OUTSIDE_HOME = "only the owner may list folders outside the hub user's home directory";
const HIDDEN = 'hidden folders are not listed';

const isInside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** Why `p` may not be listed; null when it may. The home's own path may hold a dot folder. */
function refusal(p: string, homes: readonly string[], outsideHome: boolean): string | null {
  const home = homes.find((h) => isInside(h, p));
  if (!home && !outsideHome) return OUTSIDE_HOME;
  const segments = (home ? path.relative(home, p) : p).split(path.sep);
  return segments.some((x) => x.startsWith('.')) ? HIDDEN : null;
}

/**
 * The real path of `p`, or of its nearest existing parent: a path that does not
 * exist is judged by where it would be, so a refusal says nothing about what is there.
 */
async function nearestReal(p: string): Promise<string> {
  for (let cur = p; ; cur = path.dirname(cur)) {
    const real = await realpath(cur).catch(() => null);
    if (real) return real;
    if (cur === path.dirname(cur)) return cur;
  }
}

// List the immediate subdirectories of `dir` (defaulting to the user's home) for
// the folder picker. Hidden dirs (dotfiles) are skipped to keep the list to real
// project candidates; symlinks are followed only when they resolve to a directory
// the caller may list. Both the path asked for and the one it resolves to must be
// allowed, so neither `..` nor a symlink leads out of the home or into a dot folder.
export async function browseDirHost(
  dir: string | undefined,
  scope: BrowseScope,
): Promise<BrowseDirResult> {
  try {
    const home = path.resolve(scope.home ?? os.homedir());
    const homeReal = await realpath(home).catch(() => home);
    const asked = dir?.trim() || home;
    if (!path.isAbsolute(asked)) return { ok: false, error: 'an absolute path is required' };
    const target = path.resolve(asked);

    const problem = async (p: string): Promise<string | null> =>
      refusal(p, [home, homeReal], scope.outsideHome) ??
      refusal(await nearestReal(p), [homeReal], scope.outsideHome);

    const denied = await problem(target);
    if (denied) return { ok: false, error: denied, forbidden: true };
    const real = await realpath(target).catch(() => null);
    const st = real ? await stat(real).catch(() => null) : null;
    if (!real || !st?.isDirectory()) return { ok: false, error: `not a directory: ${target}` };

    const entries: DirEntry[] = [];
    for (const d of await readdir(real, { withFileTypes: true })) {
      if (d.name.startsWith('.')) continue;
      if (!d.isDirectory() && !d.isSymbolicLink()) continue;
      const full = path.join(target, d.name);
      if (d.isSymbolicLink()) {
        if (await problem(full)) continue;
        const ls = await stat(full).catch(() => null);
        if (!ls || !ls.isDirectory()) continue;
      }
      entries.push({ name: d.name, path: full, isProject: await looksLikeProject(full) });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const up = path.dirname(target);
    const parent = up === target || (await problem(up)) ? null : up;
    return { ok: true, path: target, parent, entries };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
