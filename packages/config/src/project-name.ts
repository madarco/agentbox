/**
 * The one place that decides what a project is called. Used by the hub (which
 * sends the result as `Project.name` and `Box.projectName`) and by the CLI as
 * the fallback for a hub that predates the field.
 *
 * Pure, and in this package rather than sandbox-core, because the Next bundle
 * (the Postgres source) cannot load sandbox-core's barrel.
 */
import { basename } from 'node:path';
import { ownerRepoFromOriginUrl, repoKey } from './repo-key.js';

/**
 * Prefix of the per-job clone a control box builds every box from
 * (`$TMPDIR/agentbox-hub-worker-<jobId>`), deleted the moment the create
 * returns. Exported so the producer (`hub-worker.ts`'s `tmpDir`) and every
 * consumer can't drift — a rename on one side silently resurrects the ghost
 * project cards this is used to filter out.
 */
export const HUB_WORKER_CLONE_PREFIX = 'agentbox-hub-worker-';

/**
 * Prefix of the per-job clone the Postgres control-plane worker (`agentbox
 * control-plane worker`, `$TMPDIR/agentbox-cp-worker-<jobId>`) builds from and
 * deletes the same way.
 */
export const CP_WORKER_CLONE_PREFIX = 'agentbox-cp-worker-';

/**
 * True for EITHER worker's throwaway per-job clone: a folder that is gone once
 * the create returns, so no machine can be asked for files from it later.
 */
export function isEphemeralWorkerClone(dir: string): boolean {
  const name = basename(dir);
  return name.startsWith(HUB_WORKER_CLONE_PREFIX) || name.startsWith(CP_WORKER_CLONE_PREFIX);
}

/**
 * True for a control box's throwaway per-job checkout.
 *
 * Deliberately a NAME test, not an existence test: during the minute a create is
 * running the directory is still there, and a PC-created box's `hostMainRepo`
 * legitimately doesn't exist on the control box while still being a real,
 * durable folder on the PC that we do want to group by.
 */
export function isHubWorkerClone(dir: string): boolean {
  return basename(dir).startsWith(HUB_WORKER_CLONE_PREFIX);
}

/**
 * `originUrl` without its userinfo, query and fragment. A label is shown to every
 * role, and any of the three can carry a token.
 */
export function originForLabel(originUrl: string): string {
  return originUrl
    .trim()
    .replace(/[?#].*$/s, '')
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, '$1')
    .replace(/^[^@/\s]+@(?=[^:/\s]+:)/, '');
}

/** `owner/repo` of an origin, whose userinfo may be all that makes it parse (scp form). */
function ownerRepoLabel(originUrl: string): string | undefined {
  const parsed = ownerRepoFromOriginUrl(originUrl.trim().replace(/[?#].*$/s, ''));
  return parsed ? `${parsed.owner}/${parsed.repo}` : undefined;
}

/** `owner/repo` from a clone URL, else the URL without anything secret. */
export function deriveRepoLabel(originUrl: string): string {
  return ownerRepoLabel(originUrl) ?? originForLabel(originUrl);
}

export interface ProjectNameSource {
  id: string;
  /** The project's folder on some machine. Leave out a path inside the box. */
  folder?: string | null;
  originUrl?: string | null;
  /** Shown when there is neither a real folder nor a readable origin. */
  fallback: string;
}

function segmentsOf(folder: string): string[] {
  return folder.split('/').filter((s) => s.length > 0);
}

/** Absolute, and not a worker's throwaway clone. */
function realFolder(folder: string | null | undefined): string | undefined {
  return folder && folder.startsWith('/') && !isEphemeralWorkerClone(folder) ? folder : undefined;
}

/** `owner/repo`, or the last path segment of a remote that has no owner. */
function repoLabel(originUrl: string): string | undefined {
  const label = ownerRepoLabel(originUrl);
  if (label) return label;
  return (
    originForLabel(originUrl)
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '')
      .split(/[/:]/)
      .filter((s) => s.length > 0)
      .pop() ?? undefined
  );
}

/** Every name a project may have, shortest first; later ones only break a tie. */
function candidates(src: Omit<ProjectNameSource, 'id'>): string[] {
  const folder = realFolder(src.folder);
  if (folder) {
    const segs = segmentsOf(folder);
    if (segs.length > 0) return segs.map((_, i) => segs.slice(segs.length - 1 - i).join('/'));
  }
  if (src.originUrl) {
    const label = repoLabel(src.originUrl);
    if (label) {
      const key = repoKey(src.originUrl.replace(/[?#].*$/s, ''));
      return key && !key.startsWith('local:') && key !== label ? [label, key] : [label];
    }
  }
  return [src.fallback];
}

/**
 * A project's name on its own: the folder's name, or the repo label
 * (`owner/repo`) for a worker's clone or a repo with no folder anywhere.
 */
export function projectBaseName(src: Omit<ProjectNameSource, 'id'>): string {
  return candidates(src)[0]!;
}

/**
 * The name of every listed project, by id. Two that would share one get their
 * parent folder added (`app/src`, `lib/src`), or the host for two repos, as
 * often as needed. The first source of an id that names a folder wins.
 */
export function projectNames(sources: readonly ProjectNameSource[]): Map<string, string> {
  const byId = new Map<string, ProjectNameSource>();
  for (const s of sources) {
    const known = byId.get(s.id);
    if (!known || (!realFolder(known.folder) && realFolder(s.folder))) byId.set(s.id, s);
  }
  const rows = [...byId.values()].map((s) => ({ id: s.id, names: candidates(s), at: 0 }));
  for (;;) {
    const taken = new Map<string, typeof rows>();
    for (const r of rows) {
      const name = r.names[r.at]!;
      taken.set(name, [...(taken.get(name) ?? []), r]);
    }
    // Every row of a clash moves together, so neither keeps the bare name.
    const longer = [...taken.values()]
      // Same folder or repo under two ids: no longer name tells them apart.
      .filter((clash) => new Set(clash.map((r) => r.names.at(-1))).size > 1)
      .flat()
      .filter((r) => r.at < r.names.length - 1);
    if (longer.length === 0) break;
    for (const r of longer) r.at++;
  }
  return new Map(rows.map((r) => [r.id, r.names[r.at]!]));
}
