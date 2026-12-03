// The repos a hub create clones (docs/plans/multi-repo-plan.md §4.3), the pure
// half: a multi-repo project's list, a subset of it, or a one-off list. Every
// URL passes the same shape checks a project's list does (`normalizeRepos`),
// so a create can never clone what a project could not hold. These are shape
// checks only, as for `repoUrl`: nothing matches a URL's owner to the caller's
// organization yet (multi-repo plan §9).
import { repoMatchKey } from '@agentbox/relay';
import type { CreateJobRepo } from '@agentbox/relay/control-plane';
import {
  normalizeRepos,
  primaryRepo,
  type MultiRepoProjectRecord,
  type ProjectRepoInput,
} from './multi-repo-store';

/** One repo as the create body names it. */
export interface CreateRepoRequest {
  url: string;
  path?: string;
  base?: string;
  primary?: boolean;
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The job's repo list, primary flagged. With a record and no `repos`: the
 * record's list. With both: each entry must be one of the record's repos (by
 * `repoMatchKey`, so any spelling of the URL), takes the record's URL and folder
 * unless it names a folder, and the record's primary when it is kept and none
 * is named. With `repos` alone: that list, checked like a project's.
 */
export function resolveCreateRepos(args: {
  record?: Pick<MultiRepoProjectRecord, 'name' | 'repos'>;
  repos?: readonly CreateRepoRequest[];
}): Checked<CreateJobRepo[]> {
  const { record, repos } = args;
  let wanted: (ProjectRepoInput & { base?: string })[];
  if (record && !repos) {
    wanted = record.repos.map((r) => ({ url: r.url, path: r.path, primary: r.primary === true }));
  } else if (record && repos) {
    const byKey = new Map(record.repos.map((r) => [repoMatchKey(r.url) ?? r.url, r]));
    wanted = [];
    for (const r of repos) {
      const own = byKey.get(repoMatchKey(r.url) ?? r.url.trim());
      if (!own) return { ok: false, error: `${r.url} is not a repo of project ${record.name}` };
      wanted.push({
        url: own.url,
        path: r.path ?? own.path,
        primary: r.primary === true,
        ...(r.base ? { base: r.base } : {}),
      });
    }
    if (!wanted.some((r) => r.primary)) {
      const keep = primaryRepo(record);
      const i = keep ? wanted.findIndex((r) => r.url === keep.url) : -1;
      if (i >= 0) wanted[i] = { ...wanted[i]!, primary: true };
    }
  } else if (repos) {
    wanted = repos.map((r) => ({
      url: r.url,
      ...(r.path ? { path: r.path } : {}),
      primary: r.primary === true,
      ...(r.base ? { base: r.base } : {}),
    }));
  } else {
    return { ok: false, error: 'no repos to create from' };
  }
  const checked = normalizeRepos(wanted);
  if (!checked.ok) return checked;
  // normalizeRepos keeps the order, so the bases line up by index.
  return {
    ok: true,
    value: checked.value.map((r, i) => {
      const base = wanted[i]!.base;
      return {
        url: r.url,
        path: r.path,
        ...(base ? { base } : {}),
        ...(r.primary ? { primary: true as const } : {}),
      };
    }),
  };
}

/** The same repos at the same folders, in any order and any spelling of the URLs. */
export function sameRepoSet(
  a: readonly { url: string; path: string }[],
  b: readonly { url: string; path: string }[],
): boolean {
  const key = (list: readonly { url: string; path: string }[]) =>
    list
      .map((r) => `${repoMatchKey(r.url) ?? r.url}=${r.path}`)
      .sort()
      .join('\n');
  return key(a) === key(b);
}
