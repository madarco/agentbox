import { agentPushExcludes, type LoopbackEndpoint } from '@agentbox/core';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import {
  buildTermSafeTmuxExec,
  buildTmuxSessionArgs,
  dockerEnvByName,
  tmuxSessionEnvArgs,
  CONTAINER_USER,
  ensureVolume,
  hostRsyncStep,
  volumeExists,
  createDockerSyncTransport,
  boxAccountForContainer,
  stageLoopbackOverlay,
  localDockerRun,
  OPENCODE_CREDENTIALS_BACKUP_FILE,
  type DockerRun,
} from '@agentbox/sandbox-docker';
import { mergeOpencodeAuth } from './auth-merge.js';
import { opencodeEndpointFiles } from './endpoints.js';
import { stageOpencodeMcpOverlay } from './mcp-strip.js';
import { ensureAgentInstalled, resolveAgentSpec, AgentInstallError } from '@agentbox/sandbox-core';

/**
 * OpenCode support mirrors the Codex support in `codex.ts`. The one structural
 * difference: OpenCode splits its state across two XDG directories —
 * `~/.config/opencode` (config) and `~/.local/share/opencode` (data + the
 * `auth.json` provider credentials). A single volume holds both: it is mounted
 * at the data dir, and the config dir is relocated into a `config/` subdir of
 * that same volume via the `OPENCODE_CONFIG_DIR` env var (OpenCode-specific, so
 * safe to set box-global — unlike `XDG_DATA_HOME`).
 */
/**
 * The shared opencode-config volume, FROM THE REGISTRY.
 *
 * It was a second copy of `spec.dockerVolume` — the same string written in
 * two places, which is how a fourth agent ends up half-wired. Derived now, so
 * there is one source and no drift test is needed to keep them equal.
 */
/**
 * `--exclude` flags for the opencode data tree, rendered from the registry.
 *
 * This used to be a hardcoded string that had drifted from the spec: it named
 * `opencode.db`/`-shm`/`-wal` one by one (now covered generically) and omitted
 * `snapshot`, so the docker volume received host-only snapshots the cloud
 * snapshot dropped.
 */
const OPENCODE_SPEC = resolveAgentSpec('opencode');
function dataVolumeExcludeFlags(): string {
  const path = OPENCODE_SPEC.staticPaths[0];
  const derived = path ? agentPushExcludes(OPENCODE_SPEC, path, 'volume') : [];
  return derived.map((p) => `--exclude=${p}`).join(' ');
}

export const SHARED_OPENCODE_VOLUME = resolveAgentSpec('opencode').dockerVolume;
export const DEFAULT_OPENCODE_SESSION = 'opencode';
/** Volume mount point inside the box — OpenCode's native data dir. */
const CONTAINER_OPENCODE_DIR = '/home/vscode/.local/share/opencode';
/**
 * The box run-env this agent needs, straight from the registry — the one place
 * it is declared (`boxRunEnv`). Restating the values here is how docker and the
 * clouds drifted apart: cloud set `OPENCODE_CONFIG_DIR` and silently omitted
 * `XDG_STATE_HOME`.
 *
 * `OPENCODE_CONFIG_DIR` relocates the config dir into the volume; it is
 * OpenCode-specific, so setting it box-global is safe — unlike `XDG_DATA_HOME`,
 * which would move every app's data dir. `XDG_STATE_HOME` relocates the state
 * dir (`model.json` — the last-selected model) into the volume too, so it
 * persists; it is generic, but the only state read back is the `opencode/`
 * subdir, so another tool's state landing there is harmless.
 */
const OPENCODE_BOX_RUN_ENV = resolveAgentSpec('opencode').boxRunEnv;
/** Image-baked AgentBox OpenCode plugin (copied in from packages/sandbox-docker/scripts/). */

export interface OpencodeConfigSpec {
  /** Resolved Docker volume name mounted at the OpenCode data dir. */
  volume: string;
  /** Set when the volume is a named LLM account's (see EnsureOpencodeVolumeOptions.account). */
  account?: string;
}

