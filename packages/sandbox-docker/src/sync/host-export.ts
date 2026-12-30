import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { sanitizeMnemonic } from '@agentbox/config';
import {
  hostOpenCommand,
  makeSyncContext,
  pushEnvFiles,
  planCarryEntry,
  buildWorkspaceListScript,
  parseWorkspaceList,
  rsyncPullToHost,
  listRepoWorkspace,
  pathsInRepo,
  workspaceExcludes,
  type ListedRepo,
  GENERATED_DIR_NAMES,
  BOX_HOME,
  ENV_PRUNE_DIRS,
} from '@agentbox/sandbox-core';
import { normalizeAgentStatus } from '@agentbox/core';
import type { ResolvedCarryEntry } from '@agentbox/core';
import type { BoxStatus } from '@agentbox/ctl';
import { streamTarPipe } from '../box-cp.js';
import { execInBox } from '../docker.js';
import { createDockerSyncTransport } from './sync-transport.js';
import type { BoxRecord } from '../state.js';

// Env/config-file sync moved to the shared concern (`@agentbox/sandbox-core`'s
// sync/concerns/env). Re-exported here so existing importers (wizard,
// download*, the scan test) keep their `@agentbox/sandbox-docker` import site.
export {
  DEFAULT_ENV_PATTERNS,
  scanHostEnvFiles,
  buildHostEnvFindArgs,
} from '@agentbox/sandbox-core';

export type DockerEngine = 'orbstack' | 'docker-desktop' | 'other';

/** In-container path bind-mounted to the per-box host export dir by createBox. */
export const CONTAINER_EXPORT_MERGED = '/host-export';

export interface HostPaths {
  /** Per-box runtime dir on host, e.g. ~/.agentbox/boxes/<id>. */
  boxDir: string;
  /** Snapshot target for the merged /workspace view (rsync'd in by `refreshExport`). */
  mergedExport: string;
}

let cachedEngine: DockerEngine | null = null;
let engineOverride: DockerEngine | null = null;

/**
 * The user's `engine.kind` pin, when it is not `auto`. Read here rather than
 * pushed in from the CLI entrypoint: the hub creates boxes and mints their
 * URLs too, and a pin only the CLI honored was a pin the boxes ignored. Loaded
 * from `process.cwd()` for parity with every other config read; `engine.kind`
 * is a host-level setting, so in practice that resolves to the global layer.
 */
async function pinnedEngine(): Promise<DockerEngine | null> {
  try {
    const { loadEffectiveConfig } = await import('@agentbox/config');
    const loaded = await loadEffectiveConfig(process.cwd());
    const kind = loaded.effective.engine.kind;
    return kind === 'auto' ? null : kind;
  } catch {
    return null; // a broken config must not break box lifecycle; `agentbox config` reports it
  }
}

/**
 * Which docker engine this host runs, deciding the host-side conventions that
 * differ between them (a box's `.orb.local` URL, Portless, volume paths).
 * `docker info --format '{{.OperatingSystem}}'` returns strings like "OrbStack"
 * or "Docker Desktop" — the only two that matter on macOS. An `engine.kind`
 * pin wins over the probe.
 *
 * Resolved ONCE per process. Switching engines is a thing people do about
 * never, so the cost of noticing (a `docker info` on a live timer, in every
 * process that touches docker) is not worth paying; the long-lived processes —
 * `agentbox hub`, `agentbox relay` — pick up a switch when they are restarted,
 * which is also what makes their answer stable for as long as they run.
 */
export async function detectEngine(): Promise<DockerEngine> {
  if (engineOverride !== null) return engineOverride;
  if (cachedEngine !== null) return cachedEngine;
  const pinned = await pinnedEngine();
  if (pinned !== null) {
    cachedEngine = pinned;
    return cachedEngine;
  }
  const result = await execa('docker', ['info', '--format', '{{.OperatingSystem}}'], {
    reject: false,
  });
  const os = (result.stdout ?? '').trim().toLowerCase();
  if (os.includes('orbstack')) cachedEngine = 'orbstack';
  else if (os.includes('docker desktop')) cachedEngine = 'docker-desktop';
  else cachedEngine = 'other';
  return cachedEngine;
}

/**
 * Pin the engine for the rest of the process, bypassing both the config pin and
 * the `docker info` probe. Tests only — the user-facing pin is `engine.kind`,
 * which {@link detectEngine} reads itself. `null` clears the pin and the cache.
 */
export function setEngineOverride(engine: DockerEngine | null): void {
  engineOverride = engine;
  cachedEngine = null;
}

/** @deprecated alias for `setEngineOverride`; kept so existing tests don't churn. */
export function __setEngineForTesting(engine: DockerEngine | null): void {
  setEngineOverride(engine);
}

/**
 * The active Docker context name — `docker context show` (which honors the
 * `DOCKER_CONTEXT` / `DOCKER_HOST` overrides and `~/.docker/config.json`'s
 * `currentContext`). Embedded in the VS Code attached-container URI so the
 * Dev Containers extension talks to the same daemon agentbox used — without
 * it, switching engines (OrbStack ⇄ Docker Desktop) makes the extension probe
 * the wrong daemon. Best-effort: returns undefined if the probe fails.
 */
