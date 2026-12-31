// The project list (the on-disk registry and the roots of live boxes), and the
// folder a project id names.
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  GLOBAL_CONFIG_FILE,
  hashProjectPath,
  listProjectsConfigured,
  loadEffectiveConfig,
  projectConfigFile,
  registerProject,
  resolveDefaultCheckpoint,
  tryGetMachineId,
} from '@agentbox/config';
import { listBoxes, type ListedBox } from '@agentbox/sandbox-docker';
import { localFolderOf } from '../../(boxes)/lib/box-view';
import type { Project } from '../../../lib/boxes/types';
import { hostRepoFacts } from '../../../lib/host-git';
import { createStampedCache, fileStamp } from '../../../lib/stamped-cache';
import { isLabProjectDir } from '../../../lib/bench-lab-project';
import type { TenantFilter } from '@agentbox/core';
import { createMultiRepoStore, isMultiRepoProjectId } from './multi-repo-store';
import { isHubWorkerClone } from './project-key';

/**
 * Whether a new box in this project would want the setup wizard: the host repo
 * has no `agentbox.yaml` AND no default snapshot (per-provider or global). A
 * snapshot carries the yaml, so a project with one doesn't need setup even
 * without a host file. Best-effort — any error means "don't offer setup". One
 * `loadEffectiveConfig` per project (few of them), so cheap enough for getData().
 */
async function computeNeedsSetup(root: string, provider: string): Promise<boolean> {
  try {
    const cfg = await loadEffectiveConfig(root);
    if (cfg.hasAgentboxYaml) return false;
    return resolveDefaultCheckpoint(cfg.effective, provider).length === 0;
  } catch {
    return false;
  }
}

/** At most this old: `findProjectRoot` may also read an `agentbox.yaml` above the folder. */
const NEEDS_SETUP_MAX_AGE_MS = 60_000;
const needsSetupCache = createStampedCache<boolean>(NEEDS_SETUP_MAX_AGE_MS);

/**
 * `computeNeedsSetup`, reused while the three config files it reads are
 * unchanged: it runs for every registered project on every state read.
 */
async function needsSetupOf(root: string, provider: string): Promise<boolean> {
  const stamp = (
    await Promise.all(
      [path.join(root, 'agentbox.yaml'), GLOBAL_CONFIG_FILE, projectConfigFile(root)].map(
        fileStamp,
      ),
    )
  ).join('|');
  return needsSetupCache(`${root}\0${provider}`, stamp, () => computeNeedsSetup(root, provider));
}

/**
 * The project list unions the on-disk registry (`~/.agentbox/projects`, which
 * includes folders that have *zero* boxes) with the roots of live boxes. It also
 * self-heals: any box root not yet registered is registered here, so projects
 * created before the registry existed (or via a create path that skips
 * registration) still appear and become resolvable by `create`.
 *
 * `folders` maps each project's id to its folder, for naming (`projectNames`);
 * until then a project's `name` is only its folder's basename.
 */