export function resolveOpencodeVolume(opts: {
  isolate: boolean;
  boxId: string;
}): OpencodeConfigSpec {
  if (opts.isolate) {
    return { volume: `${SHARED_OPENCODE_VOLUME}-${opts.boxId}` };
  }
  return { volume: SHARED_OPENCODE_VOLUME };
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
 * Single-quote a token for /bin/sh. Conservative: anything outside the safe
 * alphabet gets wrapped. Mirrors the helper in codex.ts.
 */
function shQuote(arg: string): string {
  if (arg.length === 0) return `''`;
  if (/^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface EnsureOpencodeVolumeOptions {
  /**
   * When true and the host has OpenCode dirs, rsync host -> volume on every
   * call. Additive (no `--delete`): host files win on overlap, box-only files
   * (e.g. an `auth.json` written by an in-box `opencode auth login`) are kept.
   */
  syncFromHost: boolean;
  /** Image used by the throwaway sync helper container (the box image). */
  image: string;
  /**
   * A NAMED LLM account's volume: never copy or merge the host's `auth.json`
   * into it. That file is the owner's default login, and the account must hold
   * only what was signed in to it.
   */
  account?: string;
}

export interface EnsureOpencodeVolumeResult {
  /** True only the very first time the volume is created (on this host). */
  created: boolean;
  /** True when the rsync helper ran (syncFromHost was true AND a host dir existed). */
  synced: boolean;
  /** Host-loopback `provider.*.options.baseURL` values rewritten to `host.docker.internal` (#403). */
  loopbackEndpoints: LoopbackEndpoint[];
}

/**
 * Ensure the opencode-config volume exists, then (when {@link
 * EnsureOpencodeVolumeOptions.syncFromHost} is true and the host has OpenCode
 * state) rsync host -> volume via a throwaway helper container. The host is
 * authoritative — same model as the claude/codex volumes.
 *
 * Three host sources land in the one volume: `~/.local/share/opencode` -> volume
 * root (the data dir, holds `auth.json`), `~/.config/opencode` -> volume
 * `config/` (the relocated config dir), and `~/.local/state/opencode` ->
 * volume `.state/opencode` (the relocated state dir, holds `model.json` — the
 * last-selected model, matched by `XDG_STATE_HOME` in {@link buildOpencodeMounts}).
 * The data sync excludes the SQLite session storage / logs (`storage`, `log`,
 * `project`, `cache`, `bin`) — large, box-irrelevant, and host binaries don't run
 * on linux. The state sync is newest-wins (`--update`) since the model is two-way.
 *
 * When there is nothing to sync the volume root is still `chown`ed to uid 1000
 * so a throwaway `opencode auth login` container can write into it.
 */
export async function ensureOpencodeVolume(
  spec: OpencodeConfigSpec,
  opts: EnsureOpencodeVolumeOptions,
): Promise<EnsureOpencodeVolumeResult> {
  const existed = await volumeExists(spec.volume);
  await ensureVolume(spec.volume);
  const created = !existed;

  const hostData = join(homedir(), '.local', 'share', 'opencode');
  const hostConfig = join(homedir(), '.config', 'opencode');
  const hostState = join(homedir(), '.local', 'state', 'opencode');
  const hasData = await pathExists(hostData);
  const hasConfig = await pathExists(hostConfig);
  const hasState = await pathExists(hostState);
  // auth.json is merged rather than rsynced: a host copy whose OAuth token
  // expired must not overwrite a newer `agentbox opencode login` (the backup) or
  // a token the box renewed itself (the volume's). See mergeOpencodeAuth.
  const namedAccount = opts.account !== undefined;
  const auth =
    opts.syncFromHost && !namedAccount
      ? await stageMergedAuth(spec.volume, existed, opts.image, join(hostData, 'auth.json'))
      : null;
  const willSync = opts.syncFromHost && (hasData || hasConfig || hasState || auth !== null);

  if (willSync) {
    // Rewritten copies of host config files with a loopback baseURL, laid over
    // the rsynced config so the box reaches the host's gateway (#403).
    const overlay = hasConfig
      ? await stageLoopbackOverlay(opencodeEndpointFiles())
      : { dir: null, endpoints: [], cleanup: async () => {} };
    // Then the host's `mcp` table taken out of each (on top of a loopback rewrite).
    const mcpOverlay = hasConfig
      ? await stageOpencodeMcpOverlay(opencodeEndpointFiles(), (rel) =>
          overlay.dir
            ? readFile(join(overlay.dir, rel), 'utf8').catch(() => null)
            : Promise.resolve(null),
        )
      : { dir: null, warnings: [] as string[], cleanup: async () => {} };
    for (const w of mcpOverlay.warnings) process.stderr.write(`agentbox: ${w}\n`);
    const args = ['run', '--rm', '--user', '0', '-v', `${spec.volume}:/dst`];
    if (hasData) args.push('-v', `${hostData}:/src-data:ro`);
    if (hasConfig) args.push('-v', `${hostConfig}:/src-config:ro`);
    if (hasState) args.push('-v', `${hostState}:/src-state:ro`);
    if (overlay.dir) args.push('-v', `${overlay.dir}:/src-endpoints:ro`);
    if (mcpOverlay.dir) args.push('-v', `${mcpOverlay.dir}:/src-mcp:ro`);
    if (auth) args.push('-v', `${auth.dir}:/src-auth:ro`);
    const steps: string[] = [];
    if (hasData) {
      // Excludes come from the registry via `agentPushExcludes` — the same list
      // the cloud stager renders, so the two cannot drift (this hardcoded copy
      // was missing `snapshot`). `'volume'`, not `'snapshot'`: the volume is
      // this box's credential store, so `auth.json` must land in it. The SQLite
      // session store is dropped by the shared live-database deny.
      const authExclude = auth || namedAccount ? ' --exclude=/auth.json' : '';
      steps.push(hostRsyncStep(`${dataVolumeExcludeFlags()}${authExclude} /src-data/ /dst/`));
    }
    if (auth) steps.push('cp /src-auth/auth.json /dst/auth.json && chmod 600 /dst/auth.json');
    if (hasConfig) {
      steps.push(`mkdir -p /dst/config && ${hostRsyncStep('/src-config/ /dst/config/')}`);
      if (overlay.dir) steps.push('cp -R /src-endpoints/. /dst/');
      if (mcpOverlay.dir) steps.push('cp -R /src-mcp/. /dst/');
    }
    if (hasState) {
      // The selected model (`model.json`) is two-way state, not host-authoritative
      // config: `--update` (newest-wins) keeps a stale host file from clobbering a
      // model picked inside the box (which persists in this volume). `locks` is a
      // runtime lock dir — host-local, never synced.
      steps.push(
        `mkdir -p /dst/.state/opencode && ${hostRsyncStep('--update --exclude=locks /src-state/ /dst/.state/opencode/')}`,
      );
    }
    steps.push('chown -R 1000:1000 /dst');
    args.push(opts.image, 'sh', '-c', steps.join(' && '));
    try {
      await execa('docker', args);
    } finally {
      await overlay.cleanup();
      await mcpOverlay.cleanup();
      if (auth) await rm(auth.dir, { recursive: true, force: true });
    }
    return { created, synced: true, loopbackEndpoints: overlay.endpoints };
  }

  // No host OpenCode state to sync — still make the (possibly freshly created,
  // root-owned) volume root writable by the in-box `vscode` user.
  await execa(
    'docker',
    [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${spec.volume}:/dst`,
      opts.image,
      'sh',
      '-c',
      'chown 1000:1000 /dst',
    ],
    { reject: false },
  );
  return { created, synced: false, loopbackEndpoints: [] };
}

/**
 * The merged `auth.json` for a volume sync, staged in a temp dir, or null when
 * the host holds no opencode login (the backup or its own file). Priority on a
 * tie (an API key in several copies): the host file, as the rsync always had it.
 */
async function stageMergedAuth(
  volume: string,
  volumeExisted: boolean,
  image: string,
  hostAuthPath: string,
): Promise<{ dir: string } | null> {
  const host = await readFile(hostAuthPath, 'utf8').catch(() => null);
  const backup = await readFile(OPENCODE_CREDENTIALS_BACKUP_FILE, 'utf8').catch(() => null);
  if (host === null && backup === null) return null;
  let current: string | null = null;
  if (volumeExisted) {
    const res = await execa(
      'docker',
      ['run', '--rm', '-v', `${volume}:/dst:ro`, image, 'sh', '-c', 'cat /dst/auth.json'],
      { reject: false },
    );
    if (res.exitCode === 0) current = res.stdout;
  }
  const merged = mergeOpencodeAuth([host, backup, current]);
  if (merged === null) return null;
  // The backup is the stored default login a box's own credential file is
  // seeded from, so it must hold the merge too, not the older copy it may be.
  if (merged !== backup) await writeBackupAtomically(merged);
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-opencode-auth-'));
  await writeFile(join(dir, 'auth.json'), merged, { mode: 0o600 });
  return { dir };
}

async function writeBackupAtomically(text: string): Promise<void> {
  await mkdir(dirname(OPENCODE_CREDENTIALS_BACKUP_FILE), { recursive: true });
  const tmp = `${OPENCODE_CREDENTIALS_BACKUP_FILE}.${String(process.pid)}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, OPENCODE_CREDENTIALS_BACKUP_FILE);
}

export interface OpencodeMountResult {
  /** Docker -v spec strings to append to runBox(extraVolumes). */
  extraVolumes: string[];
  /**
   * Env vars for the container: the fixed `OPENCODE_CONFIG_DIR` (relocates the
   * config dir into the volume) plus any forwarded provider keys set on the host.
   */
  env: Record<string, string>;
  volumeName: string;
}

// Provider API keys forwarded from the host's `process.env` into the box.
// OpenCode's primary auth is the synced `auth.json`; these are a fallback /
// supplement (OpenCode "loads keys from environment variables at startup").
// Both Google key names are forwarded: `opencode auth list` recognizes
// `GEMINI_API_KEY`, but the underlying provider SDK reads
// `GOOGLE_GENERATIVE_AI_API_KEY` at request time.
export const OPENCODE_FORWARDED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_API_KEY',
  'GROQ_API_KEY',
] as const;

export function buildOpencodeMounts(
  spec: OpencodeConfigSpec,
  hostEnv: NodeJS.ProcessEnv,
): OpencodeMountResult {
  const env: Record<string, string> = { ...OPENCODE_BOX_RUN_ENV };
  for (const k of OPENCODE_FORWARDED_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  return {
    extraVolumes: [`${spec.volume}:${CONTAINER_OPENCODE_DIR}`],
    env,
    volumeName: spec.volume,
  };
}

export class OpencodeSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OpencodeSessionError';
  }
}

export interface EnsureOpencodeInstalledResult {
  /**
   * True when opencode had to be installed just now — i.e. it was absent from
   * the box image. Happens for boxes created from a checkpoint image captured
   * before OpenCode support, or from an older base image.
   */
  installed: boolean;
}

/**
 * Make sure the `opencode` binary is on PATH inside the box. OpenCode is baked
 * into the current base image, but a box created from a checkpoint image (a
 * frozen snapshot) captured before OpenCode support — or from an older base
 * image — won't have it. In that case we `npm install -g opencode-ai` into the
 * box's writable layer (persists across stop/start, wiped on destroy), mirroring
 * how `--with-playwright` installs at create time.
 *
 * Fast no-op (one `command -v`) when opencode is already present. Throws
 * {@link OpencodeSessionError} when opencode is absent *and* the install fails.
 */
export async function ensureOpencodeInstalled(
  container: string,
  opts: { onProgress?: (line: string) => void } = {},
): Promise<EnsureOpencodeInstalledResult> {
  try {
    // The box's account decides which login an install seeds (never the
    // owner's default into a box on a named account).
    const account = await boxAccountForContainer('opencode', container);
    return await ensureAgentInstalled(createDockerSyncTransport({ container }), 'opencode', {
      ...opts,
      ...(account ? { account } : {}),
    });
  } catch (err) {
    if (err instanceof AgentInstallError) throw new OpencodeSessionError(err.message);
    throw err;
  }
}

export interface StartOpencodeSessionOptions {
  container: string;
  opencodeArgs: string[];
  sessionName?: string;
}

/**
 * Start a detached tmux session running the OpenCode TUI inside the container.
 * Survives client disconnects; reattach via {@link buildOpencodeAttachArgv}. The
 * shared {@link buildTmuxSessionArgs} remaps the prefix and hides the inner
 * status bar, exactly as for the claude/codex sessions.
 *
 * `OPENCODE_CONFIG_DIR` is already in the container env (set at `docker run -e`
 * by {@link buildOpencodeMounts}), so `docker exec` inherits it — only the
 * host-forwarded provider keys are re-passed here to pick up the host shell's
 * current values.
 */
export async function startOpencodeSession(opts: StartOpencodeSessionOptions): Promise<void> {
  const sessionName = opts.sessionName ?? DEFAULT_OPENCODE_SESSION;
  const cmd = ['opencode', ...opts.opencodeArgs].map(shQuote).join(' ');
  const term = process.env['TERM'] ?? 'xterm-256color';
  const envFlags: string[] = ['-e', `TERM=${term}`];
  for (const k of OPENCODE_FORWARDED_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string' && v.length > 0) envFlags.push('-e', `${k}=${v}`);
  }
  // Secret values by name, off the argv (#437-6).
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
      // On the session, not just the exec: when another agent's session already
      // runs, the tmux server exists and a new session inherits ITS environment,
      // not this client's. A box created for another agent never had these set
      // on the container, and without them the synced config is not read.
      ...tmuxSessionEnvArgs(OPENCODE_BOX_RUN_ENV),
      cmd,
      ...buildTmuxSessionArgs(sessionName),
    ],
    { reject: false, env: byName.env },
  );
  if (result.exitCode === 0) return;
  const stderr = (result.stderr ?? '').toString();
  if (result.exitCode === 127 || /command not found|tmux: not found/i.test(stderr)) {
    throw new OpencodeSessionError(
      `tmux is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/opencode.*not found|exec: "opencode"/i.test(stderr)) {
    throw new OpencodeSessionError(
      `opencode is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/duplicate session/i.test(stderr)) {
    throw new OpencodeSessionError(
      `a tmux session "${sessionName}" already exists in ${opts.container}; use \`agentbox opencode attach\` to reattach.`,
    );
  }
  throw new OpencodeSessionError(
    `failed to start opencode session in ${opts.container}: ${stderr.trim() || `exit ${String(result.exitCode)}`}`,
  );
}

/**
 * The `docker` argv that attaches an interactive terminal to a box's OpenCode
 * tmux session. Mirrors {@link import('./codex.js').buildCodexAttachArgv}.
 */
export function buildOpencodeAttachArgv(container: string, sessionName?: string): string[] {
  const name = sessionName ?? DEFAULT_OPENCODE_SESSION;
  return buildTermSafeTmuxExec({
    container,
    user: CONTAINER_USER,
    tmuxScript: 'exec tmux attach -t "$1"',
    positionals: [name],
  });
}

/**
 * The `docker run` argv for an interactive `opencode auth login` in a throwaway
 * container. Mounts the opencode-config volume so the written `auth.json`
 * persists, and sets `OPENCODE_CONFIG_DIR` so config writes land in the volume
 * too. `opencode auth login` is interactive (provider picker); `extraArgs` are
 * appended verbatim (e.g. `['--provider', 'anthropic']`).
 *
 * `DISPLAY` is blanked for the same reason as the claude/codex login: the image
 * bakes `DISPLAY=:1` (a VNC X server) and opencode must not try to open a
 * browser there — forcing the terminal URL/paste-code flow.
 */
export function buildOpencodeLoginRunArgv(opts: {
  volume: string;
  image: string;
  extraArgs: string[];
  /** Lets the caller remove the container when it abandons the login (see signInToOpencode). */
  containerName?: string;
}): string[] {
  const term = process.env['TERM'] ?? 'xterm-256color';
  return [
    'run',
    '-it',
    '--rm',
    ...(opts.containerName ? ['--name', opts.containerName] : []),
    '-e',
    `TERM=${term}`,
    '-e',
    'DISPLAY=',
    ...Object.entries(OPENCODE_BOX_RUN_ENV).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v',
    `${opts.volume}:${CONTAINER_OPENCODE_DIR}`,
    '--user',
    CONTAINER_USER,
    opts.image,
    'opencode',
    'auth',
    'login',
    // A plugin in the synced config can hang `auth login` before it prints
    // anything (seen with a session plugin on opencode 1.19); a login needs none.
    ...(opts.extraArgs.includes('--pure') ? [] : ['--pure']),
    ...opts.extraArgs,
  ];
}

/**
 * Run an interactive docker argv (from {@link buildOpencodeLoginRunArgv}) with
 * the user's terminal attached. Returns the exit code; a null status is
 * reported as 1.
 */
export function runInteractiveOpencodeLogin(dockerArgv: string[]): { exitCode: number } {
  const child = spawnSync('docker', dockerArgv, { stdio: 'inherit' });
  return { exitCode: child.status ?? 1 };
}

/**
 * True when the opencode-config volume already holds an `auth.json` (at the
 * data-dir root). Used to skip the first-run sign-in offer when an earlier box
 * / `agentbox opencode login` already authenticated.
 */
export async function volumeHasOpencodeAuth(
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
    'test -e /dst/auth.json',
  ]);
  return res.exitCode === 0;
}

export interface OpencodeSessionInfo {
  running: boolean;
  sessionName: string;
  /** ISO-8601 timestamp from tmux's `#{session_created}`, or null when not running. */
  startedAt: string | null;
}

/**
 * Best-effort: returns `{ running: false, …, startedAt: null }` for any
 * non-zero exit from `tmux has-session`. Mirrors `codexSessionInfo`.
 */
export async function opencodeSessionInfo(
  container: string,
  sessionName?: string,
): Promise<OpencodeSessionInfo> {
  const name = sessionName ?? DEFAULT_OPENCODE_SESSION;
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
