/**
 * A create from a folder of clones, routed to a hub (multi-repo plan §2.3 row
 * 10, §4.3): instead of falling back to a local build for want of an `origin`,
 * the CLI sends the hub the folder's multi-repo project, its repo list and its
 * top `agentbox.yaml`, on the create body the hub already takes (`projectId`,
 * `repos`, `config`). A folder that is a repo itself keeps today's `repoUrl`
 * body unchanged.
 */
import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { getMachineLabel, tryGetMachineId } from '@agentbox/config';
import {
  defaultRepoPath,
  isNetworkRepoUrl,
  loadReposSpec,
  parseReposSection,
  REPO_PATH_RE,
} from '@agentbox/ctl';
import { execa } from 'execa';
import { canonicalWorkspaceRoot, readCurrentBranch, repoMatchKey } from '@agentbox/relay';
import { readGitOriginUrl } from '@agentbox/sandbox-cloud';
import { expandRemoteUrlAtEdge } from '@agentbox/sandbox-core';
import { parse } from 'yaml';
import { createInterface } from 'node:readline';
import { BoxReposError, isFolderSource, parseRepoFlag } from '../lib/box-repos.js';
import { scanContainerFolder, type ContainerRepo } from '../lib/container-folder.js';
import type { HubApiClient, HubApiCreateBoxInput } from './hub-api-client.js';
import { pushCreateSeed } from './create-target.js';

export interface HubRepoEntry {
  url: string;
  path: string;
  base?: string;
  primary?: boolean;
}

export interface HubRepoSet {
  /** The container folder, canonical. */
  folder: string;
  /** The folder's name: its multi-repo project's name when one is created. */
  name: string;
  /** The box's repos, primary first and flagged. */
  repos: HubRepoEntry[];
  /** The folder's own list (its `repos:`, else its clones): what its project is linked with. */
  projectRepos: ContainerRepo[];
  /** Repos with a checkout on this machine, for the seed push. */
  local: { url: string; folder: string }[];
  /** The folder's top agentbox.yaml, as is. */
  config?: string;
  /** The top file has a `carry:` block, which a hub create does not apply. */
  hasCarry: boolean;
}

function hasGitDir(dir: string): boolean {
  try {
    return existsSync(join(dir, '.git'));
  } catch {
    return false;
  }
}

/**
 * The work tree `dir` is in, or null outside any. A project root can be a
 * monorepo subfolder with its own agentbox.yaml, which has no `.git` of its own.
 */
async function repoTopLevel(dir: string): Promise<string | null> {
  if (hasGitDir(dir)) return dir;
  const r = await execa('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    reject: false,
  }).catch(() => null);
  const top = r && r.exitCode === 0 ? String(r.stdout ?? '').trim() : '';
  return top || null;
}

function isCloneDir(dir: string): boolean {
  try {
    return statSync(join(dir, '.git')).isDirectory();
  } catch {
    return false;
  }
}

async function originOf(dir: string): Promise<string | undefined> {
  const origin = await readGitOriginUrl(dir).catch(() => undefined);
  return origin ? expandRemoteUrlAtEdge(origin) : undefined;
}

/**
 * The repo set a hub create from `workspace` sends, or null when `workspace`
 * is a repo itself (today's single-repo body) or names no repos at all.
 * `--repo` replaces the top file's `repos:`, which replaces the scan, as on a
 * local create. Throws {@link BoxReposError} on a flag it cannot resolve.
 */
