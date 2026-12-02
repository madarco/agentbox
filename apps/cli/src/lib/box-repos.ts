/**
 * The repos a box holds, resolved on the PC (multi-repo plan §4.1, §4.3):
 * from `--repo` flags, else the top `agentbox.yaml`'s `repos:`, else nothing
 * (the provider's folder scan decides, as before).
 *
 * Every entry ends up as a host folder the box is seeded from (the folder at
 * its path, or this machine's checkout from the checkouts registry), or, on a
 * cloud box with no checkout, a URL the create worker clones on the host.
 */
import { existsSync, realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { execa } from 'execa';
import type { BoxRepoSource } from '@agentbox/core';
import { tryGetMachineId } from '@agentbox/config';
import {
  REPO_PATH_RE,
  defaultRepoPath,
  isValidRepoBase,
  loadReposSpec,
  type RepoDecl,
} from '@agentbox/ctl';
import { detectGitRepos, repoKeyAtEdge } from '@agentbox/sandbox-core';

export class BoxReposError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BoxReposError';
  }
}

/** One `--repo` flag, split. */
export interface RepoFlag {
  /** A URL, or a folder on this machine. */
  source: string;
  path?: string;
  base?: string;
}

/**
 * True when the `@` at `at` belongs to the URL's user part (`git@host:`,
 * `https://user@host/`), not to a `@<base>` suffix.
 */
function isUserAt(s: string, at: number): boolean {
  const prefix = s.slice(0, at);
  // scp form: a user, then `host:path` (`web@dev` is a folder and a base).
  if (/^[^/:@]+$/.test(prefix)) return /^[^/@]+:/.test(s.slice(at + 1));
  return /^[a-z][a-z0-9+.-]*:\/\/[^/@]*$/i.test(prefix);
}

/**
 * Parse `<url-or-folder>[:<path>][@<base>]`.
 *
 * - `@<base>` starts at the last `@` that is not the URL's user
 *   (`git@github.com:o/r.git@develop` has base `develop`; `git@github.com:o/r`
 *   has none) and does not follow a `/` (`https://h/@scope/r`). A base may
 *   contain `/` (`@feature/x`).
 * - `:<path>` is the last `:` after the source's last `/`, followed by one
 *   folder name (`git@github.com:o/r.git:api`). The `:` of an scp URL comes
 *   before its last `/`, so it is never read as a path; an scp URL with no `/`
 *   in its path (`host:repo`) cannot take a `:<path>`: spell it `ssh://host/repo`.
 */
export function parseRepoFlag(raw: string): RepoFlag {
  let rest = raw.trim();
  if (rest.length === 0) throw new BoxReposError('--repo needs a URL or a folder');
  let base: string | undefined;
  for (let at = rest.lastIndexOf('@'); at > 0; at = rest.lastIndexOf('@', at - 1)) {
    // `/@scope/` is part of a URL path, not a suffix.
    if (rest[at - 1] === '/') continue;
    if (isUserAt(rest, at)) break;
    const candidate = rest.slice(at + 1);
    // A `:` in what follows means this `@` is inside the source (a user of a
    // URL written oddly); a base never contains one.
    if (candidate.includes(':')) break;
    base = candidate;
    rest = rest.slice(0, at);
    break;
  }
  let path: string | undefined;
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && colon > rest.lastIndexOf('/') && rest.slice(0, colon).includes('/')) {
    const candidate = rest.slice(colon + 1);
    if (REPO_PATH_RE.test(candidate)) {
      path = candidate;
      rest = rest.slice(0, colon);
    }
  }
  if (rest.length === 0)
    throw new BoxReposError(`--repo ${raw}: no URL or folder before the suffix`);
  if (base !== undefined && !isValidRepoBase(base)) {
    throw new BoxReposError(`--repo ${raw}: "${base}" is not a branch name`);
  }
  return { source: rest, ...(path ? { path } : {}), ...(base ? { base } : {}) };
}