export async function listProjects(
  boxes: ListedBox[],
): Promise<{ projects: Project[]; folders: Map<string, string> }> {
  // Per-root metadata from live boxes: provider + earliest createdAt.
  const boxByRoot = new Map<string, { root: string; provider: string; createdAt: number }>();
  // Newest box per root, for the create-picker defaults of a project registered
  // before the registry started recording them.
  const newestByRoot = new Map<
    string,
    { provider: string; agent: string | undefined; createdAt: number }
  >();
  for (const b of boxes) {
    const root = localFolderOf(b);
    // A box whose recorded root is gone has no project FOLDER — a control box
    // builds every box from a per-job clone it deletes on the way out. Adopting
    // that path would mint a project card named after the clone dir, pointing at
    // nothing: no origin, no agentbox.yaml, no seed, and a create that resolves
    // to a dead path. Such boxes group by repo identity instead (see getData).
    // A per-job worker clone is never a project folder, even during the minute
    // it still exists mid-create — see `isHubWorkerClone`.
    if (!root || isLabProjectDir(root) || !existsSync(root)) continue;
    const createdAt = Date.parse(b.createdAt) || Date.now();
    const existing = boxByRoot.get(root);
    if (!existing) boxByRoot.set(root, { root, provider: b.provider ?? 'docker', createdAt });
    else if (createdAt < existing.createdAt) existing.createdAt = createdAt;
    // Tracked separately from `boxByRoot` (which keeps the FIRST-seen provider
    // and the EARLIEST createdAt — the project's age): the create-picker default
    // wants the most recent box, not the oldest.
    const newest = newestByRoot.get(root);
    if (!newest || createdAt > newest.createdAt) {
      newestByRoot.set(root, { provider: b.provider ?? 'docker', agent: b.lastAgent, createdAt });
    }
  }
  // Self-heal: register any box root missing from the registry (best-effort).
  await Promise.all([...boxByRoot.keys()].map((r) => registerProject(r).catch(() => {})));

  const byId = new Map<string, Project>();
  // The host path per project id, so we can read each repo's current branch below.
  const pathById = new Map<string, string>();
  // What the registry already has recorded, so the origin is only rewritten when
  // it actually changed.
  const recordedOrigin = new Map<string, string>();
  // Registry entries (incl. zero-box projects). A registered path that has since
  // vanished is skipped for the same reason — including the ghosts an older build
  // wrote before the check above existed.
  for (const e of (await listProjectsConfigured()).filter(
    (e) =>
      !isHubWorkerClone(e.originalPath) &&
      !isLabProjectDir(e.originalPath) &&
      existsSync(e.originalPath),
  )) {
    const box = boxByRoot.get(e.originalPath);
    // The create defaults come from the registry (they outlive every box). A
    // project registered before this existed has none, so fall back to the
    // NEWEST box on that root — `provider` below stays the first-seen one, which
    // is what `computeNeedsSetup` reads.
    const newest = newestByRoot.get(e.originalPath);
    const lastProvider = e.lastProvider ?? newest?.provider;
    const lastAgent = e.lastAgent ?? newest?.agent;
    const lastUsedAt = e.lastUsedAt
      ? Date.parse(e.lastUsedAt) || null
      : (newest?.createdAt ?? null);
    byId.set(e.hash, {
      id: e.hash,
      name: path.basename(e.originalPath),
      repo: path.basename(e.originalPath),
      defaultBranch: 'main',
      provider: box?.provider ?? 'docker',
      createdAt:
        box?.createdAt ?? (e.createdAt ? Date.parse(e.createdAt) || Date.now() : Date.now()),
      ...(lastProvider ? { lastProvider } : {}),
      ...(lastAgent ? { lastAgent } : {}),
      ...(lastUsedAt ? { lastUsedAt } : {}),
    });
    pathById.set(e.hash, e.originalPath);
    if (e.originUrl) recordedOrigin.set(e.hash, e.originUrl);
  }
  // Belt-and-suspenders: any box root that failed to register still shows up.
  for (const p of boxByRoot.values()) {
    const id = hashProjectPath(p.root);
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: path.basename(p.root),
        repo: path.basename(p.root),
        defaultBranch: 'main',
        provider: p.provider,
        createdAt: p.createdAt,
      });
      pathById.set(id, p.root);
    }
  }
  // Read each host repo's current branch (the base a new box forks from). Runs on every
  // state read, so keep it a single cheap `rev-parse` per project, in parallel.
  await Promise.all(
    [...byId.entries()].map(async ([id, proj]) => {
      const repo = pathById.get(id);
      if (!repo) return;
      const [{ branch, origin }, needsSetup] = await Promise.all([
        hostRepoFacts(repo),
        needsSetupOf(repo, proj.provider),
      ]);
      proj.currentBranch = branch;
      proj.needsSetup = needsSetup;
      if (origin) proj.originUrl = origin;
      // Persist the origin the first time we can read it. It is the only thing
      // that still identifies the project once its folder goes away, and a hub
      // create needs it to clone. Written only on change — this runs per poll.
      if (origin && origin !== recordedOrigin.get(id)) {
        await registerProject(repo, { originUrl: origin }).catch(() => {});
      }
    }),
  );
  const projects = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
  return { projects, folders: pathById };
}

/**
 * Resolve a client-supplied projectId to its absolute host path. Mirrors what
 * `listProjects` shows: the on-disk registry first, then live box roots (a
 * project can surface from a box root even if its registry registration failed).
 * Registering the healed root keeps it resolvable next time. Returns null only
 * when no project the UI could display matches — so `create` never rejects a
 * project the user can actually see on the dashboard.
 */
export async function resolveProjectPath(
  projectId: string,
  tenant: TenantFilter,
): Promise<string | null> {
  // A multi-repo project is its container folder on THIS machine, when it has
  // one, and only for the caller's organization: `tenant` is required so every
  // caller says whose (the hub's own machinery passes ALL_ORGANIZATIONS).
  // A record with no folder here has none: `create` sends it to the worker,
  // which clones its repos.
  if (isMultiRepoProjectId(projectId)) {
    const me = tryGetMachineId();
    const rec = await createMultiRepoStore().get(projectId, tenant);
    return (me && rec?.hosts[me]?.folder) || null;
  }
  const entry = (await listProjectsConfigured()).find((e) => e.hash === projectId);
  if (entry) return entry.originalPath;
  for (const b of await listBoxes()) {
    const root = b.projectRoot ?? localFolderOf(b);
    if (!root || hashProjectPath(root) !== projectId) continue;
    // Only heal a root that is actually there: registering a deleted per-job
    // clone is what minted the ghost project cards in the first place.
    if (isHubWorkerClone(root) || !existsSync(root)) return root;
    await registerProject(root).catch(() => {});
    return root;
  }
  return null;
}