export async function hubRepoSetOf(
  workspace: string,
  flags: readonly string[] | undefined,
): Promise<HubRepoSet | null> {
  const folder = await canonicalWorkspaceRoot(resolve(workspace));
  if (await repoTopLevel(folder)) return null;
  const scan = await scanContainerFolder(folder, { explicit: true });
  const wanted: (HubRepoEntry & { localFolder?: string })[] = [];
  if (flags && flags.length > 0) {
    for (const raw of flags) {
      const f = parseRepoFlag(raw);
      if (isFolderSource(f.source)) {
        // Against the cwd, as a local create resolves it (requestsFromFlags).
        const dir = resolve(process.cwd(), f.source.replace(/^~(?=$|\/)/, process.env.HOME ?? '~'));
        const url = isCloneDir(dir) ? await originOf(dir) : undefined;
        if (!url) {
          throw new BoxReposError(
            `--repo ${raw}: ${dir} is not a clone with an origin remote, which the hub needs to clone it`,
          );
        }
        const path = f.path ?? basename(dir);
        if (!REPO_PATH_RE.test(path)) {
          throw new BoxReposError(`--repo ${raw}: name its folder in the box with :<path>`);
        }
        wanted.push({
          url,
          path,
          localFolder: dir,
          ...(f.base ? { base: f.base } : {}),
        });
      } else {
        const path = f.path ?? defaultRepoPath(f.source);
        if (!path)
          throw new BoxReposError(`--repo ${raw}: name its folder in the box with :<path>`);
        wanted.push({
          url: await expandRemoteUrlAtEdge(f.source),
          path,
          ...(f.base ? { base: f.base } : {}),
        });
      }
    }
  } else {
    const decls = await loadReposSpec(folder);
    if (decls?.length) {
      for (const d of decls) {
        wanted.push({
          url: await expandRemoteUrlAtEdge(d.url),
          path: d.path,
          ...(d.base ? { base: d.base } : {}),
          ...(d.primary ? { primary: true } : {}),
        });
      }
    } else if (scan) {
      for (const r of scan.repos) wanted.push({ url: r.url, path: r.path ?? basename(r.url) });
    }
  }
  if (wanted.length === 0) return null;
  // A local path or `file:` URL is nothing the hub can clone: such a folder
  // builds on this machine, as before.
  if (wanted.some((w) => !isNetworkRepoUrl(w.url))) return null;
  const paths = new Set<string>();
  for (const w of wanted) {
    if (paths.has(w.path)) throw new BoxReposError(`two repos would land in /workspace/${w.path}`);
    paths.add(w.path);
  }

  const local: { url: string; folder: string }[] = [];
  const repos: HubRepoEntry[] = [];
  for (const w of wanted) {
    // The checkout this machine has: the named folder, else the one at `path`
    // when it is a clone of the same repo.
    let checkout = w.localFolder;
    if (!checkout) {
      const at = join(folder, w.path);
      const key = repoMatchKey(w.url);
      if (isCloneDir(at) && key && repoMatchKey(await originOf(at)) === key) checkout = at;
    }
    if (checkout) local.push({ url: w.url, folder: checkout });
    // The base a checkout's box branch forks from is its current branch, as on
    // a local create; the hub has no checkout to read it from.
    const base = w.base ?? (checkout ? await readCurrentBranch(checkout) : undefined);
    repos.push({ url: w.url, path: w.path, ...(base ? { base } : {}) });
  }
  const marked = wanted.find((w) => w.primary)?.path;
  const primaryPath = marked ?? [...repos.map((r) => r.path)].sort()[0]!;
  repos.sort((a, b) =>
    a.path === primaryPath ? -1 : b.path === primaryPath ? 1 : a.path < b.path ? -1 : 1,
  );
  repos[0] = { ...repos[0]!, primary: true };

  const configPath = join(folder, 'agentbox.yaml');
  const config = existsSync(configPath) ? await readFile(configPath, 'utf8') : undefined;
  let hasCarry = false;
  if (config !== undefined) {
    try {
      const doc = parse(config, { maxAliasCount: 100 }) as Record<string, unknown> | null;
      hasCarry = Boolean(doc && typeof doc === 'object' && doc['carry'] != null);
    } catch {
      /* the hub refuses a malformed file with its own message */
    }
  }
  return {
    folder,
    name: scan?.name ?? basename(folder),
    repos,
    // Expanded like the box's list: an `~/.ssh/config` alias means nothing on the hub.
    projectRepos: await Promise.all(
      (scan?.repos ?? []).map(async (r) => ({ ...r, url: await expandRemoteUrlAtEdge(r.url) })),
    ),
    local,
    ...(config !== undefined ? { config } : {}),
    hasCarry,
  };
}

/**
 * The refusal for a hub route from `workspace`, or null when it can go ahead:
 * `--repo` from inside a repo (the body has no root-plus-extras shape), or a
 * repo whose local `repos:` is not the one the hub would clone
 * ({@link hubRepoDrift}).
 */
export async function hubRepoRefusal(
  workspace: string,
  flags: readonly string[] | undefined,
): Promise<string | null> {
  const top = await repoTopLevel(resolve(workspace));
  if (!top) return null;
  if (flags && flags.length > 0) {
    return '--repo from inside a repo cannot be built on a control box yet: list the extras in its agentbox.yaml (repos:), or create this box on your PC with --local';
  }
  return hubRepoDrift(top);
}

/**
 * The body fields of a several-repo hub create: the folder's multi-repo
 * project (linked by this machine and folder, created on first use), the repo
 * list and the folder's top file. A box whose repos are not all the
 * project's goes as a one-off set, with a warning.
 */
