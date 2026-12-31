import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';
import { agentSettingsFor } from '@agentbox/config';
import type { AgentSettings, LoopbackEndpoint } from '@agentbox/core';
import {
  ACCOUNT_NAME_INFIX,
  DOCKER_HOST_ALIAS,
  findAccount,
  sharedProjectsVolume,
  LIVE_DATABASE_EXCLUDES,
  requireAgentCredential,
} from '@agentbox/core';
import {
  agentTuiEnv,
  ensureAgentInstalled,
  AgentInstallError,
  accountEnvClears,
  applyAccountEnv,
  decodePastedSecret,
  NO_ACCOUNT_ENV,
  readAccounts,
  readAccountSecret,
  resolveAgentSpec,
  type AccountEnvPolicy,
} from '@agentbox/sandbox-core';
import { hubSecretsOnHost, accountStateJqDelete } from './hooks-filter.js';
import { referencedPluginVersionKeys } from '@agentbox/sandbox-core';
import { maybeFilterTo } from './claude-json-filter.js';
import { defaultBoxClaudeJson } from './claude-json-defaults.js';
export type { PullClaudeResult } from '@agentbox/sandbox-core';
import {
  detectEngine,
  hostRsyncStep,
  orbstackVolumePath,
  boxAccountForContainer,
  sessionAccountPolicy,
  withSessionLlmProxy,
  localDockerRun,
  protectVolumeCredential,
  type DockerRun,
} from '@agentbox/sandbox-docker';
import { encodeClaudeProjectsKey } from '@agentbox/sandbox-core';
// The host-side unsyncable-symlink pre-scan moved to the shared sync layer
// (also used by the ~/.agents skills seed); re-exported for existing importers
// (the find-unsyncable-symlinks test) and used internally by the claude stage.
import { findUnsyncableSymlinks } from '@agentbox/sandbox-core';
import {
  buildTermSafeTmuxExec,
  buildTmuxSessionArgs,
  dockerEnvByName,
  CONTAINER_USER,
  ensureVolume,
  volumeExists,
  createDockerSyncTransport,
} from '@agentbox/sandbox-docker';
import type { AgentMode } from '@agentbox/core';
export { findUnsyncableSymlinks };

/**
 * The shared claude-config volume, FROM THE REGISTRY.
 *
 * It was a second copy of `spec.dockerVolume` — the same string written in
 * two places, which is how a fourth agent ends up half-wired. Derived now, so
 * there is one source and no drift test is needed to keep them equal.
 */
export const SHARED_CLAUDE_VOLUME = resolveAgentSpec('claude').dockerVolume;
export const DEFAULT_CLAUDE_SESSION = 'claude';
const CONTAINER_CLAUDE_DIR = '/home/vscode/.claude';
/** Workspace is always mounted here inside the box, regardless of host path. */
const CONTAINER_WORKSPACE = '/workspace';
/**
 * Image-baked copy of the agentbox-setup skill (Dockerfile.box COPYs
 * `apps/cli/share/agentbox-setup/SKILL.md` here). We seed it into the
 * claude-config volume so `/agentbox-setup` is available *inside boxes only* —
 * it is intentionally never written to the host's ~/.claude.
 */
/** Destination skill file inside the claude-config volume (mounted at /dst). */

export interface ClaudeConfigSpec {
  /** Resolved Docker volume name mounted at /home/vscode/.claude. */
  volume: string;
}

export function resolveClaudeVolume(opts: { isolate: boolean; boxId: string }): ClaudeConfigSpec {
  if (opts.isolate) {
    return { volume: `${SHARED_CLAUDE_VOLUME}-${opts.boxId}` };
  }
  return { volume: SHARED_CLAUDE_VOLUME };
}

export interface EnsureClaudeVolumeOptions {
  /**
   * When true and the host's ~/.claude exists, rsync host -> volume on every call.
   * Sync is additive: files present on host overwrite same-named files in the
   * volume; box-only files (e.g. `projects/<hash>/*.jsonl` session history written
   * inside earlier boxes) are preserved.
   */
  syncFromHost: boolean;
  /** Image used by the throwaway sync helper container; we use the box image to avoid extra pulls. */
  image: string;
  /**
   * Host-absolute path of the workspace being bound to /workspace inside the
   * box. When provided, the synced `_claude.json` gets `projects[<hostWorkspace>]`
   * duplicated to `projects['/workspace']` so project-scoped MCP servers,
   * trust state, and history match what the host has for this project.
   */
  hostWorkspace?: string;
  /**
   * A NAMED LLM account's volume (docs/llm-accounts-plan.md). The host's
   * `.credentials.json` is not copied (it is the owner's real login) and the
   * `_claude.json` seed drops the host's account state (`stripAccountState`).
   */
  account?: string;
}

