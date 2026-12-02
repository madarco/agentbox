/**
 * A container folder on this machine (docs/plans/multi-repo-plan.md §3.5): a
 * folder that is not a repo and holds several clones, or whose agentbox.yaml
 * lists `repos:`. It is one multi-repo project, linked on the hub by
 * `(machineId, folder)`. Read here, on the machine holding it, and posted as
 * facts, like the workspace scan.
 */
import { basename, join } from 'node:path';
import { readFile } from 'node:fs/promises';
import {
  canonicalWorkspaceRoot,
  containerClones,
  isContainerFolder,
  isLinkableFolder,
  repoMatchKey,
} from '@agentbox/relay';
import { readGitOriginUrl } from '@agentbox/sandbox-cloud';
import { expandRemoteUrlAtEdge } from '@agentbox/sandbox-core';
import { parse } from 'yaml';

export interface ContainerRepo {
  url: string;
  path?: string;
  primary?: boolean;
}

export interface ContainerScan {
  folder: string;
  name: string;
  repos: ContainerRepo[];
  /** Clones left out, and why (no origin). */
  skipped: string[];
}

/** The `repos:` of the folder's own agentbox.yaml, when it lists one. */
async function declaredRepos(folder: string): Promise<ContainerRepo[] | undefined> {
  let doc: unknown;
  try {
    doc = parse(await readFile(join(folder, 'agentbox.yaml'), 'utf8'), { maxAliasCount: 100 });
  } catch {
    return undefined;
  }
  const raw = (doc as { repos?: unknown } | null)?.repos;
  if (!Array.isArray(raw)) return undefined;
  const out: ContainerRepo[] = [];
  for (const r of raw as unknown[]) {
    const { url, path, primary } = (r ?? {}) as Record<string, unknown>;
    if (typeof url !== 'string') continue;
    out.push({
      url,
      ...(typeof path === 'string' ? { path } : {}),
      ...(primary === true ? { primary: true } : {}),
    });
  }
  return out;
}

/**
 * The repos a container folder holds: its `repos:` when listed, else its clones'
 * origins. A workspace scan recognises only a folder whose agentbox.yaml lists
 * `repos:` or `include:`; `explicit` (`agentbox project link`) also takes any
 * folder of two or more clones.
 */
export async function scanContainerFolder(
  dir: string,
  opts: { explicit?: boolean } = {},
): Promise<ContainerScan | null> {
  const folder = await canonicalWorkspaceRoot(dir);
  const ok = opts.explicit ? await isLinkableFolder(folder) : await isContainerFolder(folder);
  if (!ok) return null;
  const name = basename(folder);
  const declared = await declaredRepos(folder);
  if (declared?.length) return { folder, name, repos: declared, skipped: [] };
  const repos: ContainerRepo[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const clone of await containerClones(folder)) {
    const origin = await readGitOriginUrl(clone).catch(() => undefined);
    if (!origin) {
      skipped.push(`${basename(clone)} (no origin remote)`);
      continue;
    }
    // Expanded: an `~/.ssh/config` alias means nothing on the hub.
    const url = await expandRemoteUrlAtEdge(origin);
    const key = repoMatchKey(url) ?? url;
    if (seen.has(key)) {
      skipped.push(`${basename(clone)} (a second clone of ${url})`);
      continue;
    }
    seen.add(key);
    repos.push({ url, path: basename(clone) });
  }
  return { folder, name, repos, skipped };
}