export async function hubRepoBody(
  client: HubApiClient,
  set: HubRepoSet,
  onWarn: (message: string) => void,
): Promise<Pick<HubApiCreateBoxInput, 'projectId' | 'repos' | 'config' | 'requester'>> {
  const machineId = tryGetMachineId();
  const host = machineId ? { machineId, folder: set.folder, label: getMachineLabel() } : undefined;
  let projectId: string | undefined;
  if (host && set.projectRepos.length > 0) {
    try {
      const { project } = await client.createMultiRepoProject({
        name: set.name,
        repos: set.projectRepos,
        host,
      });
      const own = new Set(project.repos.map((r) => repoMatchKey(r.url) ?? r.url));
      const outside = set.repos.filter((r) => !own.has(repoMatchKey(r.url) ?? r.url));
      if (outside.length === 0) projectId = project.id;
      else {
        onWarn(
          `${outside.map((r) => r.url).join(', ')} ${outside.length === 1 ? 'is' : 'are'} not in project ${project.name}'s repos; this box is a one-off set outside the project`,
        );
      }
    } catch (err) {
      onWarn(
        `could not link ${set.folder} to its project on the hub (${err instanceof Error ? err.message : String(err)}); the box is a one-off set`,
      );
    }
  }
  if (set.hasCarry) {
    onWarn(
      "carry: in the folder's agentbox.yaml is not applied to a box built on a control box; each repo's own untracked and .env files still travel",
    );
  }
  return {
    ...(projectId ? { projectId } : {}),
    repos: set.repos,
    ...(set.config !== undefined ? { config: set.config } : {}),
    ...(host ? { requester: host } : {}),
  };
}

/** Push each local checkout's seed (untracked files, `.env`), keyed by its URL as the worker reads it. */
export async function pushHubRepoSeeds(
  custody: { url: string; adminToken: string },
  set: HubRepoSet,
  onLog: (line: string) => void,
): Promise<void> {
  for (const l of set.local) {
    await pushCreateSeed({ custody, repoUrl: l.url, projectRoot: l.folder, onLog });
  }
}

/**
 * While a hub create runs, answer the approvals its job raises (a committed
 * `repos:` naming new repos, keyed by the job id) from this terminal:
 * `--carry-yes` approves, a terminal asks, anything else leaves it to the web
 * UI, the tray or `agentbox agent approve`. The hub is the one gate; this is
 * one more place to answer it. Returns a stop function.
 */
export function watchJobApprovals(
  client: Pick<HubApiClient, 'listApprovals' | 'answerApproval'>,
  jobId: string,
  opts: {
    carryYes: boolean;
    /**
     * Ask a yes/no question; null when this run cannot ask, or when `signal`
     * aborts it (the job ended, or another surface answered).
     */
    ask?: (message: string, signal: AbortSignal) => Promise<boolean | null>;
    onStatus: (line: string) => void;
    intervalMs?: number;
  },
): () => void {
  const seen = new Set<string>();
  const aborter = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isOpen = async (id: string): Promise<boolean> =>
    (await client.listApprovals().catch(() => null))?.some((a) => a.id === id) ?? true;
  // The question, withdrawn when the job ends or the approval leaves the list
  // (answered from the web UI, the tray or another terminal).
  const askWhileOpen = async (id: string, what: string): Promise<boolean | null> => {
    const question = new AbortController();
    const onStop = (): void => question.abort();
    aborter.signal.addEventListener('abort', onStop);
    let watch: ReturnType<typeof setTimeout> | undefined;
    const poll = (): void => {
      watch = setTimeout(() => {
        void isOpen(id).then((open) => {
          if (!open) question.abort();
          else if (!question.signal.aborted) poll();
        });
      }, opts.intervalMs ?? 2000);
    };
    poll();
    try {
      return await opts.ask!(what, question.signal);
    } finally {
      if (watch) clearTimeout(watch);
      question.abort();
      aborter.signal.removeEventListener('abort', onStop);
    }
  };
  const tick = async (): Promise<void> => {
    const mine = (await client.listApprovals().catch(() => [])).filter(
      (a) => a.boxId === jobId && !seen.has(a.id),
    );
    for (const a of mine) {
      if (stopped) return;
      seen.add(a.id);
      const what = [a.message, a.detail].filter(Boolean).join('\n');
      let answer: boolean | null = null;
      if (opts.carryYes) {
        opts.onStatus(`approved by --carry-yes: ${a.detail ?? a.message}`);
        answer = true;
      } else if (opts.ask) {
        answer = await askWhileOpen(a.id, what);
        if (stopped) return;
        if (answer === null && !(await isOpen(a.id))) {
          opts.onStatus(`approval ${a.id} was answered elsewhere`);
          continue;
        }
      }
      if (answer === null) {
        opts.onStatus(
          `waiting for approval ${a.id} (${a.detail ?? a.message}): answer in the web UI, the tray, or \`agentbox agent approve ${a.id}\``,
        );
        continue;
      }
      // Someone else may have answered first; the job's own outcome says which.
      await client.answerApproval(a.id, answer ? 'y' : 'n').catch(() => {});
    }
  };
  const loop = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      void tick().finally(loop);
    }, opts.intervalMs ?? 2000);
  };
  loop();
  return () => {
    stopped = true;
    // Closes a question still open, so it never holds the terminal past the job.
    aborter.abort();
    if (timer) clearTimeout(timer);
  };
}