export async function getDockerContext(): Promise<string | undefined> {
  const result = await execa('docker', ['context', 'show'], { reject: false });
  if (result.exitCode !== 0) return undefined;
  const ctx = (result.stdout ?? '').trim();
  return ctx.length > 0 ? ctx : undefined;
}

export const BOXES_ROOT = join(homedir(), '.agentbox', 'boxes');

/** Box-identity subset every dir helper accepts. Structurally compatible with
 * `BoxRecord`, but only the fields the segment needs. `projectIndex` is the
 * 1-based per-project number (`agentbox list`'s `N` column); when present, it
 * appears between the id and the mnemonic so dir listings sort cleanly within
 * a project and the segment matches `agentbox <cmd> <n>` intuitively. Legacy
 * (pre-feature) boxes lack it and keep the original `<id>-<mnemonic>` shape.
 */
export interface BoxDirRef {
  id: string;
  name: string;
  projectIndex?: number;
}

/** On-disk dir segment for a box: `<id>-<n>-<mnemonic>` (or `<id>-<mnemonic>` legacy). */
export function boxDirSegment(box: BoxDirRef): string {
  const mnemonic = sanitizeMnemonic(box.name);
  const n = box.projectIndex;
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
    return `${box.id}-${String(n)}-${mnemonic}`;
  }
  return `${box.id}-${mnemonic}`;
}

export function boxRunDirFor(box: BoxDirRef): string {
  return join(BOXES_ROOT, boxDirSegment(box));
}

/**
 * Per-box durable status file. The host relay writes it (atomic tmp+rename)
 * when the in-box daemon pushes a `box-status` snapshot; it persists here on
 * the host fs even while the box is paused/stopped. Path must stay in sync
 * with `boxStatusPathFor` in @agentbox/relay's status-store.
 */
export function boxStatusPathFor(box: BoxDirRef): string {
  return join(boxRunDirFor(box), 'status.json');
}

/**
 * Read the persisted box status, or null when there is none (box predates the
 * feature, relay never received a push, corrupt JSON, or a future-incompatible
 * schema). Never throws — callers fall back to live/“unknown”.
 *
 * The agent map is reconstructed on read. The relay normalizes at ingestion, so
 * a freshly-written file already has one — but a file written by an older relay
 * is still sitting on disk for every box that existed before this build, and it
 * carries only the named `claude`/`codex`/`opencode` blocks.
 *
 * The relay names the directory from the box's REGISTRATION. A control box's
 * record of a box another machine registered has no `projectIndex` (it numbers
 * that machine's projects), so the two names differ; the id finds it then.
 */
export async function readBoxStatus(box: BoxDirRef): Promise<BoxStatus | null> {
  try {
    const raw = await readFile(boxStatusPathFor(box), 'utf8').catch(() => readStatusById(box.id));
    const parsed = JSON.parse(raw) as BoxStatus;
    if (parsed.schema !== 1) return null;
    const agents = normalizeAgentStatus(parsed);
    return Object.keys(agents).length > 0 ? { ...parsed, agents } : parsed;
  } catch {
    return null;
  }
}

/** The newest `status.json` among the run directories named after `id`. */
async function readStatusById(id: string): Promise<string> {
  const dirs = (await readdir(BOXES_ROOT)).filter((d) => d.startsWith(`${id}-`));
  const found = await Promise.all(
    dirs.map(async (d) => {
      const file = join(BOXES_ROOT, d, 'status.json');
      return { file, at: (await stat(file).catch(() => null))?.mtimeMs ?? -1 };
    }),
  );
  const newest = found.filter((f) => f.at >= 0).sort((a, b) => b.at - a.at)[0];
  if (!newest) throw new Error(`no status recorded for ${id}`);
  return readFile(newest.file, 'utf8');
}

/**
 * Host path to a subpath inside an OrbStack-managed named volume.
 *
 * OrbStack exposes named volumes at `~/OrbStack/docker/volumes/<name>/` —
 * NO `_data` wrapper. `docker volume inspect` reports the in-VM mountpoint
 * instead, which isn't reachable from macOS. Returns the path regardless of
 * whether it exists; callers stat it themselves. Used by claude's plugin-cache
 * pre-scan to find host-visible package.jsons on OrbStack.
 */
export function orbstackVolumePath(volume: string, ...sub: string[]): string {
  return join(homedir(), 'OrbStack', 'docker', 'volumes', volume, ...sub);
}

export async function getHostPaths(
  record: Pick<BoxRecord, 'id' | 'name' | 'projectIndex'>,
): Promise<HostPaths> {
  const boxDir = boxRunDirFor(record);
  return {
    boxDir,
    mergedExport: join(boxDir, 'workspace'),
  };
}

