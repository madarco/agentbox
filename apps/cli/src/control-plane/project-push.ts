// `agentbox hub project push`: upload a project's seed to a hub's custody and,
// on a control box, register the repo as a project there, so `GET /projects`
// (the web UI, the tray) lists it and can create a box from it before its
// first box exists.
import { basename } from 'node:path';
import { stripRepoUrlCredentials } from '@agentbox/config';
import {
  DEFAULT_ENV_PATTERNS,
  expandRemoteUrlAtEdge,
  projectSlugAtEdge,
} from '@agentbox/sandbox-core';
import { pushProjectSeedToCustody, readGitOriginUrl } from '@agentbox/sandbox-cloud';
import { CustodyClient } from './custody-client.js';
import { HubApiClient, HubApiError } from './hub-api-client.js';

/**
 * Slug a project into a custody `projects/<slug>` key: the repo-key slug
 * (`github.com__owner__repo`), else the dir name.
 *
 * Delegates to the shared `projectSlugAtEdge` — every producer and
 * consumer of the `projects/<slug>` scope MUST derive the same key from the same
 * origin, and a second local implementation is exactly how they drift apart. (It
 * did: this used to take the *first* two path segments unsanitized, while the
 * create path and the hub worker take the last two and sanitize — so for a
 * nested remote like `gitlab.com/group/subgroup/repo` a push landed under
 * `group__subgroup` while the worker looked in `subgroup__repo`.)
 */
export async function projectSlug(
  explicit: string | undefined,
  projectRoot: string,
): Promise<string> {
  if (explicit) return explicit.replace(/[^A-Za-z0-9._-]/g, '-');
  const origin = await readGitOriginUrl(projectRoot).catch(() => undefined);
  const slug = await projectSlugAtEdge(origin);
  if (slug) return slug;
  return basename(projectRoot).replace(/[^A-Za-z0-9._-]/g, '-') || 'project';
}

export interface ProjectPushLog {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
  success(line: string): void;
}

export interface ProjectPushOptions {
  target: {
    url: string;
    apiKey?: string;
    adminToken?: string;
    /** A control box (or a `hub expose`d hub): the repo is registered as a project there. */
    remote: boolean;
  };
  /** The project root (`findProjectRoot`). */
  root: string;
  /** `--project`: the custody slug. */
  project?: string;
  force?: boolean;
  /** `relay.custodyMaxBlobBytes`. */
  maxBodyBytes?: number;
  log: ProjectPushLog;
  /** Seams for tests. */
  fetchImpl?: typeof fetch;
  probe?: () => Promise<boolean>;
}

export interface ProjectPushResult {
  ok: boolean;
  slug?: string;
  /** The project the control box lists, when it registered one. */
  project?: { id: string; name: string; originUrl: string; created: boolean };
}

export async function runProjectPush(opts: ProjectPushOptions): Promise<ProjectPushResult> {
  const { log, target, root } = opts;
  const origin = await readGitOriginUrl(root).catch(() => undefined);
  // A control box registers the repo and clones it: a folder with no origin
  // has nothing to register. This machine's own hub lists the folder itself.
  if (!origin && target.remote) {
    log.error(
      `${root} has no git \`origin\` remote. A control box builds a project's boxes by cloning its origin, ` +
        'so add one (`git remote add origin <url>`) and push the branch first.',
    );
    return { ok: false };
  }
  const slug = await projectSlug(opts.project, root);
  const client = new CustodyClient({
    url: target.url,
    ...(target.apiKey ? { apiKey: target.apiKey } : {}),
    ...(target.adminToken ? { adminToken: target.adminToken } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  const res = await pushProjectSeedToCustody({
    // Client surface: the seed rides the hub's /api/v1 custody (writes need
    // only the API key). The create path uses the /admin sink instead.
    sink: {
      list: (prefix) => client.list(prefix),
      put: async (path, data) => {
        await client.put(path, data);
      },
    },
    probeUrl: target.url,
    ...(opts.probe ? { probe: opts.probe } : {}),
    slug,
    projectRoot: root,
    // The default env set (same one `--with-env` uses). Unlike a create —
    // which mirrors that box's own wizard picks and must not widen them —
    // this command has no box and no picks: the user is explicitly asking to
    // register the project's seed, so the default set is the intent. What
    // actually gets captured is reported below.
    envPatterns: DEFAULT_ENV_PATTERNS,
    // Honour the configured cap, so raising it actually admits a bigger seed.
    maxBodyBytes: opts.maxBodyBytes,
    force: opts.force,
    log: (line) => log.info(line),
  });
  if (res.unreachable) {
    log.error(
      `Control box unreachable at ${target.url} — nothing was pushed. The project is NOT registered; re-run when it is up.`,
    );
    return { ok: false, slug };
  }
  const head = res.manifest.repoHeadSha?.slice(0, 8) ?? 'unknown';
  log.success(
    `Pushed ${String(res.uploaded)} item(s), skipped ${String(res.skipped)} unchanged → projects/${slug}/seed (at ${head}).`,
  );
  // Name the env files that went up. This command captures the default env
  // set rather than a per-box selection, so the user should never have to
  // guess which secrets now live on the control box.
  if (res.envFiles.length > 0) {
    log.info(`env/secret files captured: ${res.envFiles.join(', ')}`);
  }
  if (res.skippedTarBytes !== undefined) {
    log.warn(
      `The untracked-files tar (${String(Math.round(res.skippedTarBytes / 1024 / 1024))}MB) exceeded this machine's custody body cap and was NOT pushed — ` +
        'hub-created boxes will miss those files. To include it, raise `relay.custodyMaxBlobBytes` here AND ' +
        'AGENTBOX_CUSTODY_MAX_BLOB_BYTES on the control box (it enforces its own cap).',
    );
  }
  if (res.dropped.length > 0) {
    log.warn(
      `The control box refused ${res.dropped.join(', ')} — hub-created boxes will miss those files. ` +
        'If it is a size limit, raise AGENTBOX_CUSTODY_MAX_BLOB_BYTES on the control box.',
    );
  }
  // A hub on this machine already lists the folder itself.
  if (!target.remote || !origin) return { ok: true, slug };
  if (!target.apiKey) {
    log.warn(
      'The seed is on the control box, but this computer has no hub API key to register the project with ' +
        '(`agentbox hub login`); it will be listed once its first box is created.',
    );
    return { ok: true, slug };
  }
  // The hub cannot read this machine's ~/.ssh/config: send the alias expanded.
  const repoUrl = await expandRemoteUrlAtEdge(stripRepoUrlCredentials(origin));
  const api = new HubApiClient({
    url: target.url,
    apiKey: target.apiKey,
    session: null,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });
  try {
    const { project, created } = await api.registerRepoProject({
      repoUrl,
      ...(opts.project ? { slug } : {}),
    });
    log.success(
      `${created ? 'Registered' : 'Already registered'} project ${project.name} on the control box (id ${project.id}).`,
    );
    return { ok: true, slug, project: { ...project, created } };
  } catch (err) {
    // An older hub has no such route: `/projects/repo` falls on `/projects/{id}`,
    // which has no POST (405), or on nothing (404).
    if (err instanceof HubApiError && (err.status === 404 || err.status === 405)) {
      log.warn(
        'This control box predates registering a project by its repo: the seed is stored, and the project ' +
          'will be listed once its first box is created. Upgrade the control box (`agentbox hub update`) to list it now.',
      );
      return { ok: true, slug };
    }
    throw err;
  }
}
