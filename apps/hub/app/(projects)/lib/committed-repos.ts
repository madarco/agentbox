// The extras a repo's committed agentbox.yaml adds to a box a hub worker
// builds (docs/plans/multi-repo-plan.md §4.1). The file came with the repo,
// from whoever wrote it, so its URLs are held to the rules the PC applies to
// a committed `repos:` (#608, `isNetworkRepoUrl`) plus a project's URL checks.
// Node-only: read by the hub worker after it cloned the primary.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isNetworkRepoUrl, loadReposSpec, type RepoDecl } from '@agentbox/ctl';
import { parseGitRemote, repoMatchKey } from '@agentbox/relay';
import type { CreateJobRepo } from '@agentbox/relay/control-plane';
import { checkRepoUrl } from './multi-repo-store';

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The repo a URL actually clones, as `host/path` (lowercased, no `.git`):
 * read with the parser the clone URL is built from, so an `@` in the path
 * (`https://evil.example/x@github.com/o/r`) keys on the host git dials, not on
 * what `repoMatchKey` reads after the last `@`.
 */
export function cloneRepoKey(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const { host, path } = parseGitRemote(url);
    let p = path;
    while (p.endsWith('/')) p = p.slice(0, -1);
    if (p.toLowerCase().endsWith('.git')) p = p.slice(0, -'.git'.length);
    return p ? `${host}/${p}`.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An `@` after the host: a userinfo-looking path that `repoMatchKey` misreads.
 * Such a URL is never a known repo, so it always reaches the approval, which
 * shows it whole.
 */
function hasAtAfterHost(url: string): boolean {
  try {
    return parseGitRemote(url).path.includes('@');
  } catch {
    return true;
  }
}

/**
 * A committed list as clone entries. Refused: a non-network URL, the primary
 * itself, a `primary:` entry (the root is the primary), a folder the clone
 * already has.
 */
export function checkCommittedRepos(
  decls: readonly RepoDecl[],
  primaryUrl: string,
  exists: (path: string) => boolean,
): Checked<CreateJobRepo[]> {
  const where = (url: string) => `${primaryUrl}'s agentbox.yaml: ${url}`;
  const primaryKey = cloneRepoKey(primaryUrl) ?? repoMatchKey(primaryUrl);
  const keys = new Set<string>();
  const out: CreateJobRepo[] = [];
  for (const d of decls) {
    if (d.primary) {
      return { ok: false, error: `${where(d.url)} is marked primary; the repo itself is` };
    }
    if (!isNetworkRepoUrl(d.url)) {
      return {
        ok: false,
        error: `${where(d.url)} is not a network URL; a committed repos: may only name https, ssh or user@host:path URLs`,
      };
    }
    const url = checkRepoUrl(d.url);
    if (!url.ok) return { ok: false, error: `${primaryUrl}'s agentbox.yaml: ${url.error}` };
    const key = cloneRepoKey(url.value) ?? url.value;
    if (key === primaryKey) return { ok: false, error: `${where(d.url)} is the repo itself` };
    if (keys.has(key)) return { ok: false, error: `${where(d.url)} is listed twice` };
    keys.add(key);
    if (exists(d.path)) {
      return {
        ok: false,
        error: `${where(d.url)}: ${d.path} is already a path of the repo; pick another path`,
      };
    }
    out.push({ url: url.value, path: d.path, ...(d.base ? { base: d.base } : {}) });
  }
  return { ok: true, value: out };
}

/** The cloned primary's committed extras, checked; undefined when it lists none. */
export async function readCommittedRepos(
  dir: string,
  primaryUrl: string,
  onWarn: (message: string) => void,
): Promise<CreateJobRepo[] | undefined> {
  const decls = await loadReposSpec(dir, onWarn);
  if (!decls || decls.length === 0) return undefined;
  const checked = checkCommittedRepos(decls, primaryUrl, (p) => existsSync(join(dir, p)));
  if (!checked.ok) throw new Error(checked.error);
  return checked.value;
}

/**
 * `url` is already a repo the organization works on: one of its multi-repo
 * projects lists it, or one of its boxes is a clone of it (a control box's
 * repo projects are the repos of its boxes).
 */
export async function isKnownRepo(
  url: string,
  sources: {
    projects: () => Promise<readonly { repos: readonly { url: string }[] }[]>;
    boxes: () => Promise<
      readonly { originUrl?: string; worktrees?: readonly { originUrl?: string }[] }[]
    >;
  },
): Promise<boolean> {
  if (hasAtAfterHost(url)) return false;
  const key = cloneRepoKey(url);
  if (!key) return false;
  const same = (u: string | undefined) => cloneRepoKey(u) === key;
  if ((await sources.projects()).some((p) => p.repos.some((r) => same(r.url)))) return true;
  return (await sources.boxes()).some(
    (b) => same(b.originUrl) || (b.worktrees ?? []).some((w) => same(w.originUrl)),
  );
}