export interface EnsureClaudeVolumeResult {
  /** True only the very first time the volume is created (on this host). */
  created: boolean;
  /** True when the rsync helper actually ran (syncFromHost was true AND host ~/.claude existed). */
  synced: boolean;
  /**
   * True when the host had no `~/.claude` and the volume got the pre-onboarded
   * default `_claude.json` ({@link defaultBoxClaudeJson}).
   */
  onboardingSeeded?: boolean;
  /**
   * True when an existing `_claude.json` in the volume lacked
   * `hasCompletedOnboarding` and got it set (host had no `~/.claude`).
   */
  onboardingPatched?: boolean;
  /**
   * Number of hook entries dropped during sync because their `command` pointed
   * at a host path (under `$HOME/`) that wouldn't exist inside the container.
   * 0 when nothing was filtered or no sync ran.
   */
  filteredHookCount?: number;
  /**
   * True when the synced `_claude.json` had its install-method fields
   * (installMethod / autoUpdates / autoUpdatesProtectedForNative) coerced
   * to match the box's native install. False when they already matched.
   */
  installMethodFixed?: boolean;
  /**
   * True when `projects[<hostWorkspace>]` was duplicated to
   * `projects['/workspace']` in the synced `_claude.json` so the in-box claude
   * sees the host's project-scoped state (mcpServers, history, …).
   */
  aliasedProjectKey?: boolean;
  /**
   * True when `projects['/workspace'].hasTrustDialogAccepted` was set to `true`
   * in the synced `_claude.json` (it wasn't already). Pre-trusting the box's
   * workspace skips the trust dialog and avoids the Claude Code untrusted-
   * workspace `400 role 'system'` bug.
   */
  workspaceTrusted?: boolean;
  /** Host-loopback `settings.json` `env.*_BASE_URL` values rewritten to `host.docker.internal` (#403). */
  loopbackEndpoints?: LoopbackEndpoint[];
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the claude-config volume already holds a `_claude.json` at its
 * root. Claude Code treats `~/.claude.json` as its own mutable runtime/auth
 * state (`oauthAccount`, `userID`, onboarding flags, ...). Once the volume has
 * one — written by an earlier box session or the throwaway `claude auth login`
 * container — overwriting it with the host's copy clobbers that state, and the
 * box's first API request then fails with `400 "system" role is not supported`.
 * Callers use this to keep `_claude.json` write-once.
 */
async function volumeHasClaudeJson(volume: string, image: string): Promise<boolean> {
  const res = await execa(
    'docker',
    ['run', '--rm', '-v', `${volume}:/dst`, image, 'sh', '-c', 'test -e /dst/_claude.json'],
    { reject: false },
  );
  return res.exitCode === 0;
}

/**
 * Shell step for a volume helper (volume at `/dst`, running as root): set
 * `hasCompletedOnboarding: true` in an existing `_claude.json` that lacks it,
 * leaving every other key alone. A merge, not a rewrite, so it doesn't break
 * the write-once rule (see {@link volumeHasClaudeJson}). It repairs volumes a
 * box already wrote while stuck on the first-run theme picker, and host
 * `~/.claude.json` files that never finished onboarding. Prints `patched` when
 * it changed the file. Unparseable JSON is left as is.
 */
const ENSURE_ONBOARDED_STEP =
  'f=/dst/_claude.json; ' +
  'if [ -f "$f" ] && ! jq -e ".hasCompletedOnboarding == true" "$f" >/dev/null 2>&1; then ' +
  't=$(mktemp /dst/.claude-json.XXXXXX) && jq ".hasCompletedOnboarding = true" "$f" > "$t" && ' +
  'chown 1000:1000 "$t" && mv "$t" "$f" && echo patched; rm -f "$t"; fi';

async function parsesAsJson(path: string): Promise<boolean> {
  try {
    JSON.parse(await readFile(path, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * One-time scrub of a volume whose `_claude.json` was seeded before boxes
 * stopped receiving the host's MCP servers (docs/mcp-servers-plan.md,
 * Phase 1): drop every `mcpServers` entry but ctl's own (`agentbox`,
 * `servers`), at user scope and under each project. Seeding is write-once, so
 * without this an old volume kept the host's servers and their keys. A marker
 * makes it run once, so a server someone adds inside a box later stays.
 * Unparseable JSON is left as is.
 */
export const STRIP_HOST_MCP_STEP =
  'f=/dst/_claude.json; m=/dst/.agentbox-mcp-scrubbed-v1; ' +
  'if [ -f "$f" ] && [ ! -e "$m" ]; then ' +
  "t=$(mktemp /dst/.claude-json.XXXXXX) && jq '" +
  'def keep: with_entries(select(.key == "agentbox" or .key == "servers")); ' +
  'if (.mcpServers | type) == "object" then .mcpServers |= keep else . end | ' +
  'if (.projects | type) == "object" then .projects |= map_values(if type == "object" then del(.mcpServers) else . end) else . end' +
  '\' "$f" > "$t" && chown 1000:1000 "$t" && mv "$t" "$f" && touch "$m" && echo mcp-scrubbed; rm -f "$t"; fi';

/**
 * For a host with no `~/.claude`: make sure the volume's `_claude.json` is
 * pre-onboarded. With none there, write {@link defaultBoxClaudeJson} with a
 * hard link (`ln` fails if the file exists, so a concurrent writer is never
 * replaced); with one there, only {@link ENSURE_ONBOARDED_STEP} runs.
 */
export async function seedDefaultClaudeJson(
  volume: string,
  image: string,
  run: DockerRun = localDockerRun,
): Promise<'seeded' | 'patched' | 'unchanged'> {
  const json = JSON.stringify(defaultBoxClaudeJson(CONTAINER_WORKSPACE), null, 2);
  const res = await run(
    [
      'run',
      '--rm',
      '-i',
      '--user',
      '0',
      '-v',
      `${volume}:/dst`,
      image,
      'sh',
      '-c',
      'chown 1000:1000 /dst; ' +
        'if [ ! -e /dst/_claude.json ]; then ' +
        't=$(mktemp /dst/.claude-json.XXXXXX) && cat > "$t" && chown 1000:1000 "$t" && ' +
        'ln "$t" /dst/_claude.json 2>/dev/null && echo seeded; rm -f "$t"; fi; ' +
        ENSURE_ONBOARDED_STEP,
    ],
    { input: json },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `seeding the default _claude.json into ${volume} failed (exit ${String(res.exitCode)}): ${res.stderr}`,
    );
  }
  const out = res.stdout;
  return out.includes('seeded') ? 'seeded' : out.includes('patched') ? 'patched' : 'unchanged';
}

/**
 * Ensure the named volume exists, then (when {@link EnsureClaudeVolumeOptions.syncFromHost}
 * is true and the host has a `~/.claude` directory) rsync host -> volume via a throwaway
 * helper container. The host is treated as the authoritative source for config:
 * settings, auth token, skills, plugins, and MCP entries on the host overwrite the
 * same-named files in the volume on every call. Files that only exist in the volume
 * (in-box session history under `projects/`, statsig cache, etc.) are preserved —
 * rsync runs without `--delete`.
 *
 * Caveat: if another box is currently running with the same shared volume mounted,
 * the rsync can change config files under it mid-session. We accept this as part of
 * "host is authoritative" — per-box state under `projects/` is untouched, so the
 * effect is limited to overlapping config files (rare to be edited live).
 *
 * Returns `created: true` only on the very first run for this volume; `synced: true`
 * whenever the rsync actually executed.
 */
export async function ensureClaudeVolume(
  spec: ClaudeConfigSpec,
  opts: EnsureClaudeVolumeOptions,
): Promise<EnsureClaudeVolumeResult> {
  const result = await ensureClaudeVolumeSeeded(spec, opts);
  if (usesSharedProjects(spec.volume)) await migrateProjectsToShared(spec.volume, opts.image);
  return result;
}

/** The volume every account's boxes keep `~/.claude/projects` (sessions) in. */
export const CLAUDE_PROJECTS_VOLUME = sharedProjectsVolume(SHARED_CLAUDE_VOLUME);

/**
 * Whether a box on `volume` mounts {@link CLAUDE_PROJECTS_VOLUME} over its
 * `~/.claude/projects`: the shared default volume and every named account's,
 * so `claude --resume` finds a session started on another account. An
 * `--isolate-claude-config` box keeps its own, which is the point of it.
 */
export function usesSharedProjects(volume: string): boolean {
  return (
    volume === SHARED_CLAUDE_VOLUME ||
    volume.startsWith(`${SHARED_CLAUDE_VOLUME}${ACCOUNT_NAME_INFIX}`)
  );
}

/**
 * Copy the sessions a config volume holds in its own `projects/` into
 * {@link CLAUDE_PROJECTS_VOLUME}, on EVERY create rather than once: a box
 * created before the shared volume existed still mounts only the config volume
 * and keeps writing (and appending to) its own `projects/` until it is
 * recreated, and those sessions must keep reaching `--resume`.
 *
 * `rsync --update`: a missing file is copied, a file newer at the source (an
 * appended transcript) replaces the shared copy, and a shared copy that is
 * newer (a session continued in a new box) is never overwritten. rsync writes
 * each file to a temp name and renames it, so an interrupted copy leaves no
 * partial transcript behind. The old dir is left in place (a rollback finds
 * it). The volume is handed to the box user every time, since docker creates a
 * missing one root-owned. A failure throws: the box would mount a volume claude
 * cannot write.
 */
export async function migrateProjectsToShared(volume: string, image: string): Promise<void> {
  const script =
    'if [ -d /src/projects ]; then ' +
    // Not `memory/`: the host memory rekey writes the shared volume's own, and
    // a config volume's is a stale copy of some other repo's (one key for all).
    "rsync -a --update --chown=1000:1000 --exclude='/*/memory/' /src/projects/ /dst/ || exit 1; fi; " +
    'chown 1000:1000 /dst';
  const res = await execa(
    'docker',
    [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${volume}:/src:ro`,
      '-v',
      `${CLAUDE_PROJECTS_VOLUME}:/dst`,
      image,
      'sh',
      '-c',
      script,
    ],
    { reject: false },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `preparing ${CLAUDE_PROJECTS_VOLUME} from ${volume} failed: ${
        String(res.stderr ?? '')
          .trim()
          .slice(-300) || `exit ${String(res.exitCode)}`
      }`,
    );
  }
}

async function ensureClaudeVolumeSeeded(
  spec: ClaudeConfigSpec,
  opts: EnsureClaudeVolumeOptions,
): Promise<EnsureClaudeVolumeResult> {
  const existed = await volumeExists(spec.volume);
  await ensureVolume(spec.volume);
  const created = !existed;

  if (!opts.syncFromHost) return { created, synced: false };

  const hostClaude = join(homedir(), '.claude');
  if (!(await pathExists(hostClaude))) {
    // Nothing to sync, but claude must still not boot into its first-run
    // theme picker (an `-i` turn would never start). Credentials keep coming
    // from their own paths; this only seeds the onboarding state, write-once.
    const seeded = await seedDefaultClaudeJson(spec.volume, opts.image);
    return {
      created,
      synced: false,
      onboardingSeeded: seeded === 'seeded',
      onboardingPatched: seeded === 'patched',
    };
  }

  // rsync (not cp -a) so repeat syncs skip unchanged files. rsync is installed in
  // the box image (Dockerfile.box). Trailing slash on /src-claude/ means
  // "contents of src", matching the original cp -a /src/. /dst/ semantics.
  // We run as root (--user 0) because the volume's existing content may be a
  // mix of UIDs (host's macOS UID for files copied from ~/.claude, plus
  // vscode's UID 1000 for anything claude wrote inside a box); only root can
  // rewrite arbitrary ownership. The post-chown brings everything back to
  // UID 1000 so the in-box vscode user can read/write.
  //
  // We also pull in ~/.claude.json (the *file* at home root that Claude Code
  // uses for global state: hasCompletedOnboarding, anonymousId, oauthAccount,
  // plugin caches). It's not inside ~/.claude, so we bind-mount it separately
  // (when present) and copy it into the volume as _claude.json. A symlink
  // baked into the image (/home/vscode/.claude.json -> .../_claude.json)
  // makes it reachable from the path claude expects.
  const hostClaudeJson = join(homedir(), '.claude.json');
  const hasJson = await pathExists(hostClaudeJson);
  // `_claude.json` is write-once in the volume. The first writer wins — the
  // throwaway `claude auth login` container (seeded just before it via this
  // same function), or an earlier box session. Re-copying the host's
  // ~/.claude.json on every create/start would clobber Claude's own
  // `oauthAccount` and break the box's first request (see volumeHasClaudeJson).
  const seedClaudeJson = !(await volumeHasClaudeJson(spec.volume, opts.image));
  const hostHome = homedir();
  // Claude Code's user-skills convention: ~/.claude/skills/<name> is a
  // RELATIVE symlink to ../../.agents/skills/<name>. From /src-claude/skills/
  // inside the helper that resolves to /.agents/skills/<name>. Bind-mount the
  // host's ~/.agents at /.agents so --copy-unsafe-links can dereference each
  // symlink into a real directory in /dst. Without this, rsync errors with
  // "symlink has no referent" and the whole sync aborts.
  const hostAgents = join(homedir(), '.agents');
  const hasAgents = await pathExists(hostAgents);
  const args: string[] = [
    'run',
    '--rm',
    '--user',
    '0',
    // HOST_HOME used inside the shell script to rewrite host-absolute
    // installPath values in plugins/installed_plugins.json.
    '-e',
    `HOST_HOME=${hostHome}`,
    '-v',
    `${spec.volume}:/dst`,
    '-v',
    `${hostClaude}:/src-claude:ro`,
  ];
  if (hasJson && seedClaudeJson) args.push('-v', `${hostClaudeJson}:/src-claude-json:ro`);
  if (hasAgents) args.push('-v', `${hostAgents}:/.agents:ro`);

  // Pre-filter host-path hooks. Hook commands whose path is under the user's
  // host home (e.g. `/Users/marco/.config/iterm2/cc-status`) won't exist
  // inside the Linux container, and Claude logs a noisy
  // `SessionStart:startup hook error /bin/sh: …: not found` every time. We
  // build a small tempdir with filtered copies of `settings.json` /
  // `.claude.json`, mount it as `/src-filter`, and let the helper container
  // overlay it on top of what rsync brought in. The host files are never
  // touched.
  const filterDir = await mkdtemp(join(tmpdir(), 'agentbox-claude-filter-'));
  let filteredHookCount = 0;
  let installMethodFixed = false;
  let aliasedProjectKey = false;
  let workspaceTrusted = false;
  let accountStateStripped = false;
  let mcpServersStripped = false;
  let loopbackEndpoints: LoopbackEndpoint[] = [];
  try {
    const settingsResult = await maybeFilterTo(
      join(hostClaude, 'settings.json'),
      join(filterDir, 'settings.json'),
      hostHome,
      {
        loopback: { host: DOCKER_HOST_ALIAS, source: '~/.claude/settings.json' },
        // The owner's auth must not ride the host's settings into a named
        // account's volume: `env.ANTHROPIC_API_KEY` there wins in `-p` mode.
        stripAuthSettings: opts.account !== undefined,
      },
    );
    filteredHookCount += settingsResult.removedHooks;
    loopbackEndpoints = settingsResult.loopbackEndpoints;
    // Counts as an overlay change so the stripped settings are what is copied.
    if (settingsResult.accountStateStripped) accountStateStripped = true;
    if (!seedClaudeJson) {
      // The volume already has a `_claude.json`; write-once leaves it intact
      // (see seedClaudeJson). No host overlay is generated for it — the
      // settings.json filtering above still applies.
    } else if (hasJson && !(await parsesAsJson(hostClaudeJson))) {
      // Unparseable: nothing in it can be checked (its MCP servers and keys
      // included), so the raw file is never copied. Claude could not read it
      // either; the box gets the pre-onboarded default.
      await writeFile(
        join(filterDir, '_claude.json'),
        JSON.stringify(defaultBoxClaudeJson(CONTAINER_WORKSPACE), null, 2),
      );
      installMethodFixed = true;
      workspaceTrusted = true;
    } else if (hasJson) {
      const jsonResult = await maybeFilterTo(
        hostClaudeJson,
        join(filterDir, '_claude.json'),
        hostHome,
        {
          setInstallMethodNative: true,
          aliasProject: opts.hostWorkspace
            ? { from: opts.hostWorkspace, to: CONTAINER_WORKSPACE }
            : undefined,
          trustWorkspacePath: CONTAINER_WORKSPACE,
          stripAccountState: opts.account !== undefined,
          stripHubMcp: hubSecretsOnHost(hostHome),
        },
      );
      filteredHookCount += jsonResult.removedHooks;
      if (jsonResult.accountStateStripped) accountStateStripped = true;
      mcpServersStripped = jsonResult.mcpServersStripped;
      installMethodFixed = jsonResult.installMethodFixed;
      aliasedProjectKey = jsonResult.aliasedProjectKey;
      workspaceTrusted = jsonResult.workspaceTrusted;
    } else {
      // Host has no ~/.claude.json: the same pre-onboarded default the cloud
      // path writes.
      await writeFile(
        join(filterDir, '_claude.json'),
        JSON.stringify(defaultBoxClaudeJson(CONTAINER_WORKSPACE), null, 2),
      );
      installMethodFixed = true;
      workspaceTrusted = true;
    }
    if (
      filteredHookCount > 0 ||
      installMethodFixed ||
      aliasedProjectKey ||
      workspaceTrusted ||
      accountStateStripped ||
      mcpServersStripped ||
      loopbackEndpoints.length > 0
    ) {
      args.push('-v', `${filterDir}:/src-filter:ro`);
    }
    // Pre-scan for symlinks the in-container rsync can't dereference. With
    // --copy-unsafe-links rsync errors out and exits 23 when an unsafe
    // symlink's referent is missing inside the box — either broken on the host
    // (`~/.claude/debug/latest` points at a reaped debug file) or valid on the
    // host but pointing outside the mounted trees (`~/.claude` + `~/.agents`),
    // e.g. a dev's skills symlinked into an agentbox source checkout. We can't
    // predict every case, so we walk once and tell rsync to skip those entries.
    const reachableRoots = hasAgents ? [hostClaude, hostAgents] : [hostClaude];
    const brokenSymlinks = await findUnsyncableSymlinks(hostClaude, reachableRoots);
    // Exclude the host-keyed `projects/` tree: its dir name encodes the host
    // cwd, but the in-box claude (cwd /workspace) reads the `-workspace` key,
    // so a verbatim copy never lines up and just leaks host paths into the
    // volume. We re-add only the current project's memory below, rekeyed to
    // -workspace. (Box-written -workspace sessions stay put — rsync has no
    // --delete; session-teleport still uploads its single jsonl directly.)
    // Deliberately NOT the registry's full list: claude's spec excludes are
    // snapshot-direction hygiene and include ~20 entries this volume genuinely
    // wants (`.credentials.json` above all — on docker the volume IS the login
    // store). Converging them needs an entry-by-entry decision and a live login
    // smoke; see docs/agents.md. The live-database deny is safe to apply now and
    // costs nothing: claude stores no databases today.
    const rsyncExcludes = [
      '--exclude=node_modules',
      '--exclude=/projects',
      ...LIVE_DATABASE_EXCLUDES.map((p) => `--exclude=${p}`),
    ];
    for (const rel of brokenSymlinks) rsyncExcludes.push(`--exclude=/${rel}`);
    // The host's login belongs to the owner's default account, never a named one.
    if (opts.account !== undefined) {
      rsyncExcludes.push(
        `--exclude=/${requireAgentCredential(resolveAgentSpec('claude')).boxRelPath}`,
      );
    }
    const rsyncFlags = `--copy-unsafe-links ${rsyncExcludes.join(' ')}`;
    // Rekey the host project's memory/ -> /dst/projects/-workspace/memory.
    // Only boxes from images baked before Phase 4 of docs/agent-history-plan.md
    // read this dir: newer ones write memory to a per-box dir
    // (`autoMemoryDirectory`) that ctl seeds from the hub. Drop this once those
    // images are gone (backlog).
    // The key is [A-Za-z0-9-] only (encodeClaudeProjectsKey), so it's shell-safe
    // to interpolate. Empty snippet when no workspace or the helper finds no
    // host memory dir (the `[ -d ... ]` guard).
    // A volume whose `projects/` the shared projects volume hides gets it in
    // the shared volume instead (mounted at /dst-projects), where its boxes read.
    const memoryKey = opts.hostWorkspace ? encodeClaudeProjectsKey(opts.hostWorkspace) : null;
    const sharedProjects = usesSharedProjects(spec.volume);
    const projectsRoot = sharedProjects ? '/dst-projects' : '/dst/projects';
    if (memoryKey && sharedProjects) args.push('-v', `${CLAUDE_PROJECTS_VOLUME}:/dst-projects`);
    const memoryRekeyStep = memoryKey
      ? ` && { [ -d "/src-claude/projects/${memoryKey}/memory" ] && ` +
        `mkdir -p ${projectsRoot}/-workspace && ` +
        `rm -rf ${projectsRoot}/-workspace/memory && ` +
        `cp -a "/src-claude/projects/${memoryKey}/memory" ${projectsRoot}/-workspace/memory && ` +
        `chown -R 1000:1000 ${projectsRoot}/-workspace; true; }`
      : '';
    args.push(
      opts.image,
      'sh',
      '-c',
      // Each step in its own brace group so a missing optional file (no
      // .claude.json on host, no filtered overlays) doesn't short-circuit the
      // final chown.
      //
      // --copy-unsafe-links: dereference symlinks pointing OUTSIDE
      //   /src-claude (e.g. ~/.claude/skills/* -> ../../.agents/skills/*),
      //   so user skills materialize as real directories inside the volume
      //   without needing to also bind-mount ~/.agents.
      // --exclude=node_modules: skip every node_modules directory anywhere
      //   in the tree. Plugin caches (plugins/cache/<m>/<p>/<v>/node_modules)
      //   ship host-platform-specific binaries (darwin-arm64 fsevents,
      //   esbuild, rollup, sharp) that are useless on linux/amd64. The
      //   plugin source still lands; node_modules is rebuilt lazily inside
      //   the box on first claude session (see rebuildPluginNativeDeps).
      //
      // The top-level plugin registry JSONs (installed_plugins.json,
      // known_marketplaces.json) carry host-absolute `installPath` /
      // `installLocation` values; without rewriting, claude resolves them
      // to `/Users/<you>/...` (or, when claude detects the missing path,
      // falls back to a slug derived from `source.repo` like
      // `microsoft-playwright-cli` — neither exists in the box, and the
      // marketplace fails to load, which masquerades as "plugin not
      // found in marketplace"). One sweep over every JSON directly under
      // /dst/plugins/ catches both files (and any future registry).
      // One-shot migration for volumes that were populated before
      // --exclude=node_modules existed. Without it, the volume keeps
      // host-darwin node_modules forever (rsync without --delete won't
      // remove them). The `.agentbox-cleaned-nm-v1` sentinel makes the wipe
      // a no-op after the first run; rebuildPluginNativeDeps repopulates
      // linux/amd64 node_modules on the next `agentbox claude`.
      '{ [ ! -f /dst/.agentbox-cleaned-nm-v1 ] && ' +
        'find /dst -name node_modules -type d -prune -exec rm -rf {} + && ' +
        'touch /dst/.agentbox-cleaned-nm-v1; true; }' +
        ` && ${hostRsyncStep(`${rsyncFlags} /src-claude/ /dst/`)}` +
        ' && { [ -f /src-claude-json ] && cp -a /src-claude-json /dst/_claude.json; true; }' +
        ' && { [ -f /src-filter/settings.json ] && cp -a /src-filter/settings.json /dst/settings.json; true; }' +
        ' && { [ -f /src-filter/_claude.json ] && cp -a /src-filter/_claude.json /dst/_claude.json; true; }' +
        ' && { [ -d /dst/plugins ] && [ -n "$HOST_HOME" ] && ' +
        'find /dst/plugins -maxdepth 1 -type f -name "*.json" ' +
        '-exec sed -i "s|$HOST_HOME/.claude/plugins/|/home/vscode/.claude/plugins/|g" {} +; true; }' +
        memoryRekeyStep +
        // After every copy: whatever `_claude.json` the volume ends up with
        // (host file, earlier box's, default) must not boot claude into the
        // theme picker. Its output goes to stderr so stdout stays clean.
        ` && { ${ENSURE_ONBOARDED_STEP}; } >&2` +
        ` && { ${STRIP_HOST_MCP_STEP}; } >&2` +
        ' && chown -R 1000:1000 /dst',
    );
    await execa('docker', args);
  } finally {
    await rm(filterDir, { recursive: true, force: true });
  }

  return {
    created,
    synced: true,
    filteredHookCount,
    installMethodFixed,
    aliasedProjectKey,
    workspaceTrusted,
    loopbackEndpoints,
  };
}

/**
 * Read a JSON file, run it through {@link filterHostHooks}, (when opted in)
 * {@link setInstallMethodNative}, {@link addProjectAlias}, and
 * {@link trustWorkspace}, and write the result to `dest` ONLY when at least
 * one change was made. Tolerant of missing or garbage JSON — silently returns
 * zero changes in those cases (sync proceeds with the raw rsync'd file).
 */
export interface ClaudeMountResult {
  /** Docker -v spec strings to append to runBox(extraVolumes). */
  extraVolumes: string[];
  /** Env vars to forward into the container; only includes keys that were set + non-empty on the host. */
  env: Record<string, string>;
  volumeName: string;
}

// Forwarded from the host's `process.env` into the box at `docker run -e` time
// (and re-forwarded by `startClaudeSession` at `docker exec -e` time, so a
// later `agentbox claude start <existing-box>` picks up the host's current
// session env even when the container was created from a different shell).
//
// CLAUDE_EFFORT / ANTHROPIC_MODEL: Claude Code stores the user's model
// selection (Opus/Sonnet/Haiku via /model or --effort) only in the parent
// claude's process env — not in `~/.claude.json` or `~/.claude/settings.json`.
// When the user invokes `agentbox claude` from inside their host claude
// session, that env IS present in the calling shell; forwarding it is the
// only way the in-box claude inherits the same model default.
export const CLAUDE_FORWARDED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_EFFORT',
  'ANTHROPIC_MODEL',
] as const;
// Internal alias kept so existing usages in this file stay terse.
const FORWARDED_ENV_KEYS = CLAUDE_FORWARDED_ENV_KEYS;

export function buildClaudeMounts(
  spec: ClaudeConfigSpec,
  hostEnv: NodeJS.ProcessEnv,
): ClaudeMountResult {
  const env: Record<string, string> = {};
  for (const k of FORWARDED_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  return {
    extraVolumes: [
      `${spec.volume}:${CONTAINER_CLAUDE_DIR}`,
      ...(usesSharedProjects(spec.volume)
        ? [`${CLAUDE_PROJECTS_VOLUME}:${CONTAINER_CLAUDE_DIR}/projects`]
        : []),
    ],
    env,
    volumeName: spec.volume,
  };
}

export interface RebuildPluginNativeDepsResult {
  /** Plugin cache directories whose node_modules was (re)installed during this call. */
  rebuilt: string[];
  /** Plugin cache directories where install failed; non-fatal, claude often still loads. */
  failed: Array<{ dir: string; stderr: string }>;
  /**
   * Stale plugin-version cache dirs (`<m>/<p>/<v>`, not referenced by
   * `installed_plugins.json`) whose `node_modules` was pruned during this call.
   */
  pruned: string[];
  /** Total bytes freed by {@link RebuildPluginNativeDepsResult.pruned}. */
  prunedBytes: number;
  /**
   * True when the in-box exec was skipped entirely because a host-side scan
   * proved every package.json-bearing plugin already carries its install
   * marker. Only possible when the volume is host-visible (OrbStack).
   */
  skipped: boolean;
}

/** Per-plugin sentinel written inside the cache dir after a successful install. */
const PLUGIN_INSTALLED_MARKER = '.agentbox-installed';

/**
 * Per-plugin sentinel written (mtime = failure time) when an install fails. A
 * plugin with a *recent* fail marker is skipped instead of retried on every
 * launch; once the marker ages past {@link PLUGIN_INSTALL_BACKOFF_MS} it's
 * retried. Cleared on a later success.
 */
const PLUGIN_FAILED_MARKER = '.agentbox-install-failed';

/** How long a failed plugin install is skipped before it's retried. */
const PLUGIN_INSTALL_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** Backoff window in whole minutes, for the in-box `find -mmin` recency test. */
const PLUGIN_INSTALL_BACKOFF_MIN = Math.round(PLUGIN_INSTALL_BACKOFF_MS / 60000);

/**
 * Persistent npm cache, kept inside the claude-config volume so a given
 * package@version is fetched from the registry once *globally* and reused by
 * every later box and plugin version. Shared across boxes with the default
 * shared volume; per-box only under `--isolate-claude-config`. Not named
 * `node_modules`, so the one-time node_modules cleanup migration leaves it
 * alone; the host->volume rsync is additive (won't delete it) and `pull claude`
 * only pulls skills/plugins/agents/commands (won't drag it to the host).
 */
const NPM_CACHE_DIR = '/home/vscode/.claude/.agentbox-npm-cache';

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

/** True when `p` exists and its mtime is within the install-backoff window. */
async function isRecentFailMarker(p: string): Promise<boolean> {
  try {
    const st = await stat(p);
    return Date.now() - st.mtimeMs < PLUGIN_INSTALL_BACKOFF_MS;
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read `installed_plugins.json` next to a plugin cache dir and reduce it to the
 * set of `<m>/<p>/<v>` version keys it actively references. Missing/unparseable
 * file -> empty set ("can't determine"), which callers treat as "apply no
 * reference-based filtering".
 */
async function readReferencedPluginKeys(installedPluginsJsonPath: string): Promise<Set<string>> {
  try {
    const raw = await readFile(installedPluginsJsonPath, 'utf8');
    return referencedPluginVersionKeys(JSON.parse(raw) as unknown);
  } catch {
    return new Set<string>();
  }
}

/**
 * Pure host-side scan of a plugin `cache/<m>/<p>/<v>/` tree. Returns true iff
 * at least one version dir has a `package.json`, no install marker, and no
 * *recent* failure marker — i.e. the in-box rebuild would actually do npm
 * work. A missing/empty cache root means nothing to do (false). Mirrors the
 * in-box script's accept/skip rules (`packages/sandbox-docker/src/claude.ts`
 * rebuild script) so the host pre-check and the container never disagree.
 *
 * When the sibling `installed_plugins.json` yields a non-empty referenced set,
 * unreferenced version dirs are ignored here exactly as the in-box loop skips
 * installing them (prevention) — a stale dir is never "rebuild work".
 */
export async function scanPluginCacheForRebuild(cacheRoot: string): Promise<boolean> {
  const referenced = await readReferencedPluginKeys(
    join(cacheRoot, '..', 'installed_plugins.json'),
  );
  let marketplaces;
  try {
    marketplaces = await readdir(cacheRoot, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const m of marketplaces) {
    if (!m.isDirectory()) continue;
    const mPath = join(cacheRoot, m.name);
    let plugins;
    try {
      plugins = await readdir(mPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const p of plugins) {
      if (!p.isDirectory()) continue;
      const pPath = join(mPath, p.name);
      let versions;
      try {
        versions = await readdir(pPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const v of versions) {
        if (!v.isDirectory()) continue;
        if (referenced.size > 0 && !referenced.has(`${m.name}/${p.name}/${v.name}`)) continue;
        const vPath = join(pPath, v.name);
        if (!(await isFile(join(vPath, 'package.json')))) continue;
        if (await isFile(join(vPath, PLUGIN_INSTALLED_MARKER))) continue;
        if (await isRecentFailMarker(join(vPath, PLUGIN_FAILED_MARKER))) continue;
        return true;
      }
    }
  }
  return false;
}

/**
 * Host-visible `plugins/cache` dir for a claude-config volume, or null when the
 * engine doesn't expose volume contents to the host (Docker Desktop / other).
 * Returns the cache path even if it doesn't exist yet — {@link
 * scanPluginCacheForRebuild} treats a missing cache as "nothing to do" — but
 * only once the volume itself is materialized on the host.
 */
async function resolveClaudeCacheLiveOnHost(volume: string): Promise<string | null> {
  if ((await detectEngine()) !== 'orbstack') return null;
  if (!(await isDir(orbstackVolumePath(volume)))) return null;
  return orbstackVolumePath(volume, 'plugins', 'cache');
}

/**
 * Walk `/home/vscode/.claude/plugins/cache/<m>/<p>/<v>/` inside the box and run
 * `npm install` (or `npm ci` when a lockfile is present) for any plugin that
 * ships a `package.json` but hasn't been installed yet. Marker-gated (not
 * node_modules — plugins with empty dep lists install cleanly without ever
 * creating a node_modules dir, so a dir check would loop forever).
 *
 * This exists because the host→volume rsync excludes `node_modules` (host
 * darwin-arm64 native binaries like fsevents.node / @esbuild/darwin-arm64
 * are useless on the linux/amd64 box). The first claude session in a fresh
 * box pays the install cost; subsequent attaches don't.
 *
 * Three things keep this fast: installs run **in parallel** (bounded), npm
 * shares a **persistent cache in the claude-config volume** ({@link
 * NPM_CACHE_DIR}) with `--prefer-offline` so a package@version is fetched once
 * globally, and a failed plugin records {@link PLUGIN_FAILED_MARKER} so it's
 * skipped (not retried) until {@link PLUGIN_INSTALL_BACKOFF_MS} elapses.
 *
 * Failures on individual plugins are reported but don't throw — most
 * plugins still load with a partial dependency graph, and we prefer
 * launching claude over blocking on a third-party plugin's install hiccup.
 *
 * When this pass runs at all (i.e. a plugin difference was detected, so a
 * rebuild is warranted) it also **prunes** stale plugin-version dirs: when
 * Claude updates a plugin it leaves the old `cache/<m>/<p>/<v>/` dir on disk,
 * and its ~hundreds-of-MB `node_modules` would otherwise live forever in the
 * shared claude-config volume. Any version dir not referenced by
 * `installed_plugins.json` has its `node_modules` (and our markers) removed,
 * and the install loop never (re)installs into an unreferenced dir.
 */
async function readBoxReferencedPluginKeys(container: string): Promise<Set<string>> {
  const res = await execa(
    'docker',
    [
      'exec',
      '--user',
      CONTAINER_USER,
      container,
      'cat',
      `${CONTAINER_CLAUDE_DIR}/plugins/installed_plugins.json`,
    ],
    { reject: false },
  );
  if (res.exitCode !== 0 || !res.stdout) return new Set<string>();
  try {
    return referencedPluginVersionKeys(JSON.parse(res.stdout) as unknown);
  } catch {
    return new Set<string>();
  }
}

export async function rebuildPluginNativeDeps(
  container: string,
  opts: {
    onProgress?: (line: string) => void;
    /**
     * The claude-config volume backing this box. When given and host-visible
     * (OrbStack), a pure-fs pre-scan skips the `docker exec` entirely if every
     * package.json plugin already has its install marker — the common case for
     * every box after the first global install.
     */
    volume?: string;
  } = {},
): Promise<RebuildPluginNativeDepsResult> {
  if (opts.volume) {
    const cacheRoot = await resolveClaudeCacheLiveOnHost(opts.volume);
    if (cacheRoot && !(await scanPluginCacheForRebuild(cacheRoot))) {
      return { rebuilt: [], failed: [], pruned: [], prunedBytes: 0, skipped: true };
    }
  }
  // Reference set from the box's installed_plugins.json: version dirs Claude no
  // longer points at are stale. An empty set (file missing / unparseable)
  // disables both prevention and the prune pass — the script then behaves
  // exactly as it did before this feature.
  const referenced = await readBoxReferencedPluginKeys(container);
  const refSetup =
    referenced.size > 0
      ? `cat <<'AGENTBOX_REF_EOF' > "$WORK/referenced"\n${[...referenced].sort().join('\n')}\nAGENTBOX_REF_EOF\n`
      : '';
  // The host parser below expects the REBUILD_START / REBUILD_OK /
  // REBUILD_FAIL..REBUILD_FAIL_END protocol (plus PRUNE_OK lines); parallel
  // jobs write per-dir result+stderr files and we replay them after `wait`.
  const script = `set -u
PLUGINS_DIR=/home/vscode/.claude/plugins/cache
MARKER=${PLUGIN_INSTALLED_MARKER}
FAILMARKER=${PLUGIN_FAILED_MARKER}
NPM_CACHE=${NPM_CACHE_DIR}
BACKOFF_MIN=${PLUGIN_INSTALL_BACKOFF_MIN}
MAX=4
[ -d "$PLUGINS_DIR" ] || exit 0
mkdir -p "$NPM_CACHE"
WORK=\$(mktemp -d)
${refSetup}relkey() { printf '%s' "\${1#$PLUGINS_DIR/}" | tr '/' '_'; }
# True when refs are unknown (no file) or $1 (<m>/<p>/<v>) is referenced.
is_referenced() {
  [ -s "$WORK/referenced" ] || return 0
  grep -Fxq "$1" "$WORK/referenced"
}
# Run one plugin's install. $1 is frozen by value at call time, so it's safe
# to read from the backgrounded subshell; the rest are set-once constants.
do_one() {
  d=\$1
  key=\$(relkey "$d")
  if (cd "$d" && \\
      if [ -f package-lock.json ]; then \\
        npm ci --no-audit --no-fund --silent --prefer-offline --cache "$NPM_CACHE"; \\
      else \\
        npm install --no-audit --no-fund --silent --no-package-lock --prefer-offline --cache "$NPM_CACHE"; \\
      fi) >"$WORK/$key.out" 2>"$WORK/$key.err"; then
    touch "$d/$MARKER"
    rm -f "$d/$FAILMARKER"
    printf 'OK\\n' > "$WORK/$key.res"
  else
    : > "$d/$FAILMARKER"
    printf 'FAIL\\n' > "$WORK/$key.res"
  fi
}
# Prune pass: every unreferenced (stale) version dir loses its node_modules and
# our markers. Only runs when installed_plugins.json gave us a reference set.
if [ -s "$WORK/referenced" ]; then
  for dir in "$PLUGINS_DIR"/*/*/*/; do
    [ -d "$dir" ] || continue
    rel=\${dir%/}; rel=\${rel#$PLUGINS_DIR/}
    grep -Fxq "$rel" "$WORK/referenced" && continue
    if [ -d "$dir/node_modules" ]; then
      bytes=\$(du -sb "$dir/node_modules" 2>/dev/null | cut -f1)
      [ -n "$bytes" ] || bytes=0
      rm -rf "$dir/node_modules" "$dir/$MARKER" "$dir/$FAILMARKER"
      echo "PRUNE_OK $rel $bytes"
    else
      rm -f "$dir/$MARKER" "$dir/$FAILMARKER"
    fi
  done
fi
n=0
for dir in "$PLUGINS_DIR"/*/*/*/; do
  [ -d "$dir" ] || continue
  [ -f "$dir/package.json" ] || continue
  rel=\${dir%/}; rel=\${rel#$PLUGINS_DIR/}
  is_referenced "$rel" || continue
  [ -f "$dir/$MARKER" ] && continue
  [ -n "\$(find "$dir" -maxdepth 1 -name "$FAILMARKER" -mmin -\$BACKOFF_MIN 2>/dev/null)" ] && continue
  echo "REBUILD_START \${dir#$PLUGINS_DIR/}"
  n=\$((n+1))
  printf '%s\\n' "$dir" >> "$WORK/dirs"
done
if [ "$n" -eq 0 ]; then rm -rf "$WORK"; exit 0; fi
running=0
while IFS= read -r dir; do
  do_one "$dir" &
  running=\$((running+1))
  if [ "$running" -ge "$MAX" ]; then wait; running=0; fi
done < "$WORK/dirs"
wait
while IFS= read -r dir; do
  key=\$(relkey "$dir")
  rel=\${dir#$PLUGINS_DIR/}
  [ -f "$WORK/$key.res" ] || continue
  read -r st < "$WORK/$key.res"
  if [ "$st" = OK ]; then
    echo "REBUILD_OK $rel"
  else
    echo "REBUILD_FAIL $rel"
    sed 's/^/  /' "$WORK/$key.err"
    echo "REBUILD_FAIL_END"
  fi
done < "$WORK/dirs"
rm -rf "$WORK"
`;
  const result = await execa(
    'docker',
    ['exec', '--user', CONTAINER_USER, container, 'sh', '-c', script],
    { reject: false },
  );
  const rebuilt: string[] = [];
  const failed: Array<{ dir: string; stderr: string }> = [];
  const pruned: string[] = [];
  let prunedBytes = 0;
  const lines = (result.stdout ?? '').split('\n');
  let collectingFail: { dir: string; stderr: string[] } | null = null;
  for (const line of lines) {
    if (collectingFail) {
      if (line === 'REBUILD_FAIL_END') {
        failed.push({ dir: collectingFail.dir, stderr: collectingFail.stderr.join('\n') });
        collectingFail = null;
      } else {
        collectingFail.stderr.push(line);
      }
      continue;
    }
    if (line.startsWith('REBUILD_START ')) {
      opts.onProgress?.(`rebuilding ${line.slice('REBUILD_START '.length)}`);
    } else if (line.startsWith('REBUILD_OK ')) {
      rebuilt.push(line.slice('REBUILD_OK '.length));
    } else if (line.startsWith('REBUILD_FAIL ')) {
      collectingFail = { dir: line.slice('REBUILD_FAIL '.length), stderr: [] };
    } else if (line.startsWith('PRUNE_OK ')) {
      // `PRUNE_OK <m>/<p>/<v> <bytes>` — bytes is the last space-delimited token.
      const rest = line.slice('PRUNE_OK '.length);
      const sp = rest.lastIndexOf(' ');
      if (sp > 0) {
        const dir = rest.slice(0, sp);
        const bytes = Number(rest.slice(sp + 1));
        pruned.push(dir);
        if (Number.isFinite(bytes)) prunedBytes += bytes;
        opts.onProgress?.(`pruning stale plugin cache ${dir}`);
      }
    }
  }
  return { rebuilt, failed, pruned, prunedBytes, skipped: false };
}

export class ClaudeSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeSessionError';
  }
}

export interface EnsureClaudeInstalledResult {
  /** True when claude was absent and we installed it just now. */
  installed: boolean;
}

/**
 * Ensure `claude` is on PATH in the box, installing it if absent.
 *
 * Claude used to be bake-only, so this had no counterpart to codex/opencode's
 * `ensure*Installed`. Once the base image stopped carrying agents, every agent
 * needs the on-demand path — including for a box launched for a different agent
 * that later switches to Claude.
 */
export async function ensureClaudeInstalled(
  container: string,
  opts: { onProgress?: (line: string) => void } = {},
): Promise<EnsureClaudeInstalledResult> {
  try {
    // The box's account decides which login an install seeds (never the
    // owner's default into a box on a named account).
    const account = await boxAccountForContainer('claude', container);
    return await ensureAgentInstalled(createDockerSyncTransport({ container }), 'claude', {
      ...opts,
      ...(account ? { account } : {}),
    });
  } catch (err) {
    if (err instanceof AgentInstallError) throw new ClaudeSessionError(err.message);
    throw err;
  }
}

/**
 * Claude's settings, from the caller or the effective config.
 *
 * `agentSettingsFor` reads the BOX's workspace, not `process.cwd()`: the queue
 * worker runs from the state dir and takes the workspace from the job manifest,
 * and `agentbox config set` writes `--project` by default. It also never throws
 * — a renderer preference must not be able to stop a session starting.
 */
async function resolveClaudeSettings(
  explicit: AgentSettings | undefined,
  workspacePath: string | undefined,
): Promise<AgentSettings> {
  return explicit ?? (await agentSettingsFor('claude', workspacePath));
}

/**
 * The `docker exec -e` flags the agent's tmux session is started with.
 *
 * The renderer pin is forwarded HERE, not left to /etc/agentbox/box.env: tmux
 * runs `claude` directly, not through a login shell, so it never sources that
 * file. The container's own environment only carries what was baked in at
 * `docker run` time, and that is immutable — so a box created before the
 * setting existed, or one whose `claude.tui` has since changed, would keep the
 * old renderer forever. Same reasoning as {@link CLAUDE_FORWARDED_ENV_KEYS}.
 */
export function claudeSessionEnvFlags(
  settings: AgentSettings,
  env: NodeJS.ProcessEnv,
  accountPolicy: AccountEnvPolicy = NO_ACCOUNT_ENV,
): string[] {
  const flags: string[] = ['-e', `TERM=${env['TERM'] ?? 'xterm-256color'}`];
  const forwarded: Record<string, string> = {};
  for (const k of FORWARDED_ENV_KEYS) {
    const v = env[k];
    if (typeof v === 'string' && v.length > 0) forwarded[k] = v;
  }
  // A box on a named account gets exactly that account's auth, never the
  // host's key re-forwarded on top of it (llm-accounts Phase 3).
  for (const [k, v] of Object.entries(applyAccountEnv(forwarded, accountPolicy))) {
    flags.push('-e', `${k}=${v}`);
  }
  // Leaving a suppressed key out does not remove it from a container created
  // on another account (hub settings 3c switches in place): blank it.
  for (const k of accountEnvClears(accountPolicy)) flags.push('-e', `${k}=`);
  // `docker exec` inherits the container environment, so setting only the
  // variable the current mode wants is not enough: a container that already
  // carries the other one would run with two contradictory overrides, and
  // `auto` could never get back to Claude's own choice. Blank the one we don't
  // want — empty is falsy to Claude's check, and an explicit empty value
  // overrides whatever the container has.
  const wanted = agentTuiEnv('claude', settings);
  for (const k of ['CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN', 'CLAUDE_CODE_NO_FLICKER'] as const) {
    flags.push('-e', `${k}=${wanted[k] ?? ''}`);
  }
  return flags;
}

export interface StartClaudeSessionOptions {
  container: string;
  claudeArgs: string[];
  sessionName?: string;
  /**
   * Claude's declared settings for this session (`claude.tui` is the one that
   * matters here). Omitted → resolved from the effective config here.
   */
  agentSettings?: AgentSettings;
  /** Box workspace, for resolving `claude.*` from the project's config. */
  workspacePath?: string;
  /** Previously fed into the in-tmux status bar; now unused (the outer UI
   *  shows the name). Kept for back-compat — callers may still pass it. */
  boxName?: string;
}

/**
 * Single-quote a token for /bin/sh. Conservative: anything outside the safe alphabet
 * gets wrapped. We don't try to detect "obviously safe" inputs; quoting is cheap.
 */
function shQuote(arg: string): string {
  if (arg.length === 0) return `''`;
  if (/^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Start a detached tmux session running Claude Code inside the container. The session
 * survives client disconnects; reattach via {@link attachClaudeSession}.
 *
 * We forward the host's TERM (default xterm-256color) so the in-container tmux
 * picks the right terminal-overrides at session creation time — without this,
 * docker exec defaults TERM to `xterm` and tmux can't declare 24-bit color.
 *
 * We also re-forward {@link FORWARDED_ENV_KEYS} from the host's process env.
 * Values set at container-create time (via runBox -e) are still inherited
 * for free, but the user might be invoking `agentbox claude start <box>`
 * from a different shell session — e.g. inside their host claude (which sets
 * CLAUDE_EFFORT) for a box created earlier from a plain terminal. Re-passing
 * at exec time lets the in-box claude pick up the host's *current* selection.
 */
export async function startClaudeSession(opts: StartClaudeSessionOptions): Promise<void> {
  const sessionName = opts.sessionName ?? DEFAULT_CLAUDE_SESSION;
  const cmd = await withSessionLlmProxy(
    'claude',
    opts.container,
    ['claude', ...opts.claudeArgs].map(shQuote).join(' '),
  );
  const envFlags = claudeSessionEnvFlags(
    await resolveClaudeSettings(opts.agentSettings, opts.workspacePath),
    process.env,
    await sessionAccountPolicy('claude', opts.container),
  );
  // Values by name, off the argv: they include API keys and a pasted
  // account's token (#437-6).
  const byName = dockerEnvByName(envFlags);
  const result = await execa(
    'docker',
    [
      'exec',
      ...byName.argv,
      '--user',
      CONTAINER_USER,
      opts.container,
      'tmux',
      'new-session',
      '-d',
      '-s',
      sessionName,
      cmd,
      ...buildTmuxSessionArgs(sessionName),
    ],
    { reject: false, env: byName.env },
  );
  if (result.exitCode === 0) return;
  const stderr = (result.stderr ?? '').toString();
  if (result.exitCode === 127 || /command not found|tmux: not found/i.test(stderr)) {
    throw new ClaudeSessionError(
      `tmux is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/claude.*not found|exec: "claude"/i.test(stderr)) {
    throw new ClaudeSessionError(
      `claude is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/duplicate session/i.test(stderr)) {
    throw new ClaudeSessionError(
      `a tmux session "${sessionName}" already exists in ${opts.container}; use \`agentbox claude attach\` to reattach.`,
    );
  }
  throw new ClaudeSessionError(
    `failed to start claude session in ${opts.container}: ${stderr.trim() || `exit ${String(result.exitCode)}`}`,
  );
}

/**
 * Replace the current process with `docker exec -it tmux attach`. Ctrl+a d returns
 * the user to their host shell with exit 0. We forward TERM so tmux declares
 * the outer terminal's true-color and hyperlink capabilities; without it
 * docker exec sets TERM=xterm and Claude renders without RGB.
 */
/**
 * The `docker` argv that attaches an interactive terminal to a box's Claude
 * tmux session. Shared by {@link attachClaudeSession} (which `spawnSync`s it
 * directly) and the dashboard command (which hands it to `tmux respawn-pane`).
 */

export function buildClaudeAttachArgv(container: string, sessionName?: string): string[] {
  const name = sessionName ?? DEFAULT_CLAUDE_SESSION;
  return buildTermSafeTmuxExec({
    container,
    user: CONTAINER_USER,
    tmuxScript: 'exec tmux attach -t "$1"',
    positionals: [name],
  });
}

/**
 * Like {@link buildClaudeAttachArgv}, but for the dashboard's right pane.
 * Agent-agnostic — `sessionName` selects which agent's tmux session to attach
 * (`claude` / `codex` / `opencode`). The dashboard already draws its own bottom
 * status bar, so a second client must not show the inner tmux status bar. We
 * attach via a *grouped* sibling session (`<name>-dash`, `tmux new-session -t
 * <name>`): grouped sessions share the same windows/panes (identical live
 * screen + scrollback) but keep independent session options, so `status off`
 * here does not affect a direct `agentbox <agent> attach` to `<name>`. The
 * `\;` elements are tmux's command separator, escaped so the wrapping `sh -c`
 * passes them to tmux verbatim instead of treating them as shell separators.
 * `new-session -A -d` is a no-op if the grouped session already exists;
 * `attach` runs after `status off` so the footer is gone on first paint. Runs
 * under the shared TERM guard ({@link buildTermSafeTmuxExec}) for the same
 * reason the direct attach builders do.
 */
export function buildDashboardAttachArgv(container: string, sessionName?: string): string[] {
  const name = sessionName ?? DEFAULT_CLAUDE_SESSION;
  // The grouped sibling session name ("<name>-dash") is derived in-shell from
  // $1, so the session name stays a single positional that sh never re-parses.
  return buildTermSafeTmuxExec({
    container,
    user: CONTAINER_USER,
    tmuxScript:
      'dash="$1-dash"; exec tmux new-session -A -d -s "$dash" -t "$1" \\; set -t "$dash" status off \\; attach -t "$dash"',
    positionals: [name],
  });
}

/**
 * Poll a box's tmux pane until it has rendered non-blank content, or until
 * `timeoutMs` elapses. The dashboard's right-pane terminal emulator can latch
 * blank if it attaches while a heavy agent TUI (notably OpenCode's Bun-based
 * UI) is still initializing — a fresh attach gets tmux's full screen replay,
 * but a mid-init attach can miss it. Waiting for first content means the
 * dashboard attaches in the working (post-draw) condition. Best-effort:
 * returns on timeout regardless so a never-drawing agent never hangs the UI.
 */
export async function waitForTmuxPaneContent(
  container: string,
  sessionName: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await execa(
      'docker',
      [
        'exec',
        '--user',
        CONTAINER_USER,
        container,
        'tmux',
        'capture-pane',
        '-p',
        '-t',
        sessionName,
      ],
      { reject: false },
    );
    if (res.exitCode === 0 && (res.stdout ?? '').trim().length > 0) return;
    await delay(400);
  }
}

/**
 * The `docker run` argv for an interactive `claude auth login` in a throwaway
 * container. Mounts the claude-config volume at `~/.claude` so the written
 * credentials persist; runs before any box exists. `extraArgs` are appended
 * verbatim (e.g. `['--claudeai']`, `['--sso']`).
 *
 * `DISPLAY` is blanked: the box image bakes `DISPLAY=:1` (a VNC X server) and
 * `claude auth login` would otherwise try to open a browser on that invisible
 * display. An empty `DISPLAY` forces claude's terminal URL/paste-code flow.
 */
export function buildClaudeLoginRunArgv(opts: {
  volume: string;
  image: string;
  extraArgs: string[];
  /** From `protectVolumeCredential`: keeps the login's save off running boxes' binds. */
  credentialMount?: string[];
}): string[] {
  const term = process.env['TERM'] ?? 'xterm-256color';
  return [
    'run',
    '-it',
    '--rm',
    '-e',
    `TERM=${term}`,
    '-e',
    'DISPLAY=',
    '-v',
    `${opts.volume}:${CONTAINER_CLAUDE_DIR}`,
    ...(opts.credentialMount ?? []),
    '--user',
    CONTAINER_USER,
    opts.image,
    'claude',
    'auth',
    'login',
    ...opts.extraArgs,
  ];
}

/**
 * Run an interactive docker argv (from {@link buildClaudeLoginRunArgv}) with
 * the user's terminal attached. Returns the exit code; a null status (killed /
 * failed to spawn) is reported as 1.
 */
export function runInteractiveClaudeLogin(dockerArgv: string[]): { exitCode: number } {
  const child = spawnSync('docker', dockerArgv, { stdio: 'inherit' });
  return { exitCode: child.status ?? 1 };
}

export interface WarmUpClaudeResult {
  /** True once a headless `claude -p` request actually succeeded. */
  warmed: boolean;
  /** How many attempts were made (1 = warm on the first try). */
  attempts: number;
}

/**
 * After a fresh `claude auth login`, the *first* Claude Code inference request
 * on the newly minted Claude.ai subscription token is rejected by the API with
 * `400 role 'system' is not supported on this model` — the account/token needs
 * one inference round-trip to be provisioned. A later process then works
 * (confirmed empirically: the first in-box session 400s, every later
 * box/session on the same credentials succeeds).
 *
 * Absorb that sacrificial request here: run a headless `claude -p` in a
 * throwaway container against the shared volume the login just wrote to,
 * retrying until one request actually succeeds — so the user's real box
 * session is never the first request. `--dangerously-skip-permissions` keeps
 * the headless run from stalling on a trust/permission prompt (this is a
 * throwaway sandbox container; nothing it does is persisted beyond the volume).
 *
 * Best-effort and time-boxed: if it never succeeds we return `warmed: false`
 * and the caller proceeds anyway — the box then behaves exactly as it did
 * before this warm-up existed.
 *
 * Because a successful run forces claude to refresh a lapsed access token, this
 * doubles as the only true liveness check we have for a saved login — a
 * credential's health is not readable off disk. `attempts` exists for that use:
 * the default 6 is the patience the post-login 400 needs, whereas a liveness
 * probe on the create path must not cost ~30s (see `renewClaudeCredential`).
 */
export async function warmUpClaudeCredentials(
  volume: string,
  image: string,
  opts: {
    onProgress?: (line: string) => void;
    attempts?: number;
    /** Where docker runs (a control box's engine); default this machine's. */
    run?: DockerRun;
  } = {},
): Promise<WarmUpClaudeResult> {
  const MAX_ATTEMPTS = Math.max(1, opts.attempts ?? 6);
  const SLEEP_MS = 5000;
  const run = opts.run ?? localDockerRun;
  // A turn may refresh the token, and claude saves it by rename.
  const credentialMount = await protectVolumeCredential(volume, image, 'claude', run);
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    opts.onProgress?.(`checking credentials... ${attempt}/${MAX_ATTEMPTS}`);
    const res = await run(
      [
        'run',
        '--rm',
        '-v',
        `${volume}:${CONTAINER_CLAUDE_DIR}`,
        ...credentialMount,
        '--user',
        CONTAINER_USER,
        '-e',
        'DISABLE_AUTOUPDATER=1',
        image,
        'claude',
        '--dangerously-skip-permissions',
        '-p',
        'ok',
      ],
      { timeoutMs: 60_000 },
    );
    // `claude -p` can exit 0 while printing an API error as the turn's text,
    // so success needs a clean exit AND no error signature in the output.
    const out = `${res.stdout}\n${res.stderr}`;
    const apiError = /API Error|is not supported on this model|"type":\s*"error"/i.test(out);
    if (res.exitCode === 0 && !apiError) return { warmed: true, attempts: attempt };
    if (attempt < MAX_ATTEMPTS) await delay(SLEEP_MS);
  }
  return { warmed: false, attempts: MAX_ATTEMPTS };
}

export function formatDetachNotice(
  ref: string,
  command: AgentMode = 'claude',
  suffix = '',
): string {
  return `Session detached. Reattach with: agentbox ${command} attach ${ref}${suffix}`;
}

export function attachClaudeSession(
  container: string,
  sessionName?: string,
  reattachRef?: string,
): never {
  const child = spawnSync('docker', buildClaudeAttachArgv(container, sessionName), {
    stdio: 'inherit',
  });
  const code = child.status ?? 0;
  if (reattachRef && code === 0) {
    // Overwrite tmux's own `[detached (from session …)]` line (printed just
    // above the cursor on a clean detach). Best-effort cosmetics: if the
    // terminal ignores the cursor moves, our line still prints below it.
    process.stdout.write('\x1b[1A\x1b[2K\r' + formatDetachNotice(reattachRef) + '\n');
  }
  process.exit(code);
}

export interface ClaudeSessionInfo {
  running: boolean;
  sessionName: string;
  /** ISO-8601 timestamp from tmux's `#{session_created}` format string, or null when not running. */
  startedAt: string | null;
}

/**
 * Best-effort: returns `{ running: false, …, startedAt: null }` for any non-zero exit
 * from `tmux has-session` (which includes "no server running" and "no such session").
 */
export async function claudeSessionInfo(
  container: string,
  sessionName?: string,
): Promise<ClaudeSessionInfo> {
  const name = sessionName ?? DEFAULT_CLAUDE_SESSION;
  const has = await execa(
    'docker',
    ['exec', '--user', CONTAINER_USER, container, 'tmux', 'has-session', '-t', name],
    { reject: false },
  );
  if (has.exitCode !== 0) {
    return { running: false, sessionName: name, startedAt: null };
  }
  const ts = await execa(
    'docker',
    [
      'exec',
      '--user',
      CONTAINER_USER,
      container,
      'tmux',
      'display-message',
      '-p',
      '-t',
      name,
      '#{session_created}',
    ],
    { reject: false },
  );
  let startedAt: string | null = null;
  if (ts.exitCode === 0) {
    const secs = Number.parseInt((ts.stdout ?? '').trim(), 10);
    if (Number.isFinite(secs) && secs > 0) startedAt = new Date(secs * 1000).toISOString();
  }
  return { running: true, sessionName: name, startedAt };
}

/**
 * Drop the account state from a volume's EXISTING `_claude.json` before a
 * named account signs in again. The seed in {@link ensureClaudeVolume} is
 * write-once, so without this a re-login keeps the previous login's cached
 * profile, and a fresh `profileFetchedAt` keeps it on display (Phase 0, (a)).
 */
export async function resetVolumeAccountState(
  volume: string,
  image: string,
  opts: { profileOnly?: boolean } = {},
): Promise<'reset' | 'removed' | 'absent'> {
  // A file jq cannot parse (corrupt, truncated) is removed instead of failing
  // every re-login of the account: the caller seeds a fresh one.
  const script =
    'f=/dst/_claude.json; [ -f "$f" ] || { echo RESET=absent; exit 0; }; ' +
    // Only a file jq cannot PARSE is removed; a failed write (full disk)
    // fails the reset and keeps the file.
    'if ! jq -e . "$f" >/dev/null 2>&1; then rm -f "$f" && echo RESET=removed; exit 0; fi; ' +
    `jq '${accountStateJqDelete(opts)}' "$f" > "$f.tmp" && mv "$f.tmp" "$f" && chown 1000:1000 "$f" && echo RESET=reset`;
  const res = await execa('docker', [
    'run',
    '--rm',
    '--user',
    '0',
    '-v',
    `${volume}:/dst`,
    image,
    'sh',
    '-c',
    script,
  ]);
  const m = /RESET=(reset|removed|absent)/.exec(res.stdout ?? '');
  return (m?.[1] as 'reset' | 'removed' | 'absent' | undefined) ?? 'reset';
}

/**
 * Claude Code records "use this API key" answers by the key's LAST 20
 * characters (`customApiKeyResponses.approved`). Phase 0 (a′) — the TUI's
 * default answer is No, after which it silently ignores the key.
 */
export const API_KEY_APPROVAL_SUFFIX = 20;

/**
 * When `account` is an `api-key` account, pre-approve its key in the volume's
 * `_claude.json` so the in-box TUI never asks and never falls back. Returns
 * true when an approval was written. The suffix travels on stdin, never argv.
 */
export async function approveAccountApiKey(
  volume: string,
  account: string,
  image: string,
): Promise<boolean> {
  const row = findAccount(await readAccounts(), 'claude', account);
  if (row?.kind !== 'api-key') return false;
  const secret = await readAccountSecret('claude', account);
  const pasted = secret ? decodePastedSecret(secret) : null;
  if (pasted?.kind !== 'api-key') return false;
  const suffix = pasted.token.slice(-API_KEY_APPROVAL_SUFFIX);
  const script =
    'K=$(cat); f=/dst/_claude.json; [ -f "$f" ] || echo "{}" > "$f"; ' +
    'jq --arg k "$K" \'.customApiKeyResponses.approved = (((.customApiKeyResponses.approved // []) + [$k]) | unique) ' +
    '| .customApiKeyResponses.rejected = ((.customApiKeyResponses.rejected // []) - [$k])\' "$f" > "$f.tmp" ' +
    '&& mv "$f.tmp" "$f" && chown 1000:1000 "$f"';
  const res = await execa(
    'docker',
    ['run', '--rm', '-i', '--user', '0', '-v', `${volume}:/dst`, image, 'sh', '-c', script],
    { input: suffix, reject: false },
  );
  return res.exitCode === 0;
}
