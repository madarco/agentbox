// Which project a box belongs to when multi-repo projects exist — the pure half,
// so the rule is testable without a hub (docs/plans/multi-repo-plan.md §3.5).
//
// A box joins a multi-repo project through its FOLDER: the machine it was seeded
// from and the container folder there, matched against the record's `hosts`
// map. Never through a repo: one repo may belong to several projects ("api"
// alone, and "shop" = api + web), so a repo names no single project.
//
// A box a hub built for the project carries the record id already (its create
// job stamped it on the registration); its card is the record's.
//
// A box that matches keeps everything but its `projectId`/`projectName`. The
// card it used to sit under (its folder hash, or the card minted for its
// registration) goes away once no box is left on it, unless it is a folder this
// hub has registered as a project of its own.
import type { Box, Project } from '../../../lib/boxes/types';
import { primaryRepo, type MultiRepoProjectRecord } from './multi-repo-store';

/** Where a box's workspace came from: the machine and the folder on it. */
export interface BoxFolderKey {
  machineId: string;
  folder: string;
}

const hostKey = (machineId: string, folder: string) => `${machineId}\u0000${folder}`;

/** `repo` label of a URL: its last path segment, without `.git`. */
function repoLabel(url: string): string {
  return (url.replace(/\/+$/, '').split(/[/:]/).pop() ?? url).replace(/\.git$/i, '');
}

export interface MultiRepoJoinInput {
  projects: Project[];
  boxes: Box[];
  records: readonly MultiRepoProjectRecord[];
  /** Each box's `(machine, folder)`, when it has one. */
  boxKeys: ReadonlyMap<string, BoxFolderKey>;
  /** This hub's machine id: a folder project here is keyed `hashProjectPath(folder)`. */
  thisMachineId: string | undefined;
  /** This hub's folder projects: id to folder. */
  localFolders: ReadonlyMap<string, string>;
  /** The custody slugs of one repo URL, for the card's seed panel. */
  custodySlugsOf?: (originUrl: string) => string[];
  /** The workspace listing a project id, if any. */
  workspaceOf?: (projectId: string) => string | undefined;
}

/** The record's project card. */
export function multiRepoProjectCard(
  rec: MultiRepoProjectRecord,
  opts: Pick<MultiRepoJoinInput, 'custodySlugsOf' | 'workspaceOf'> & { provider?: string } = {},
): Project {
  const primary = primaryRepo(rec);
  const slugs = opts.custodySlugsOf
    ? [...new Set(rec.repos.flatMap((r) => opts.custodySlugsOf!(r.url)))]
    : [];
  const workspaceId = opts.workspaceOf?.(rec.id);
  return {
    id: rec.id,
    name: rec.name,
    kind: 'multi-repo',
    repo: primary ? repoLabel(primary.url) : rec.name,
    repos: rec.repos,
    hosts: rec.hosts,
    defaultBranch: 'main',
    provider: opts.provider ?? 'docker',
    createdAt: Date.parse(rec.createdAt) || Date.now(),
    // Its stored agentbox.yaml (or the folder's) is what sets it up: no wizard.
    needsSetup: false,
    ...(primary ? { originUrl: primary.url } : {}),
    ...(slugs.length ? { custodySlugs: slugs } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export function joinMultiRepoProjects(input: MultiRepoJoinInput): {
  projects: Project[];
  boxes: Box[];
} {
  const { records, boxKeys, thisMachineId, localFolders } = input;
  if (records.length === 0) return { projects: input.projects, boxes: input.boxes };

  const byHost = new Map<string, MultiRepoProjectRecord>();
  for (const rec of records) {
    for (const [machineId, h] of Object.entries(rec.hosts)) {
      byHost.set(hostKey(machineId, h.folder), rec);
    }
  }

  // This hub's own folder projects that ARE a record's container folder: the
  // record's card replaces them, boxes or not.
  const replaced = new Map<string, MultiRepoProjectRecord>();
  if (thisMachineId) {
    for (const [id, folder] of localFolders) {
      const rec = byHost.get(hostKey(thisMachineId, folder));
      if (rec) replaced.set(id, rec);
    }
  }

  const byId = new Map(records.map((r) => [r.id, r]));
  const vacated = new Set<string>();
  const providerOf = new Map<string, string>();
  const boxes = input.boxes.map((b) => {
    const key = boxKeys.get(b.id);
    const rec =
      byId.get(b.projectId) ??
      (key ? byHost.get(hostKey(key.machineId, key.folder)) : undefined) ??
      replaced.get(b.projectId);
    if (!rec) return b;
    if (b.projectId !== rec.id) vacated.add(b.projectId);
    if (!providerOf.has(rec.id) && b.provider) providerOf.set(rec.id, b.provider);
    return { ...b, projectId: rec.id, projectName: rec.name };
  });

  const stillUsed = new Set(boxes.map((b) => b.projectId));
  const projects = input.projects.filter((p) => {
    // A card minted for a stamped box's registration carries the record's id
    // but not its name or repos: the record's own card is pushed below.
    if (replaced.has(p.id) || byId.has(p.id)) return false;
    if (!vacated.has(p.id) || stillUsed.has(p.id)) return true;
    // A folder this hub registered stays, even with no box left on it.
    return localFolders.has(p.id);
  });
  const have = new Set(projects.map((p) => p.id));
  for (const rec of records) {
    if (have.has(rec.id)) continue;
    projects.push(
      multiRepoProjectCard(rec, {
        custodySlugsOf: input.custodySlugsOf,
        workspaceOf: input.workspaceOf,
        provider: providerOf.get(rec.id),
      }),
    );
  }
  return { projects, boxes };
}