/** `--from-branch` names the primary's base, as on a local create from a folder of clones. */
export function withPrimaryBase(set: HubRepoSet, base: string | undefined): HubRepoSet {
  if (!base) return set;
  return { ...set, repos: set.repos.map((r) => (r.primary ? { ...r, base } : r)) };
}

/**
 * A y/N on this terminal that `signal` can withdraw (clack's confirm cannot be
 * closed from outside): null when withdrawn, so the caller answers nothing.
 */
export function confirmOnTerminal(message: string, signal?: AbortSignal): Promise<boolean | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let done = false;
    const finish = (v: boolean | null): void => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      rl.close();
      resolveAnswer(v);
    };
    const onAbort = (): void => {
      process.stderr.write('\n(answered elsewhere)\n');
      finish(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    rl.on('close', () => finish(false));
    rl.question(`${message}\n[y/N] `, (a) => finish(/^y(es)?$/i.test(a.trim())));
  });
}

/**
 * A hub create from a repo reads `repos:` from the hub's own clone of the
 * pushed branch, never this checkout. When the local file's list differs from
 * the pushed one (an uncommitted or unpushed edit), the box would silently
 * miss (or gain) repos: refuse, saying why. Null when they agree, or when the
 * folder is not a repo.
 */
export async function hubRepoDrift(projectRoot: string): Promise<string | null> {
  if (!hasGitDir(projectRoot)) return null;
  const listOf = (text: string | undefined): string => {
    if (text === undefined) return '[]';
    try {
      return JSON.stringify(parseReposSection(text) ?? []);
    } catch {
      return 'invalid';
    }
  };
  const local = existsSync(join(projectRoot, 'agentbox.yaml'))
    ? await readFile(join(projectRoot, 'agentbox.yaml'), 'utf8')
    : undefined;
  const show = async (rev: string): Promise<string | undefined | null> => {
    const r = await execa('git', ['-C', projectRoot, 'show', `${rev}:agentbox.yaml`], {
      reject: false,
    }).catch(() => null);
    if (!r) return null;
    if (r.exitCode === 0) return String(r.stdout ?? '') + '\n';
    // The ref exists but the file does not: an empty list.
    const ok = await execa('git', ['-C', projectRoot, 'rev-parse', '--verify', '--quiet', rev], {
      reject: false,
    }).catch(() => null);
    return ok?.exitCode === 0 ? undefined : null;
  };
  let pushed = await show('@{upstream}');
  if (pushed === null) pushed = await show('HEAD');
  if (pushed === null) return null;
  if (listOf(local) === listOf(pushed)) return null;
  return "this repo's agentbox.yaml lists other repos (repos:) than the version a control box clones (your pushed branch): commit and push it, or create this box on your PC with --local";
}

/** The multi-repo project linked to `folder` on `machineId`, among `projects`. */
export function projectIdOfFolder(
  projects: readonly {
    id: string;
    kind?: string;
    hosts?: Record<string, { folder: string }>;
  }[],
  machineId: string,
  folder: string,
): string | undefined {
  return projects.find((p) => p.kind === 'multi-repo' && p.hosts?.[machineId]?.folder === folder)
    ?.id;
}

/**
 * The multi-repo project this machine linked `dir` (a folder of clones) to on
 * the hub, as a create from it did. Undefined for a repo, a folder never linked,
 * or a machine with no id: such a folder's boxes and checkpoints are by path.
 */
export async function folderProjectId(
  client: HubApiClient,
  dir: string,
): Promise<string | undefined> {
  const machineId = tryGetMachineId();
  if (!machineId) return undefined;
  const folder = await canonicalWorkspaceRoot(resolve(dir));
  if (await repoTopLevel(folder)) return undefined;
  return projectIdOfFolder(await client.listProjects(), machineId, folder);
}
