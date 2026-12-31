import { randomBytes } from 'node:crypto';
/**
 * Antigravity's docker behavior.
 *
 * One volume mounted at `~/.gemini` is the whole layout: agy keeps its CLI state
 * under `antigravity-cli/` and the config it shares with the Antigravity app
 * under `config/`. The token is a plain file in that volume (agy replaces it by
 * rename on every refresh, so it can be neither a symlink nor a bind mount).
 * Every path below is read from the registry row.
 */

import {
  agentLaunchFlags,
  agentLaunchPrelude,
  BOX_HOME,
  requireAgentCredential,
} from '@agentbox/core';
import { spawnSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import {
  buildTermSafeTmuxExec,
  buildTmuxSessionArgs,
  dockerEnvByName,
  tmuxSessionEnvArgs,
  CONTAINER_USER,
  createDockerSyncTransport,
  boxAccountForContainer,
  sessionForwardEnv,
  ensureVolume,
  extractVolumeAuthToBackup,
  volumeExists,
  localDockerRun,
  type DockerRun,
} from '@agentbox/sandbox-docker';
import { AgentInstallError, ensureAgentInstalled, resolveAgentSpec } from '@agentbox/sandbox-core';
import {
  AGY_ONBOARDING_REL,
  antigravityOnboardingBackup,
  stageAntigravityCredentialsForUpload,
  stageAntigravityOnboardingForUpload,
  stageAntigravityStaticForUpload,
} from './host-stage.js';

const AGY_SPEC = resolveAgentSpec('antigravity');

/** The shared config volume, from the registry. */
export const SHARED_ANTIGRAVITY_VOLUME = AGY_SPEC.dockerVolume;
export const DEFAULT_ANTIGRAVITY_SESSION = AGY_SPEC.sessionName;
/** Volume mount point inside the box: `~/.gemini`. */
const CONTAINER_GEMINI_DIR = AGY_SPEC.staticPaths[0]!.boxDir;
/** The token's path relative to the volume root. */
export const AGY_TOKEN_REL = requireAgentCredential(AGY_SPEC).boxRelPath;
const AGY_BOX_RUN_ENV = AGY_SPEC.boxRunEnv;
export const AGY_FORWARDED_ENV_KEYS = AGY_SPEC.forwardedEnvKeys;
/** Present at the root of the SHARED docker volume only. */
export const SHARED_VOLUME_MARKER = '.agentbox-shared-volume';

export interface AntigravityConfigSpec {
  volume: string;
  /** Set when the volume is a named LLM account's (see EnsureAntigravityVolumeOptions.account). */
  account?: string;
}

export function resolveAntigravityVolume(opts: {
  isolate: boolean;
  boxId: string;
}): AntigravityConfigSpec {
  return {
    volume: opts.isolate ? `${SHARED_ANTIGRAVITY_VOLUME}-${opts.boxId}` : SHARED_ANTIGRAVITY_VOLUME,
  };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function shQuote(arg: string): string {
  if (arg.length === 0) return `''`;
  if (/^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface EnsureAntigravityVolumeOptions {
  /** Merge the host's `~/.gemini/{antigravity-cli,config}` into the volume. */
  syncFromHost: boolean;
  image: string;
  hostHome?: string;
  /**
   * A NAMED LLM account's volume: the default login (the `~/.agentbox` backup,
   * a Linux host's token) is never seeded into it; the account holds only what
   * was signed in to it. The user's own `onboarding.json` still is.
   */
  account?: string;
}

export interface EnsureAntigravityVolumeResult {
  created: boolean;
  synced: boolean;
  notes: string[];
}

/**
 * Unpack the host-staged tarball from stdin into the volume, additively: a
 * login made inside the volume is kept (the stager never carries the token).
 */
export function buildAntigravityVolumeSyncScript(): string {
  return [
    'set -e',
    's=$(mktemp -d)',
    'tar -xzf - -C "$s" --no-same-owner',
    'rsync -a "$s"/ /dst/',
    // A sync before the box got its own MCP config left the host's servers
    // (and their keys) here; the stager no longer ships this file.
    'rm -f /dst/antigravity-cli/mcp_config.json',
    'rm -rf "$s"',
    `chown -R ${CONTAINER_USER}:${CONTAINER_USER} /dst`,
  ].join('; ');
}

/** Hosts that have one of the two synced dirs. macOS has both only once agy or the app ran. */
async function hostHasAntigravityConfig(hostHome: string = homedir()): Promise<boolean> {
  for (const p of AGY_SPEC.staticPaths) {
    if (await pathExists(join(hostHome, ...p.hostHomeRel))) return true;
  }
  return false;
}

/**
 * Ensure the config volume exists and (when asked) merge the host's agy config
 * into it. The volume root is chowned either way: a new docker volume is
 * root-owned and the box runs as `vscode`.
 */
export async function ensureAntigravityVolume(
  spec: AntigravityConfigSpec,
  opts: EnsureAntigravityVolumeOptions,
): Promise<EnsureAntigravityVolumeResult> {
  const existed = await volumeExists(spec.volume);
  await ensureVolume(spec.volume);
  const created = !existed;
  // The shared volume is marked so `-c` resume knows its conversations are
  // every box's, not this one's (see `antigravityRuntime.resume`). So is a
  // named account's: every box on that account mounts it.
  const shared = spec.volume === SHARED_ANTIGRAVITY_VOLUME || opts.account !== undefined;
  const mark = shared ? `touch /dst/${SHARED_VOLUME_MARKER}; ` : '';
  const chown = `${mark}chown -R ${CONTAINER_USER}:${CONTAINER_USER} /dst`;

  if (opts.syncFromHost) {
    if (opts.account === undefined) await seedVolumeLoginIfMissing(spec.volume, opts);
    else {
      await seedVolumeFromStage(
        spec.volume,
        opts.image,
        await stageAntigravityOnboardingForUpload(opts.hostHome ? { hostHome: opts.hostHome } : {}),
      );
    }
  }

  let synced = false;
  let notes: string[] = [];
  if (opts.syncFromHost && (await hostHasAntigravityConfig(opts.hostHome))) {
    const staged = await stageAntigravityStaticForUpload({
      target: 'volume',
      ...(opts.hostHome ? { hostHome: opts.hostHome } : {}),
    });
    try {
      if (staged.tarballPath) {
        await execa(
          'docker',
          [
            'run',
            '--rm',
            '-i',
            '--user',
            '0',
            '-v',
            `${spec.volume}:/dst`,
            opts.image,
            'sh',
            '-c',
            buildAntigravityVolumeSyncScript(),
          ],
          { inputFile: staged.tarballPath },
        );
        synced = true;
        notes = staged.warnings;
      }
    } finally {
      await staged.cleanup();
    }
  }

  await execa(
    'docker',
    ['run', '--rm', '--user', '0', '-v', `${spec.volume}:/dst`, opts.image, 'sh', '-c', chown],
    { reject: false },
  );
  return { created, synced, notes };
}

/**
 * `sh -c` that unpacks a staged tarball from stdin into the volume at `/dst`
 * without replacing a file already there (`--skip-old-files`), then hands
 * `antigravity-cli/` to the box user.
 */
export function buildAntigravitySeedIfMissingScript(): string {
  return `tar -xzf - -C /dst --skip-old-files --no-same-owner && chown -R ${CONTAINER_USER}:${CONTAINER_USER} /dst/antigravity-cli`;
}

async function seedVolumeFromStage(
  volume: string,
  image: string,
  staged: { tarballPath: string | null; cleanup: () => Promise<void> },
): Promise<void> {
  try {
    if (!staged.tarballPath) return;
    await execa(
      'docker',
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
        buildAntigravitySeedIfMissingScript(),
      ],
      { inputFile: staged.tarballPath, reject: false },
    );
  } finally {
    await staged.cleanup();
  }
}

/**
 * Give a volume with no login the host's: the `~/.agentbox` backup, else a
 * Linux host's own token (the static sync never carries it). A login already in
 * the volume always wins: tar's `--skip-old-files` keeps it, and the fan-out
 * keeps the copies current after that. The same tarball carries the user's own
 * `cache/onboarding.json` (even with no token to send), so a box does not show
 * agy's first-run screens they already finished; never a made-up one, and one
 * already in the volume wins the same way.
 */
async function seedVolumeLoginIfMissing(
  volume: string,
  opts: EnsureAntigravityVolumeOptions,
): Promise<void> {
  await seedVolumeFromStage(
    volume,
    opts.image,
    await stageAntigravityCredentialsForUpload(opts.hostHome ? { hostHome: opts.hostHome } : {}),
  );
}

export interface AntigravityMountResult {
  extraVolumes: string[];
  env: Record<string, string>;
  volumeName: string;
}

export function buildAntigravityMounts(
  spec: AntigravityConfigSpec,
  hostEnv: NodeJS.ProcessEnv,
): AntigravityMountResult {
  const env: Record<string, string> = { ...AGY_BOX_RUN_ENV };
  for (const k of AGY_FORWARDED_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  return {
    extraVolumes: [`${spec.volume}:${CONTAINER_GEMINI_DIR}`],
    env,
    volumeName: spec.volume,
  };
}

export class AntigravitySessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntigravitySessionError';
  }
}

/** Put `agy` on PATH in the box from the registry's recipe; a no-op when present. */
export async function ensureAntigravityInstalled(
  container: string,
  opts: { onProgress?: (line: string) => void } = {},
): Promise<{ installed: boolean }> {
  const transport = createDockerSyncTransport({ container });
  try {
    // Present already: nothing to seed, so the box's account is not read (a
    // state file that cannot be read must not block a start).
    const probe = await transport.exec(['sh', '-c', `command -v ${AGY_SPEC.binary}`]);
    if (probe.exitCode === 0) return { installed: false };
    // The box's account decides which login an install seeds (never the
    // owner's default into a box on a named account). Unreadable box state is
    // a session error, not a guess at the default.
    const account = await boxAccountForContainer('antigravity', container).catch((err: unknown) => {
      throw new AntigravitySessionError(
        `cannot read which account ${container} runs on: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return await ensureAgentInstalled(transport, 'antigravity', {
      ...opts,
      ...(account ? { account } : {}),
    });
  } catch (err) {
    if (err instanceof AgentInstallError) throw new AntigravitySessionError(err.message);
    throw err;
  }
}

export interface StartAntigravitySessionOptions {
  container: string;
  agyArgs: string[];
  sessionName?: string;
}

/**
 * Box-local, per launch: where the forwarded keys wait for the session to read
 * them. The nonce keeps two starts of the same session from deleting each
 * other's files.
 */
function launchEnvDir(sessionName: string): string {
  const session = sessionName.replace(/[^A-Za-z0-9_.-]/g, '_');
  return `${BOX_HOME}/.local/state/agentbox/launch-env/${session}-${randomBytes(8).toString('hex')}`;
}

/**
 * Runs as `sh -c` in the box with argv `<dir> <KEY...> -- <tmux args>`: writes
 * each KEY's value from this process's env to `<dir>/<KEY>` (`0600`, dir
 * `0700`), then execs tmux with the rest. The value crosses `docker exec` by
 * name only (`-e NAME`) and is never on an argv: not the host's, and not tmux's
 * (a `tmux -e KEY=value` would sit in the tmux server's argv, which any process
 * in the box reads from `ps`). The session's command reads and deletes the
 * files ({@link launchEnvReader}), so a tmux server another agent already
 * started still hands agy the current key. KEY is a fixed registry key
 * (`[A-Z_]+`), and the value is expanded once, never re-parsed.
 */
const TMUX_ENV_EXEC = [
  'd=$1; shift',
  'umask 077; mkdir -p "$d"',
  'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do',
  '  k=$1; shift',
  '  eval "printf %s \\"\\${$k-}\\"" > "$d/$k"',
  'done',
  '[ "$1" = -- ] && shift',
  // Not `exec`: when tmux refuses (a duplicate session) nothing reads the
  // files, so they must not stay on disk.
  'tmux "$@"; rc=$?',
  'if [ "$rc" -ne 0 ]; then rm -rf "$d"; fi',
  'exit "$rc"',
].join('\n');

/** Shell run first in the session: export each key from its file, then delete the files and the dir. */
function launchEnvReader(dir: string, keys: readonly string[]): string {
  if (keys.length === 0) return '';
  const files = keys
    .map(
      (k) =>
        `if [ -f ${shQuote(`${dir}/${k}`)} ]; then ${k}=$(cat ${shQuote(`${dir}/${k}`)}); export ${k}; fi; `,
    )
    .join('');
  return `${files}rm -rf ${shQuote(dir)}; `;
}

/**
 * `docker exec` argv + env for the agy tmux session. Pure so a test can assert
 * no secret value reaches the argv.
 */
export function buildAntigravitySessionExec(opts: {
  container: string;
  sessionName: string;
  agyArgs: string[];
  hostEnv: NodeJS.ProcessEnv;
}): { argv: string[]; env: Record<string, string> } {
  const flags = agentLaunchFlags(AGY_SPEC);
  const term = opts.hostEnv['TERM'] ?? 'xterm-256color';
  const envFlags: string[] = ['-e', `TERM=${term}`];
  for (const [k, v] of Object.entries(AGY_BOX_RUN_ENV)) envFlags.push('-e', `${k}=${v}`);
  const forwarded: string[] = [];
  for (const k of AGY_FORWARDED_ENV_KEYS) {
    const v = opts.hostEnv[k];
    if (typeof v === 'string' && v.length > 0) {
      envFlags.push('-e', `${k}=${v}`);
      forwarded.push(k);
    }
  }
  const dir = launchEnvDir(opts.sessionName);
  const cmd = `${launchEnvReader(dir, forwarded)}${agentLaunchPrelude(AGY_SPEC)}exec ${[AGY_SPEC.binary, ...flags, ...opts.agyArgs].map(shQuote).join(' ')}`;
  const byName = dockerEnvByName(envFlags);
  return {
    argv: [
      'exec',
      ...byName.argv,
      '--user',
      CONTAINER_USER,
      opts.container,
      'sh',
      '-c',
      TMUX_ENV_EXEC,
      'agentbox-agy-tmux',
      dir,
      ...forwarded,
      '--',
      'new-session',
      '-d',
      '-s',
      opts.sessionName,
      ...tmuxSessionEnvArgs(AGY_BOX_RUN_ENV),
      cmd,
      ...buildTmuxSessionArgs(opts.sessionName),
    ],
    env: byName.env,
  };
}

/**
 * `hostEnv` with the forwarded keys (`GEMINI_API_KEY`, ...) the box's account
 * policy allows: none for a box on a named account. `forward` is the seam a
 * test replaces (it reads the box's record).
 */
export async function antigravitySessionHostEnv(
  container: string,
  hostEnv: NodeJS.ProcessEnv,
  forward: typeof sessionForwardEnv = sessionForwardEnv,
): Promise<NodeJS.ProcessEnv> {
  const forwarded: Record<string, string> = {};
  for (const k of AGY_FORWARDED_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v.length > 0) forwarded[k] = v;
  }
  const allowed = await forward('antigravity', container, forwarded);
  const out: NodeJS.ProcessEnv = { ...hostEnv };
  for (const k of AGY_FORWARDED_ENV_KEYS) {
    if (allowed[k]) out[k] = allowed[k];
    else delete out[k];
  }
  return out;
}

/**
 * Start a detached tmux session running the agy TUI. The registry's
 * `launchFlags` (the box `--settings`) and launch prelude (the token's empty
 * `-session` marker) are applied here: docker has no shared launcher that
 * would.
 */
export async function startAntigravitySession(opts: StartAntigravitySessionOptions): Promise<void> {
  const sessionName = opts.sessionName ?? DEFAULT_ANTIGRAVITY_SESSION;
  const exec = buildAntigravitySessionExec({
    container: opts.container,
    sessionName,
    agyArgs: opts.agyArgs,
    hostEnv: await antigravitySessionHostEnv(opts.container, process.env),
  });
  const result = await execa('docker', exec.argv, { reject: false, env: exec.env });
  if (result.exitCode === 0) return;
  const stderr = (result.stderr ?? '').toString();
  if (result.exitCode === 127 || /command not found|tmux: not found/i.test(stderr)) {
    throw new AntigravitySessionError(
      `tmux is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/duplicate session/i.test(stderr)) {
    throw new AntigravitySessionError(
      `a tmux session "${sessionName}" already exists in ${opts.container}; use \`agentbox antigravity attach\` to reattach.`,
    );
  }
  throw new AntigravitySessionError(
    `failed to start agy session in ${opts.container}: ${stderr.trim() || `exit ${String(result.exitCode)}`}`,
  );
}

export function buildAntigravityAttachArgv(container: string, sessionName?: string): string[] {
  return buildTermSafeTmuxExec({
    container,
    user: CONTAINER_USER,
    tmuxScript: 'exec tmux attach -t "$1"',
    positionals: [sessionName ?? DEFAULT_ANTIGRAVITY_SESSION],
  });
}

/** The trusted dir the login container's first-run TUI opens in. */
const LOGIN_CWD = '/home/vscode';

/**
 * The login container's script: `agy login --no-browser` (prints a Google URL,
 * waits up to 5 minutes for the code), then, the first time only, agy's own TUI
 * so the user goes through Google's first-run screens, terms included. Those
 * are never pre-accepted on the user's behalf; finishing them writes
 * `antigravity-cli/cache/onboarding.json` into the volume, which every later box
 * shares.
 *
 * `"$@"` carries `agentbox antigravity login -- <args>` to `agy login`.
 */
export function buildAntigravityLoginScript(): string {
  const onboarding = `${CONTAINER_GEMINI_DIR}/antigravity-cli/cache/onboarding.json`;
  const settings = JSON.stringify({ trustedWorkspaces: [LOGIN_CWD] });
  return [
    'agy login --no-browser "$@" || exit $?',
    `if grep -Eq '"onboardingComplete": *true' ${onboarding} 2>/dev/null; then exit 0; fi`,
    `echo; echo "agy now shows Google's first-run screens (color theme, terms). Finish them, then quit with /exit."; echo`,
    `exec agy --settings ${shQuote(settings)}`,
  ].join('\n');
}

/**
 * `docker run` argv for an interactive agy login in a throwaway container on
 * the volume. `DISPLAY` is blanked so agy never tries a browser on the image's
 * VNC display; a container has no D-Bus, so agy stores the token as files.
 */
export function buildAntigravityLoginRunArgv(opts: {
  volume: string;
  image: string;
  extraArgs: string[];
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
    ...Object.entries(AGY_BOX_RUN_ENV).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v',
    `${opts.volume}:${CONTAINER_GEMINI_DIR}`,
    '--user',
    CONTAINER_USER,
    '-w',
    LOGIN_CWD,
    opts.image,
    'sh',
    '-c',
    buildAntigravityLoginScript(),
    'agentbox-antigravity-login',
    ...opts.extraArgs,
  ];
}

export function runInteractiveAntigravityLogin(dockerArgv: string[]): { exitCode: number } {
  const child = spawnSync('docker', dockerArgv, { stdio: 'inherit' });
  return { exitCode: child.status ?? 1 };
}

/** True when the volume holds a non-empty agy token. */
export async function volumeHasAntigravityAuth(
  volume: string,
  image: string,
  run: DockerRun = localDockerRun,
): Promise<boolean> {
  const res = await run([
    'run',
    '--rm',
    '-v',
    `${volume}:/dst`,
    image,
    'sh',
    '-c',
    `test -s /dst/${AGY_TOKEN_REL}`,
  ]);
  return res.exitCode === 0;
}

export interface AntigravitySessionInfo {
  running: boolean;
  sessionName: string;
  startedAt: string | null;
}

export async function antigravitySessionInfo(
  container: string,
  sessionName?: string,
): Promise<AntigravitySessionInfo> {
  const name = sessionName ?? DEFAULT_ANTIGRAVITY_SESSION;
  const has = await execa(
    'docker',
    ['exec', '--user', CONTAINER_USER, container, 'tmux', 'has-session', '-t', name],
    { reject: false },
  );
  if (has.exitCode !== 0) return { running: false, sessionName: name, startedAt: null };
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
 * The volume's token -> `~/.agentbox/antigravity-credentials.json`, and the
 * user's own `onboarding.json` (when they finished agy's first-run screens) ->
 * `~/.agentbox/antigravity-onboarding.json`: what cloud boxes are seeded from
 * (macOS has no token file to read).
 */
export async function captureAntigravityLoginToBackup(
  volume: string,
  image: string,
): Promise<{ copied: boolean }> {
  const token = await extractVolumeAuthToBackup({
    volume,
    image,
    backupFile: requireAgentCredential(AGY_SPEC).hostBackup,
    relPath: AGY_TOKEN_REL,
  });
  await extractVolumeAuthToBackup({
    volume,
    image,
    backupFile: antigravityOnboardingBackup(),
    relPath: AGY_ONBOARDING_REL,
  });
  return token;
}