export interface RefreshOptions {
  /** When true, include /workspace/node_modules in the merged export. Off by default. */
  includeNodeModules?: boolean;
  /**
   * The mirror's `--exclude` patterns, overriding the `includeNodeModules`
   * default. A pull passes {@link mirrorExcludesForSelection} of its own file
   * list, which is how the mirror stays a superset of it.
   */
  mirrorExcludes?: readonly string[];
}

export interface RefreshResult {
  /** Host path that now reflects the box's current state. */
  hostPath: string;
  /** True when an rsync copy actually ran (always true today; kept for callers). */
  copied: boolean;
  /** True when the box predates the /host-export bind and we used the tar-pipe fallback. */
  usedFallback: boolean;
}

async function hasContainerPath(container: string, path: string): Promise<boolean> {
  const probe = await execInBox(container, ['test', '-d', path], { user: 'root' });
  return probe.exitCode === 0;
}

/**
 * Refresh the per-box merged host export (~/.agentbox/boxes/<id>/workspace) so
 * Finder sees the box's current `/workspace`. /workspace lives in the
 * container's writable layer and is invisible to macOS directly, so we always
 * have to copy it out. Prefers rsync via the /host-export bind-mount; falls
 * back to a `tar | tar` pipe through `docker exec` for boxes that predate the
 * bind.
 */
/**
 * What the box→scratch mirror for `open` / `path` leaves behind, as rsync/tar
 * `--exclude` patterns. A pull does not use this: it derives the mirror from its
 * own selection ({@link mirrorExcludesForSelection}).
 */
export function exportMirrorExcludes(opts: RefreshOptions = {}): string[] {
  if (opts.mirrorExcludes) return [...opts.mirrorExcludes];
  return opts.includeNodeModules ? [] : ['node_modules'];
}

/**
 * The generated dirs a pull's mirror can skip: those that appear in NO segment
 * of any selected path.
 *
 * THE INVARIANT: the mirror must be a SUPERSET of the selection. A superset
 * costs nothing — `rsync --files-from` simply ignores the extra files — while a
 * subset loses files: a selected path that is not in the mirror is reported
 * missing instead of copied. That is what happened when a repo did not
 * gitignore `node_modules`: git listed it, the mirror had dropped it.
 *
 * Derived from the selection rather than from the flags, because the selection
 * keeps a TRACKED file under `dist/` while dropping untracked ones, and no
 * flag-shaped rule can say "skip `dist` except that one file". Checking every
 * segment (not only directory segments) keeps the bare-name exclude safe for the
 * tar fallback too, which would also drop a FILE called `dist`.
 */
export function mirrorExcludesForSelection(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const p of paths) for (const seg of p.split('/')) seen.add(seg);
  return GENERATED_DIR_NAMES.filter((d) => !seen.has(d));
}

export async function refreshExport(
  record: Pick<BoxRecord, 'id' | 'name' | 'projectIndex' | 'container'>,
  opts: RefreshOptions = {},
): Promise<RefreshResult> {
  const paths = await getHostPaths(record);
  const mirrorExcludes = exportMirrorExcludes(opts);
  await mkdir(paths.mergedExport, { recursive: true });

  const bindAvailable = await hasContainerPath(record.container, CONTAINER_EXPORT_MERGED);
  if (bindAvailable) {
    const args = ['rsync', '-a', '--delete'];
    for (const e of mirrorExcludes) args.push(`--exclude=${e}`);
    args.push('/workspace/', `${CONTAINER_EXPORT_MERGED}/`);
    const r = await execInBox(record.container, args, { user: 'root' });
    if (r.exitCode !== 0) {
      throw new ExportError(`rsync into ${CONTAINER_EXPORT_MERGED} failed`, r.stdout, r.stderr);
    }
    return { hostPath: paths.mergedExport, copied: true, usedFallback: false };
  }

  // Fallback for pre-existing boxes: stream a tar through docker exec into the
  // host target. Slower and skips the in-place delete that rsync gives us, but
  // it works without recreating the container.
  const excludes = mirrorExcludes.map((e) => `--exclude=${e}`);
  const result = await execa(
    'docker',
    [
      'exec',
      '--user',
      'root',
      record.container,
      'tar',
      '-cf',
      '-',
      ...excludes,
      '-C',
      '/workspace',
      '.',
    ],
    { reject: false, encoding: 'buffer' },
  );
  if (result.exitCode !== 0) {
    throw new ExportError(
      `tar from /workspace failed`,
      '',
      typeof result.stderr === 'string'
        ? result.stderr
        : (result.stderr as Buffer).toString('utf8'),
    );
  }
  const extract = await execa('tar', ['-xf', '-', '-C', paths.mergedExport], {
    input: result.stdout as Buffer,
    reject: false,
  });
  if (extract.exitCode !== 0) {
    throw new ExportError('tar extract on host failed', extract.stdout, extract.stderr);
  }
  return { hostPath: paths.mergedExport, copied: true, usedFallback: true };
}

/**
 * Build the in-box `find` argv that enumerates env/config files by basename
 * glob, pruning `ENV_PRUNE_DIRS`. `-printf '%P\0'` emits NUL-delimited paths
 * already relative to /workspace (so they feed rsync --files-from --from0
 * directly, exactly like `git ls-files -z`).
 */