/** What `--repo` names: a folder on this machine, or a URL. */
export function isFolderSource(source: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return false;
  if (
    source === '.' ||
    source === '..' ||
    source.startsWith('./') ||
    source.startsWith('../') ||
    source.startsWith('~/')
  ) {
    return true;
  }
  // An absolute path is a folder when it is one here; a bare repo path used as
  // a remote (`/srv/git/app.git`) is a URL.
  if (isAbsolute(source)) return existsSync(join(source, '.git'));
  return !source.includes(':') && existsSync(source);
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/** One requested repo, before resolution. */
export interface RepoRequest {
  /** A URL to look up (folder, registry, clone). */
  url?: string;
  /** A folder named directly (`--repo ../web`). */
  folder?: string;
  path: string;
  base?: string;
  primary?: boolean;
}

/** `--repo` flags as requests. A folder is resolved against `cwd`. */
export function requestsFromFlags(flags: readonly RepoFlag[], cwd: string): RepoRequest[] {
  const out: RepoRequest[] = [];
  const paths = new Set<string>();
  for (const f of flags) {
    let req: RepoRequest;
    if (isFolderSource(f.source)) {
      const folder = resolve(cwd, expandHome(f.source));
      const path = f.path ?? basename(folder);
      if (!REPO_PATH_RE.test(path)) {
        throw new BoxReposError(`--repo ${f.source}: name its folder in the box with :<path>`);
      }
      req = { folder, path };
    } else {
      const path = f.path ?? defaultRepoPath(f.source);
      if (!path) {
        throw new BoxReposError(`--repo ${f.source}: name its folder in the box with :<path>`);
      }
      req = { url: f.source, path };
    }
    if (f.base) req.base = f.base;
    if (paths.has(req.path)) {
      throw new BoxReposError(`--repo: two repos would land in /workspace/${req.path}`);
    }
    paths.add(req.path);
    out.push(req);
  }
  return out;
}

export function requestsFromDecls(decls: readonly RepoDecl[]): RepoRequest[] {
  return decls.map((d) => ({
    url: d.url,
    path: d.path,
    ...(d.base ? { base: d.base } : {}),
    ...(d.primary ? { primary: true } : {}),
  }));
}

/** Host probes, injected so the order can be tested without git or a hub. */
export interface ResolveProbes {
  /** `<dir>/.git` is a directory (a checkout with its own `.git`). */
  isRepo(dir: string): Promise<boolean>;
  /** The repo key of `<dir>`'s `origin`, ssh aliases expanded. */
  folderKey(dir: string): Promise<string | undefined>;
  /** The repo key of a URL, ssh aliases expanded. */
  urlKey(url: string): Promise<string | undefined>;
  /** `<path>` is tracked in the repo at `root`. */
  tracked(root: string, path: string): Promise<boolean>;
  /** This machine's checkouts of `repoKey` in the registry, newest first. */
  registryFolders(repoKey: string): Promise<string[]>;
  /** `<dir>` has a local branch `<name>` (a base must be one). */
  hasLocalBranch(dir: string, name: string): Promise<boolean>;
  exists(path: string): boolean;
  /** Two paths name the same folder (symlinks and trailing slashes aside). */
  same(a: string, b: string): boolean;
}

export interface ResolveBoxReposArgs {
  /** The folder the box is created from. */
  workspace: string;
  requests: readonly RepoRequest[];
  isDocker: boolean;
  probes: ResolveProbes;
  /** Where the list came from, for messages (`repos: in agentbox.yaml`, `--repo`). */
  origin: string;
  /** The repos a folder scan finds; ones missing from the list are reported. */
  scanned: readonly { relPathFromWorkspace: string; kind: 'root' | 'nested' }[];
}

export interface ResolvedBoxRepos {
  repos: BoxRepoSource[];
  warnings: string[];
}

/**
 * Resolve each request to a host folder or a clone, in the §4.1 order:
 * the folder at `path` when it is a checkout of the URL, else this machine's
 * checkout from the registry, else a clone (cloud) or a refusal (docker).
 *
 * Root layout (`<workspace>/.git` is a directory): the root is implicit and
 * goes first; the requests are the extras. Folder layout: the requests are
 * every repo, the primary first (the one marked, else the first by path).
 */
export async function resolveBoxRepos(args: ResolveBoxReposArgs): Promise<ResolvedBoxRepos> {
  const { workspace, probes } = args;
  const rootLayout = await probes.isRepo(workspace);
  const out: BoxRepoSource[] = [];
  if (rootLayout) {
    const marked = args.requests.find((r) => r.primary);
    if (marked) {
      throw new BoxReposError(
        `${args.origin}: ${marked.path} is marked primary, but this folder is a repo and is always the primary`,
      );
    }
    out.push({ path: '', folder: workspace, from: 'folder' });
  }
  for (const req of args.requests) {
    out.push(await resolveOne(req, args, rootLayout));
  }
  if (!rootLayout) {
    // The primary first: the record helpers take the first entry of a folder
    // of clones as its primary.
    const primaryPath =
      args.requests.find((r) => r.primary)?.path ?? [...args.requests.map((r) => r.path)].sort()[0];
    out.sort((a, b) =>
      a.path === primaryPath ? -1 : b.path === primaryPath ? 1 : a.path < b.path ? -1 : 1,
    );
  }
  const listed = new Set(out.map((r) => r.path));
  const warnings = args.scanned
    .filter((s) => s.kind === 'nested' && !listed.has(s.relPathFromWorkspace))
    .map(
      (s) =>
        `${s.relPathFromWorkspace}: a repo in this folder that ${args.origin} does not list; left out of the box`,
    );
  return { repos: out, warnings };
}

async function resolveOne(
  req: RepoRequest,
  args: ResolveBoxReposArgs,
  rootLayout: boolean,
): Promise<BoxRepoSource> {
  const { workspace, probes } = args;
  const atPath = join(workspace, req.path);
  const base = req.base ? { base: req.base } : {};
  if (rootLayout && (await probes.tracked(workspace, req.path))) {
    throw new BoxReposError(
      `${args.origin}: ${req.path} is a tracked path of this repo; pick another path for the extra repo`,
    );
  }
  if (req.folder !== undefined) {
    if (probes.same(req.folder, workspace)) {
      throw new BoxReposError(
        `${args.origin}: ${req.folder} is the folder the box is created from`,
      );
    }
    if (!(await probes.isRepo(req.folder))) {
      throw new BoxReposError(
        `${args.origin}: ${req.folder} is not a git checkout with its own .git`,
      );
    }
    const here = probes.same(req.folder, atPath);
    if (!here && probes.exists(atPath)) {
      throw new BoxReposError(
        `${args.origin}: /workspace/${req.path} would replace the folder ${atPath} here; pick another path`,
      );
    }
    const folder = here ? atPath : req.folder;
    await checkBase(folder, req.base, probes);
    return { path: req.path, folder, ...base, from: here ? 'folder' : 'checkout' };
  }
  const url = req.url as string;
  const key = await probes.urlKey(url);
  if (probes.exists(atPath)) {
    if ((await probes.isRepo(atPath)) && key && (await probes.folderKey(atPath)) === key) {
      await checkBase(atPath, req.base, probes);
      return { path: req.path, folder: atPath, url, ...base, from: 'folder' };
    }
    throw new BoxReposError(
      `${args.origin}: ${atPath} is not a checkout of ${url}, and the box would replace it; move it or pick another path`,
    );
  }
  if (key) {
    for (const folder of await probes.registryFolders(key)) {
      if (probes.same(folder, workspace) || !probes.exists(folder)) continue;
      if ((await probes.isRepo(folder)) && (await probes.folderKey(folder)) === key) {
        await checkBase(folder, req.base, probes);
        return { path: req.path, folder, url, ...base, from: 'checkout' };
      }
    }
  }
  if (args.isDocker) {
    throw new BoxReposError(
      // A local-path remote's key carries this machine's id; the URL reads better.
      `docker boxes need a local checkout of ${key && !key.startsWith('local:') ? key : url}; clone it or use a cloud provider`,
    );
  }
  return { path: req.path, url, ...base, from: 'clone' };
}

/**
 * A checkout is seeded from its own branches, so a base must be a local branch
 * there (a clone takes the remote's). Refused here, before anything is built,
 * rather than by `git worktree add` or `git clone --branch` halfway through.
 */
async function checkBase(
  folder: string,
  base: string | undefined,
  probes: ResolveProbes,
): Promise<void> {
  if (base === undefined || (await probes.hasLocalBranch(folder, base))) return;
  throw new BoxReposError(
    `${folder} has no local branch ${base}; create it (git -C ${folder} branch ${base} origin/${base}) or pick another base`,
  );
}

/** The probes against this machine's disk, git and the store hub's registry. */
export function hostProbes(
  registry: (repoKey: string, machineId: string) => Promise<string[]>,
): ResolveProbes {
  return {
    async isRepo(dir) {
      try {
        return (await stat(join(dir, '.git'))).isDirectory();
      } catch {
        return false;
      }
    },
    async folderKey(dir) {
      const r = await execa('git', ['-C', dir, 'remote', 'get-url', 'origin'], {
        reject: false,
      }).catch(() => null);
      const origin = r && r.exitCode === 0 ? String(r.stdout ?? '').trim() : '';
      return origin ? repoKeyAtEdge(origin) : undefined;
    },
    urlKey: (url) => repoKeyAtEdge(url),
    async tracked(root, path) {
      const r = await execa('git', ['-C', root, 'ls-files', '--', path], { reject: false }).catch(
        () => null,
      );
      return Boolean(r && r.exitCode === 0 && String(r.stdout ?? '').trim().length > 0);
    },
    async registryFolders(repoKey) {
      const machineId = tryGetMachineId();
      if (!machineId) return [];
      return registry(repoKey, machineId).catch(() => []);
    },
    async hasLocalBranch(dir, name) {
      const r = await execa(
        'git',
        ['-C', dir, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`],
        { reject: false },
      ).catch(() => null);
      return r?.exitCode === 0;
    },
    exists: (p) => existsSync(p),
    same: samePath,
  };
}

function samePath(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/**
 * This machine's checkouts of `repoKey` from the registry on the store hub
 * (where every create reports them), newest first. Empty when no hub answers.
 */
export async function storeHubRegistry(repoKey: string, machineId: string): Promise<string[]> {
  const { withHubClientQuiet } = await import('../control-plane/with-hub.js');
  const { workspaceHub } = await import('./workspace-ref.js');
  const res = await withHubClientQuiet(workspaceHub(), (client) =>
    client.listCheckouts({ repoKey, machineId }),
  );
  return res.ok ? res.value.map((c) => c.folder) : [];
}

/**
 * The box's repo list for a create from `workspace`: `--repo` flags win over
 * the top file's `repos:`; with neither, undefined (the folder scan decides).
 */
export async function resolveCreateRepos(args: {
  workspace: string;
  flags: readonly string[] | undefined;
  cwd: string;
  isDocker: boolean;
  registry?: (repoKey: string, machineId: string) => Promise<string[]>;
  onWarn: (message: string) => void;
  /**
   * Asked before a COMMITTED `repos:` (a repo's own file) is resolved, with
   * each URL. Absent: such a list is refused, since nothing can ask.
   */
  approveCommitted?: (urls: string[]) => Promise<boolean>;
}): Promise<BoxRepoSource[] | undefined> {
  const probes = hostProbes(args.registry ?? storeHubRegistry);
  let requests: RepoRequest[];
  let origin: string;
  let committed = false;
  if (args.flags && args.flags.length > 0) {
    requests = requestsFromFlags(args.flags.map(parseRepoFlag), args.cwd);
    origin = '--repo';
  } else {
    const decls = await loadReposSpec(args.workspace, args.onWarn);
    if (decls === undefined) return undefined;
    requests = requestsFromDecls(decls);
    origin = 'repos: in agentbox.yaml';
    // A repo's own file came with the repo, from whoever wrote it; a folder of
    // clones' top file is the user's.
    committed = requests.length > 0 && (await probes.isRepo(args.workspace));
    if (committed) await approveCommittedRepos(requests, args.approveCommitted);
  }
  const { repos, warnings } = await resolveBoxRepos({
    workspace: args.workspace,
    requests,
    isDocker: args.isDocker,
    probes,
    origin,
    scanned: await detectGitRepos(args.workspace),
  });
  for (const w of warnings) args.onWarn(w);
  return committed ? repos.map((r) => (r.path === '' ? r : { ...r, untrusted: true })) : repos;
}

/**
 * A URL a committed file may name: https, ssh, or scp-style `[user@]host:path`.
 * Never a local path, `file:`, or a `<transport>::` remote helper: a file in
 * a cloned repo must not be able to copy another repo on this disk into a box.
 */
export function isNetworkRepoUrl(url: string): boolean {
  const u = url.trim();
  if (u.includes('::') || /[\s\0]/.test(u)) return false;
  // Any `scheme://` but these two (`file://`, `http://`, `git://`, ...) is out.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) return /^(https|ssh):\/\/[^/\s]+\/./i.test(u);
  // scp form: a host of two or more characters (`C:` is a Windows drive), no `/`
  // before the `:`, and a path after it.
  return /^([^@/:]+@)?[A-Za-z0-9][A-Za-z0-9.-]+:[^:]+$/.test(u);
}

async function approveCommittedRepos(
  requests: readonly RepoRequest[],
  approve: ((urls: string[]) => Promise<boolean>) | undefined,
): Promise<void> {
  const urls = requests.map((r) => r.url ?? r.folder ?? '');
  const local = urls.filter((u) => !isNetworkRepoUrl(u));
  if (local.length > 0) {
    throw new BoxReposError(
      `this repo's agentbox.yaml names repos that are not network URLs (${local.join(', ')}); a committed repos: may only name https, ssh or user@host:path URLs. Use --repo for a folder on this machine`,
    );
  }
  if (!approve) {
    throw new BoxReposError(
      `this repo's agentbox.yaml adds repos to the box (${urls.join(', ')}), which needs your approval: create the box from the CLI (agentbox create or an agent command) to approve them`,
    );
  }
  if (!(await approve(urls))) {
    throw new BoxReposError(
      "not creating the box: the repos in this repo's agentbox.yaml were not approved",
    );
  }
}

/**
 * Re-check a list that arrived with a job: every folder must still be a
 * checkout with its own `.git`, and a docker box cannot take a clone.
 */
export async function checkJobRepos(
  repos: readonly BoxRepoSource[],
  isDocker: boolean,
): Promise<void> {
  const probes = hostProbes(() => Promise.resolve([]));
  for (const r of repos) {
    if (r.folder !== undefined && !(await probes.isRepo(r.folder))) {
      throw new BoxReposError(`${r.folder} is not a git checkout with its own .git`);
    }
    if (r.folder === undefined && isDocker) {
      throw new BoxReposError(
        `docker boxes need a local checkout of ${r.url ?? r.path}; clone it or use a cloud provider`,
      );
    }
  }
}

/**
 * The create summary's repo lines: where each repo comes from. Shown before
 * the box is built, because a committed `repos:` can name URLs.
 */
export function describeBoxRepos(repos: readonly BoxRepoSource[], home = homedir()): string[] {
  const tilde = (p: string): string =>
    p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
  const width = Math.max(
    ...repos.map((r) => (r.path ? `/workspace/${r.path}` : '/workspace').length),
  );
  return repos.map((r) => {
    const where = (r.path ? `/workspace/${r.path}` : '/workspace').padEnd(width);
    const base = r.base ? ` at ${r.base}` : '';
    if (r.from === 'clone') return `${where}  cloned from ${r.url ?? '?'}${base}`;
    if (r.from === 'checkout') return `${where}  ${tilde(r.folder ?? '?')} (checkout)${base}`;
    return `${where}  ${r.path ? 'the folder here' : 'this folder'}${base}`;
  });
}
