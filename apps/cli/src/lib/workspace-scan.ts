/**
 * The workspace scan, run HERE and posted as facts.
 *
 * The hub that owns a workspace need not be the machine holding its folders — a
 * control box owns boxes for repos it never cloned — so the client walks its own
 * disk and sends what it found: the folder, the projects under it, and each
 * project's `origin`, which is what joins a box to its workspace anywhere.
 */
import { getMachineLabel, tryGetMachineId } from '@agentbox/config';
import { basename } from 'node:path';
import { canonicalWorkspaceRoot, scanWorkspaceProjects } from '@agentbox/relay';
import { readGitOriginUrl } from '@agentbox/sandbox-cloud';
import { expandRemoteUrlAtEdge } from '@agentbox/sandbox-core';
import { scanContainerFolder } from './container-folder.js';

export interface ScannedProject {
  path: string;
  name: string;
  repoUrl?: string;
  /** A container folder's repos: the hub links it to its multi-repo project. */
  repos?: { url: string; path?: string; primary?: boolean }[];
}

export interface WorkspaceScan {
  host: string;
  machineId?: string;
  root: string;
  projects: ScannedProject[];
}

/**
 * How many `git remote get-url` spawns run at once. A folder of forty repos is
 * an ordinary workspace, and forty concurrent gits are not.
 */
const ORIGIN_CONCURRENCY = 8;

/** `Promise.all` with a ceiling, results in input order. */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length) as R[];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Scan `root` on this machine: its projects and their origins. */
export async function scanWorkspace(root: string): Promise<WorkspaceScan> {
  const canonical = await canonicalWorkspaceRoot(root);
  const paths = await scanWorkspaceProjects(canonical);
  const projects = await mapLimit(
    paths,
    ORIGIN_CONCURRENCY,
    async (path): Promise<ScannedProject> => {
      const container = await scanContainerFolder(path).catch(() => null);
      if (container?.repos.length) {
        // The canonical folder: `project link` keys the same folder by it.
        return { path: container.folder, name: basename(path), repos: container.repos };
      }
      const origin = await readGitOriginUrl(path).catch(() => undefined);
      // Expanded: a workspace project's id hashes its URL, and the hub joins a
      // box it built (registered with the real host) to the project by it. An
      // `~/.ssh/config` alias means nothing there.
      const repoUrl = origin ? await expandRemoteUrlAtEdge(origin) : undefined;
      return { path, name: basename(path), ...(repoUrl ? { repoUrl } : {}) };
    },
  );
  const machineId = tryGetMachineId();
  return {
    host: getMachineLabel(),
    ...(machineId ? { machineId } : {}),
    root: canonical,
    projects,
  };
}