function buildEnvFindArgs(patterns: string[]): string[] {
  const nameGroup = (names: string[]): string[] => {
    const out: string[] = [];
    names.forEach((n, i) => {
      if (i > 0) out.push('-o');
      out.push('-name', n);
    });
    return out;
  };
  return [
    'find',
    '/workspace',
    '(',
    '-type',
    'd',
    '(',
    ...nameGroup(ENV_PRUNE_DIRS),
    ')',
    '-prune',
    ')',
    '-o',
    '(',
    '-type',
    'f',
    '(',
    ...nameGroup(patterns),
    ')',
    '-printf',
    '%P\\0',
    ')',
  ];
}

export interface CopyHostEnvOptions {
  /** Target container name (must be running with the overlay mounted). */
  container: string;
  /** Absolute host workspace dir — the same dir that maps to /workspace. */
  workspaceDir: string;
  /** Basename globs to copy (normally DEFAULT_ENV_PATTERNS). */
  patterns: string[];
  onLog?: (line: string) => void;
}

/**
 * Copy the host's env/config files (selected by `patterns`, gitignore ignored)
 * into the running box's `/workspace`. The reverse of `pullToHost`'s env
 * segment. Writes land in the overlay's writable upper layer (the container is
 * up + mounted at call time), so they survive pause/stop/start.
 *
 * Best-effort: a tar/exec failure or an empty match set logs and returns the
 * count rather than throwing — a missing secret shouldn't abort an otherwise
 * healthy box. Files extract as uid 1000 so they're owned by `vscode` like the
 * rest of /workspace.
 */
export async function copyHostEnvFilesToBox(opts: CopyHostEnvOptions): Promise<{ copied: number }> {
  // Thin wrapper over the shared env concern: same host-side find + tar pack,
  // with the docker transport's `applyTarball` reproducing the exact
  // `docker exec -i --user 1000:1000 tar -xf - -C /workspace` extract.
  const ctx = makeSyncContext({
    boxName: '',
    boxId: '',
    provider: 'docker',
    hostWorkspace: opts.workspaceDir,
    onLog: opts.onLog,
  });
  const transport = createDockerSyncTransport({ container: opts.container });
  return pushEnvFiles(ctx, transport, opts.patterns);
}

export interface CopyHostFilesOptions {
  /** Target container name (must be running). */
  container: string;
  /** Absolute host workspace dir — the same dir that maps to /workspace. */
  workspaceDir: string;
  /** Relative paths (to workspaceDir) to copy. NUL-safe; no glob expansion. */
  files: string[];
  onLog?: (line: string) => void;
}

/**
 * Sibling to `copyHostEnvFilesToBox` that skips the `find` scan and trusts a
 * pre-vetted file list (e.g. the user's multiselect picks from the wizard).
 * Same tar-pipe body: tar reads the NUL-delimited list on stdin and pipes into
 * `docker exec tar -x`. Best-effort error handling — a tar/exec failure logs
 * and returns the count rather than throwing.
 */
export async function copyHostFilesToBox(opts: CopyHostFilesOptions): Promise<{ copied: number }> {
  const log = opts.onLog ?? (() => {});
  // Normalise — drop any leading "./" so the in-container extract lands at the
  // right path, and drop empties so a stray trailing NUL doesn't become `tar: ''`.
  const list = opts.files.map((p) => p.replace(/^\.\//, '')).filter((p) => p.length > 0);
  if (list.length === 0) return { copied: 0 };

  const packed = await execa('tar', ['-C', opts.workspaceDir, '--null', '-T', '-', '-cf', '-'], {
    input: list.join('\0'),
    encoding: 'buffer',
    reject: false,
    // COPYFILE_DISABLE silences macOS BSD tar's `._*` resource-fork stubs.
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  if (packed.exitCode !== 0) {
    log(`warning: env-file tar pack failed: ${String(packed.stderr).slice(0, 300)}`);
    return { copied: 0 };
  }
  const extract = await execa(
    'docker',
    ['exec', '-i', '--user', '1000:1000', opts.container, 'tar', '-xf', '-', '-C', '/workspace'],
    { input: packed.stdout as Buffer, reject: false },
  );
  if (extract.exitCode !== 0) {
    log(`warning: env-file copy into box failed: ${String(extract.stderr).slice(0, 300)}`);
    return { copied: 0 };
  }
  return { copied: list.length };
}

export interface PullOptions {
  /** Default true. When false, skip git ls-files and use the static exclude-list. */
  respectGitignore?: boolean;
  /**
   * Default false. When true, keep the untracked generated dirs
   * (`GENERATED_DIR_NAMES`) — in BOTH git and exclude-list mode. `download --all`.
   */
  all?: boolean;
  /** Paths the user declined; dropped before copying. */
  skipPaths?: readonly string[];
  /**
   * Where the files land. Defaults to `record.workspacePath` — the user's own
   * working dir, which is what a plain `download` means.
   *
   * `download --backup` overrides it to point at
   * `<project>/.agentbox/bots/<bot>/<stamp>/workspace`. The cloud pull
   * (`pullWorkspaceToHost`) has always taken this as a parameter; this side had
   * it wired to the record, which is the only reason the two paths could not
   * share a caller.
   */
  destDir?: string;
  /** Default false. Skip the initial refreshExport — pull whatever's already in the scratch dir. */
  noRefresh?: boolean;
  /** Default false. Run rsync with --dry-run; return the change list without writing. */
  dryRun?: boolean;
  /**
   * Extra env/config files to pull, selected by these basename globs via an
   * in-box `find` (heavy dirs pruned). Composes WITH gitignore selection: the
   * rsync file list is the union of the git-tracked set (unless
   * respectGitignore is false) and these matches. Empty/undefined = no env
   * segment.
   */
  envPatterns?: string[];
  /**
   * The box's repos, when it has two or more: each is then selected by its own
   * git (`listRepoWorkspace`). Unset: the one-list selection of a single repo.
   */
  repos?: readonly ListedRepo[];
  /** Only this repo's files (`download --repo`). */
  only?: ListedRepo;
}

export interface PullResult {
  /** Absolute host path the pull targeted (`destDir`, else record.workspacePath). */
  hostPath: string;
  /** Per-file rsync change list (itemized `-i` lines, transfers/deletes only). */
  changes: string[];
  /** True when an actual write happened. False on dry-run. */
  applied: boolean;
  /** True when gitignore-mode was used (vs. the fallback exclude-list). */
  usedGitignore: boolean;
  /** Selected paths that were not in the staged copy — reported, not fatal. */
  missing: string[];
}

/**
 * Reverse of `refreshExport`: bring the box's merged `/workspace` view back
 * into the user's actual host working directory (`record.workspacePath`).
 *
 * Two-stage: (1) `refreshExport` materializes `/workspace` in the per-box
 * scratch dir (`~/.agentbox/boxes/<id>/workspace`) — `/workspace` lives in
 * the container's writable layer, invisible to macOS directly; (2) a
 * host-side rsync copies scratch → `workspacePath`.
 *
 * Filtering: by default we ask git *inside the box* which files it would
 * track (`git ls-files --cached`, plus `--others --exclude-standard`) so
 * gitignored build dirs and secrets never leak back. Non-git workspaces (or
 * `respectGitignore: false`) fall back to a static `--exclude` list. The
 * generated dirs (`node_modules`, `dist`, `.venv`, ...) are dropped from the
 * UNTRACKED files in BOTH modes unless `all` says otherwise: git in the box
 * never sees the host's global gitignore, so gitignore alone does not keep a
 * box-built Linux `.venv` off the Mac.
 *
 * Never passes `--delete`: files that exist on the host but not in the box
 * are preserved. Removals are the user's call.
 */
export async function pullToHost(
  record: Pick<BoxRecord, 'id' | 'name' | 'projectIndex' | 'container' | 'workspacePath'>,
  opts: PullOptions = {},
): Promise<PullResult> {
  const paths = await getHostPaths(record);

  // The rsync file list is the union of up to two independent NUL-delimited
  // segments: the PRIMARY selection (git-tracked when /workspace is a repo, else
  // the exclude-list `find`) and the env-pattern one (gitignore bypassed). Both
  // segments come from the box, so what lands on the host is what the box has.
  //
  // The primary segment is built by the shared `buildWorkspaceListScript` — the
  // same script the cloud pull runs — so a non-git workspace gets the same
  // exclude defaults (live databases, `media/`, agent state dirs) on every
  // provider instead of docker's old bare `--exclude=.git,node_modules`.
  const excludes = workspaceExcludes({ all: opts.all });
  const listOpts = { respectGitignore: opts.respectGitignore, excludes, all: opts.all };
  let primary;
  if (opts.repos || opts.only) {
    primary = await listRepoWorkspace(
      (script) => execInBox(record.container, ['bash', '-c', script], { user: 'root' }),
      { ...listOpts, repos: opts.repos, only: opts.only },
    );
  } else {
    const listed = await execInBox(
      record.container,
      ['bash', '-c', buildWorkspaceListScript(listOpts)],
      { user: 'root' },
    );
    if (listed.exitCode !== 0) {
      throw new ExportError('workspace file list in box failed', listed.stdout, listed.stderr);
    }
    primary = parseWorkspaceList(listed.stdout);
  }
  const selected = new Set(primary.paths);
  const usedGitignore = primary.mode === 'git';

  if (opts.envPatterns && opts.envPatterns.length > 0) {
    const found = await execInBox(record.container, buildEnvFindArgs(opts.envPatterns), {
      user: 'root',
    });
    if (found.exitCode !== 0) {
      throw new ExportError('find env files in box failed', found.stdout, found.stderr);
    }
    const env = found.stdout.split('\0').filter((p) => p.length > 0);
    for (const p of pathsInRepo(env, opts.only, undefined, opts.repos)) selected.add(p);
  }
  const fileList = selected.size > 0 ? [...selected].join('\0') : null;

  // Listed first, mirrored second: the mirror skips only the generated dirs
  // the selection never names, so it is a superset of it by construction.
  let scratchDir: string;
  if (opts.noRefresh) {
    scratchDir = paths.mergedExport;
    await mkdir(scratchDir, { recursive: true });
  } else {
    const refreshed = await refreshExport(record, {
      mirrorExcludes: mirrorExcludesForSelection(selected),
    });
    scratchDir = refreshed.hostPath;
  }

  const destDir = opts.destDir ?? record.workspacePath;
  const { changes, applied, missing } = await rsyncPullToHost({
    scratchDir,
    destDir,
    fileList,
    excludes,
    dryRun: opts.dryRun,
    skipPaths: opts.skipPaths,
  });
  return { hostPath: destDir, changes, applied, usedGitignore, missing };
}

export interface OpenOptions extends RefreshOptions {
  /** When true, skip rsync and just open whatever's already on disk. */
  noRefresh?: boolean;
  /** When true, refresh as usual but don't launch macOS `open` on the resulting path. */
  noOpen?: boolean;
}

export interface OpenResult {
  hostPath: string;
  copied: boolean;
  usedFallback: boolean;
  engine: DockerEngine;
}

/**
 * Refresh the merged export (unless suppressed) and launch the macOS `open`
 * command on it. Returns the host path that was opened.
 *
 * Set `noOpen: true` to refresh and return the path without launching
 * Finder — used by `agentbox open --path` so scripted callers get a fresh
 * path in one call.
 */
export async function openInFinder(
  record: Pick<BoxRecord, 'id' | 'name' | 'projectIndex' | 'container'>,
  opts: OpenOptions,
): Promise<OpenResult> {
  const engine = await detectEngine();
  let hostPath: string;
  let copied = false;
  let usedFallback = false;

  if (opts.noRefresh) {
    const paths = await getHostPaths(record);
    hostPath = paths.mergedExport;
    await mkdir(hostPath, { recursive: true });
  } else {
    const refreshed = await refreshExport(record, opts);
    hostPath = refreshed.hostPath;
    copied = refreshed.copied;
    usedFallback = refreshed.usedFallback;
  }

  if (!opts.noOpen) {
    const opened = await execa(hostOpenCommand(), [hostPath], { reject: false });
    if (opened.exitCode !== 0) {
      throw new ExportError(`open ${hostPath} failed`, opened.stdout, opened.stderr);
    }
  }

  return { hostPath, copied, usedFallback, engine };
}

export class ExportError extends Error {
  constructor(
    message: string,
    public readonly stdout: string,
    public readonly stderr: string,
  ) {
    super(`${message}${stderr ? `: ${stderr.trim()}` : ''}`);
    this.name = 'ExportError';
  }
}

export interface CopyCarryOptions {
  /** Running container name. */
  container: string;
  /** Resolved + approved carry entries. */
  entries: ResolvedCarryEntry[];
  onLog?: (line: string) => void;
}

export interface CopyCarryResult {
  copied: number;
  errors: string[];
  /** Audit summary for BoxRecord.carry. `hash` is the host source content hash at copy time. */
  applied: Array<{ src: string; dest: string; bytes: number; hash?: string }>;
}

/**
 * Content hash of a carry source, used by the on-start resync to re-copy only
 * entries whose host source changed. Files hash their bytes; dirs hash a
 * deterministic manifest of (relpath, size, mtime). Returns undefined on a read
 * error (treated as "changed" so a re-copy is attempted). `missing` → undefined.
 */
export async function carrySourceHash(entry: ResolvedCarryEntry): Promise<string | undefined> {
  if (entry.kind === 'missing') return undefined;
  try {
    if (entry.kind === 'file') {
      return createHash('sha256')
        .update(await readFile(entry.absSrc))
        .digest('hex');
    }
    // Hash file *content* (not mtime) so a touch with identical content doesn't
    // trigger a spurious re-copy. Skip the same paths the copy step excludes so
    // the hash tracks only what actually lands in the box (and so resync isn't
    // dragged through heavy excluded subtrees like node_modules).
    const exclude = entry.exclude ?? [];
    const h = createHash('sha256');
    const walk = async (dir: string, rel: string): Promise<void> => {
      const names = (await readdir(dir)).sort();
      for (const name of names) {
        const relPath = rel ? `${rel}/${name}` : name;
        if (carryRelExcluded(relPath, exclude)) continue;
        const abs = join(dir, name);
        const st = await stat(abs);
        if (st.isDirectory()) {
          h.update(`d\0${relPath}\n`);
          await walk(abs, relPath);
        } else {
          h.update(`f\0${relPath}\0`);
          h.update(await readFile(abs));
          h.update('\n');
        }
      }
    };
    await walk(entry.absSrc, '');
    return h.digest('hex');
  } catch {
    return undefined;
  }
}

/**
 * Mirror the tar `--exclude` patterns on `entry.exclude` for the source-hash
 * walk so it tracks the same fileset the copy step packs. Bare names (and the
 * `*​/name` form `toTarExcludes` emits) match a path component; richer globs are
 * matched against the full relpath.
 */
function carryRelExcluded(relPath: string, patterns: string[]): boolean {
  if (patterns.length === 0) return false;
  const segs = relPath.split('/');
  for (const p of patterns) {
    const isGlob = p.includes('*') || p.includes('?');
    if (!isGlob) {
      if (segs.includes(p)) return true;
    } else if (p.startsWith('*/') && !/[*?/]/.test(p.slice(2))) {
      if (segs.includes(p.slice(2))) return true;
    } else {
      const re = new RegExp(
        `^${p
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.')}$`,
      );
      if (re.test(relPath)) return true;
    }
  }
  return false;
}

/**
 * Apply the `carry:` block: copy each host path to its declared in-box dest.
 * Per-entry tar pipe (not muxed onto one stream) because each entry has its
 * own dest. `~/` in `absDest` is expanded inside the container via `$HOME` —
 * never on the host — so the box's vscode home (`/home/vscode`) is the
 * reference, not the user's macOS home.
 *
 * Files: tar a single regular file (preserves mode) and extract at the parent
 * of dest, renamed to the basename of dest. Dirs: tar the directory contents
 * (after `cd src`) and extract into the dest path (which is created with
 * `mkdir -p`). Both extracts pass `--no-same-permissions --no-same-owner` so
 * macOS attrs don't leak in; a recursive `chmod` runs when `mode` is set.
 *
 * `missing` entries (optional + absent on host) are silently skipped.
 * Per-entry failures are recorded in `errors` and the function returns rather
 * than throwing, so EVERY entry is attempted and the caller can report them
 * together. They are not tolerable, though: `create` turns a non-empty `errors`
 * into a `CarryCopyError` and fails the create.
 */
export async function copyCarryPathsToBox(opts: CopyCarryOptions): Promise<CopyCarryResult> {
  const log = opts.onLog ?? (() => {});
  let copied = 0;
  const errors: string[] = [];
  const applied: CopyCarryResult['applied'] = [];

  for (const [i, entry] of opts.entries.entries()) {
    const where = `carry[${String(i)}] "${entry.rawSrc}"`;
    if (entry.kind === 'missing') {
      log(`${where}: skipped (missing on host, optional)`);
      continue;
    }
    try {
      const outcome = await copyOneEntry(opts.container, entry);
      if (outcome === 'mounted') {
        log(
          `${where}: skipped (${entry.absDest} is a file agentbox mounts into the box, such as the box's own agent login, which follows the account the box runs on)`,
        );
        continue;
      }
      copied += 1;
      applied.push({
        src: entry.absSrc,
        dest: entry.absDest,
        bytes: entry.bytes ?? 0,
        hash: await carrySourceHash(entry),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${where}: ${msg}`);
      log(`${where}: failed: ${msg}`);
    }
  }

  return { copied, errors, applied };
}

async function copyOneEntry(
  container: string,
  entry: ResolvedCarryEntry,
): Promise<'copied' | 'mounted' | 'missing'> {
  // Shared, byte-for-byte carry decisions (~/ expansion, file-vs-dir, exclude,
  // owner/mode defaults, rename-needed, parent-chain-needed) — see
  // `@agentbox/sandbox-core`'s files concern. `~/` is expanded host-side, NOT
  // inside the box's shell, so we never depend on the executing user's $HOME
  // (which is /root when we `--user 0:0` below).
  const plan = planCarryEntry(entry);
  if (!plan) return 'missing'; // optional + absent on host
  const {
    boxDest,
    parentDir,
    exclude,
    chownArgs,
    mode,
    fileBase,
    renameNeeded,
    parentChainNeeded,
  } = plan;

  // Pre-create the dest's parent dir. Run as root so destinations outside
  // /home/vscode work; we re-chown to vscode if the dest is in $HOME.
  const mkdir = await execa(
    'docker',
    ['exec', '--user', '0:0', container, 'mkdir', '-p', parentDir],
    { reject: false },
  );
  if (mkdir.exitCode !== 0) {
    throw new Error(`mkdir -p ${parentDir} failed: ${String(mkdir.stderr).slice(0, 300)}`);
  }

  if (!plan.isDir) {
    // A bind-mounted file (a box's own agent login file) cannot be replaced:
    // tar unlinks before it extracts, which fails on a mount point. Writing it
    // in place instead would put the host's login into a box on another account.
    if (await isMountPoint(container, boxDest)) return 'mounted';
    // `docker cp` cannot write into the bind-mounted /workspace (it fails with a
    // tar "read/write on closed pipe"). Stream the file through `docker exec
    // tar -x` instead — that extracts from *inside* the container, through the
    // normal filesystem, exactly like the dir path below. tar archives by the
    // source basename, so rename in-box afterwards when the dest name differs.
    const srcDir = dirname(entry.absSrc);
    const [packed, extract] = await streamTarPipe(
      'tar',
      ['-C', srcDir, '-cf', '-', fileBase],
      'docker',
      [
        'exec',
        '-i',
        '--user',
        '0:0',
        container,
        'tar',
        '-xf',
        '-',
        '-C',
        parentDir,
        '--no-same-permissions',
        '--no-same-owner',
        '-m',
      ],
      // COPYFILE_DISABLE silences macOS BSD tar's `._*` resource-fork stubs.
      { ...process.env, COPYFILE_DISABLE: '1' },
    );
    if (packed.exitCode !== 0) {
      throw new Error(`tar pack failed: ${String(packed.stderr).slice(0, 300)}`);
    }
    if (extract.exitCode !== 0) {
      throw new Error(`tar extract failed: ${String(extract.stderr).slice(0, 300)}`);
    }
    if (renameNeeded) {
      const mv = await execa(
        'docker',
        ['exec', '--user', '0:0', container, 'mv', '-f', `${parentDir}/${fileBase}`, boxDest],
        { reject: false },
      );
      if (mv.exitCode !== 0) {
        throw new Error(`rename to ${boxDest} failed: ${String(mv.stderr).slice(0, 300)}`);
      }
    }
  } else {
    // Tar the directory contents (cd in + tar .) so they extract at the
    // dest without a duplicated basename layer. --no-same-permissions /
    // --no-same-owner so macOS attrs don't leak into the linux box.
    // Stream the tarball straight into the box (see streamTarPipe — a buffered
    // round-trip hits execa's 100 MB maxBuffer and silently fails on any
    // sizable carry source). `exclude` drops heavy/regenerable subtrees.
    const excludeArgs = exclude.map((p) => `--exclude=${p}`);
    const [packed, extract] = await streamTarPipe(
      'tar',
      ['-C', entry.absSrc, '-cf', '-', ...excludeArgs, '.'],
      'docker',
      [
        'exec',
        '-i',
        '--user',
        '0:0',
        container,
        'tar',
        '-xf',
        '-',
        '-C',
        boxDest,
        '--no-same-permissions',
        '--no-same-owner',
        '-m',
      ],
      // COPYFILE_DISABLE silences macOS BSD tar's `._*` resource-fork stubs.
      { ...process.env, COPYFILE_DISABLE: '1' },
    );
    if (packed.exitCode !== 0) {
      throw new Error(`tar pack failed: ${String(packed.stderr).slice(0, 300)}`);
    }
    if (extract.exitCode !== 0) {
      throw new Error(`tar extract failed: ${String(extract.stderr).slice(0, 300)}`);
    }
  }

  if (mode) {
    const chmod = await execa(
      'docker',
      ['exec', '--user', '0:0', container, 'chmod', '-R', mode, boxDest],
      { reject: false },
    );
    if (chmod.exitCode !== 0) {
      throw new Error(`chmod failed: ${String(chmod.stderr).slice(0, 300)}`);
    }
  }

  // Always chown explicitly so the result is predictable across providers.
  // Default targets the box user via `--reference=/home/vscode` (uid 1000 here,
  // but the plan is shared with providers where it isn't); `user: 0` lands
  // explicit root:root. (The explicit chown matters for docker regardless —
  // without it the host's macOS uid/gid leaks through into the container.)
  const chown = await execa(
    'docker',
    ['exec', '--user', '0:0', container, 'chown', '-R', ...chownArgs, boxDest],
    { reject: false },
  );
  if (chown.exitCode !== 0) {
    throw new Error(`chown failed: ${String(chown.stderr).slice(0, 300)}`);
  }

  // Parent-chain chown: `mkdir -p` above ran as root, so any new dirs
  // between $HOME and dirname(boxDest) are root-owned even though the
  // leaf is now uid-owned. Walk back up to $HOME (exclusive) and chown
  // each. Only walk when dest is under $HOME — for destinations like
  // /etc/* or /opt/*, leave system parents alone.
  if (parentChainNeeded) {
    const safeDest = boxDest.replace(/'/g, `'\\''`);
    const script =
      `set -e; parent="$(dirname '${safeDest}')"; ` +
      `while [ "$parent" != "${BOX_HOME}" ] && [ "$parent" != "/" ]; do ` +
      `chown ${chownArgs.join(' ')} "$parent"; ` +
      `parent="$(dirname "$parent")"; ` +
      `done`;
    const chownParents = await execa(
      'docker',
      ['exec', '--user', '0:0', container, 'bash', '-c', script],
      { reject: false },
    );
    if (chownParents.exitCode !== 0) {
      throw new Error(`chown parents failed: ${String(chownParents.stderr).slice(0, 300)}`);
    }
  }
  return 'copied';
}

/** Whether `path` is a mount point in the container (field 5 of mountinfo). */
async function isMountPoint(container: string, path: string): Promise<boolean> {
  const r = await execa(
    'docker',
    [
      'exec',
      container,
      'awk',
      '-v',
      `p=${path}`,
      '$5 == p { found = 1 } END { exit !found }',
      '/proc/self/mountinfo',
    ],
    { reject: false },
  );
  return r.exitCode === 0;
}
