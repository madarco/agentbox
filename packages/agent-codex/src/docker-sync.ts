import { spawnSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import {
  buildTermSafeTmuxExec,
  buildTmuxSessionArgs,
  dockerEnvByName,
  CONTAINER_USER,
  hostRsyncStep,
  ensureVolume,
  volumeExists,
  createDockerSyncTransport,
  boxAccountForContainer,
  sessionForwardEnv,
  withSessionLlmProxy,
  localDockerRun,
  type DockerRun,
} from '@agentbox/sandbox-docker';
import { ensureAgentInstalled, AgentInstallError, resolveAgentSpec } from '@agentbox/sandbox-core';
import {
  agentPushExcludes,
  DOCKER_HOST_ALIAS,
  requireAgentCredential,
  type LoopbackEndpoint,
  agentLaunchFlags,
  BOX_INSTRUCTIONS_BEGIN,
  BOX_INSTRUCTIONS_END,
} from '@agentbox/core';
import {
  mergeCodexConfigForBox,
  sanitizeCodexConfigForBox,
  MINIMAL_TRUSTED_CODEX_CONFIG,
} from './box-config.js';

/**
 * Codex support mirrors the Claude support in `claude.ts`, trimmed for what
 * Codex actually has: a synced `~/.codex` config volume, a detachable tmux
 * session, and `codex login`. Codex plugins ride the config sync (git
 * marketplaces + `plugins/cache` + the `.tmp/marketplaces` snapshots; box
 * `config.toml` is merge-reconciled, not overwritten) — there is no
 * plugin-native-deps rebuild and no setup-skill seeding here.
 */
/**
 * The shared codex-config volume, FROM THE REGISTRY.
 *
 * It was a second copy of `spec.dockerVolume` — the same string written in
 * two places, which is how a fourth agent ends up half-wired. Derived now, so
 * there is one source and no drift test is needed to keep them equal.
 */
/**
 * The codex spec's static source — the ONE list both push transports render.
 *
 * The docker volume used to carry its own hardcoded copy of these flags, and
 * the two had drifted: the volume was still receiving `installation_id`,
 * `version.json`, `.codex-global-state.json(.bak)` and `.personality_migration`
 * (host-identity files the snapshot drops), while codex's newer databases —
 * `goals_*`, `memories_*`, `queue_*` and their `-wal`/`-shm` — were excluded by
 * neither, and shipped live into every box.
 */
const CODEX_SPEC = resolveAgentSpec('codex');
const CODEX_SPEC_PATH = CODEX_SPEC.staticPaths[0];

/** `--include` carve-ins, emitted BEFORE the excludes (first-match-wins). */
export function volumeIncludeFlags(path: typeof CODEX_SPEC_PATH): string {
  return (path?.include ?? []).map((p) => `--include=${p}`).join(' ');
}

/**
 * `--exclude` flags for the box's own volume. `'volume'`, not `'snapshot'`:
 * the volume IS this box's credential store, so `auth.json` must land in it.
 * `/config.toml` is docker-only — `reconcileVolumeCodexConfig` writes it.
 */
export function volumeExcludeFlags(): string {
  const derived = CODEX_SPEC_PATH ? agentPushExcludes(CODEX_SPEC, CODEX_SPEC_PATH, 'volume') : [];
  return ['/config.toml', ...derived].map((p) => `--exclude=${p}`).join(' ');
}

/**
 * Purge what an OLDER sync already copied in. Same list as the excludes, minus
 * the anchored/carve-in patterns. Anchored ones are skipped on purpose even
 * when they name a plain root path (`/ipc`): those are runtime sockets and
 * locks, and this volume is shared by every codex box, so a running box's
 * in-box codex may own a live copy right now.
 */
export function volumePurgeCommand(): string {
  const derived = CODEX_SPEC_PATH ? agentPushExcludes(CODEX_SPEC, CODEX_SPEC_PATH, 'volume') : [];
  const paths = derived.filter((p) => p !== '.tmp' && !p.startsWith('/')).map((p) => `/dst/${p}`);
  return `rm -rf ${paths.join(' ')}`;
}

/**
 * The helper-container script that copies the host `~/.codex` (bind-mounted
 * read-only at `/src`) into the codex-config volume at `/dst`.
 *
 * `hasAgents`: the host uses the shared `~/.agents` dir, so `skills` is
 * excluded and purged (see {@link ensureCodexVolume}).
 */
export function buildCodexVolumeSyncScript(
  hasAgents: boolean,
  opts: { namedAccount?: boolean } = {},
): string {
  const skillsExclude = hasAgents ? ' --exclude=skills' : '';
  // A named LLM account's volume never gets the host's login: it is the
  // owner's default account, and one more copy is one more holder a refresh
  // can revoke (llm-accounts Phase 0).
  const credentialExclude = opts.namedAccount
    ? ` --exclude=/${requireAgentCredential(resolveAgentSpec('codex')).boxRelPath}`
    : '';
  const skillsPurge = hasAgents
    ? ' && { [ -d /dst/skills ] && find /dst/skills -mindepth 1 -maxdepth 1 ! -name .system -exec rm -rf {} + || true; }'
    : '';
  // --exclude=hooks.json: the AgentBox activity hooks file is box-owned
  // (placed from codex's `seeds` declaration); never let the host copy clobber it.
  // --exclude=/config.toml (anchored — plugin repos legitimately contain
  // files named config.toml): box config is owned by
  // reconcileVolumeCodexConfig (sanitize + merge), never rsynced — copying
  // the host file here would wipe box-side `codex plugin add`/`mcp add`
  // state before the merge could read it.
  // The `.tmp/marketplaces` includes come FIRST (rsync filter rules are
  // first-match-wins): git-marketplace snapshots must reach the box or
  // in-box `codex plugin` breaks; `/.tmp/*` then drops `.tmp`'s other
  // children (the heavy desktop-app payloads) and the unanchored `.tmp`
  // still blocks nested `.tmp` dirs elsewhere.
  // The session-state DBs / indexes are excluded so a teleported session
  // resumes at /workspace (Codex reads the cwd from state_*.sqlite's threads
  // index, which it backfills from the box's rollouts) and the host's
  // cross-project Codex history doesn't leak into the box.
  // The trailing `rm -rf` purges anything a PREVIOUS sync (before these
  // excludes) already copied into the shared volume — rsync without
  // --delete only adds/updates. The globs are no-ops with `-f` when absent,
  // and never touch box-owned `sessions/` (the teleported rollouts) or
  // `hooks.json`. `.tmp` gets a selective purge that keeps `marketplaces/`.
  // Heavy host-only artifacts are also excluded (mirrors the codex spec in
  // sandbox-core's registry): `packages` (macOS standalone release binaries —
  // the in-box codex is npm-installed), `plugins/.plugin-appserver` (the
  // platform-specific plugin app-server runtime), `computer-use` (the macOS
  // `Codex Computer Use.app` bundle), `archived_sessions` (host history), and
  // the regenerable caches (`tmp`, `cache`, `vendor_imports`, `sqlite`,
  // `models_cache.json`). Without these the shared volume balloons to
  // ~1.5 GB and every create's rsync crawls.
  return (
    hostRsyncStep(
      `${volumeIncludeFlags(CODEX_SPEC_PATH)} ${volumeExcludeFlags()}${skillsExclude}${credentialExclude} /src/ /dst/`,
    ) +
    ` && ${volumePurgeCommand()}` +
    ' && { [ -d /dst/.tmp ] && find /dst/.tmp -mindepth 1 -maxdepth 1 ! -name marketplaces -exec rm -rf {} + || true; }' +
    skillsPurge +
    ' && chown -R 1000:1000 /dst'
  );
}

export const SHARED_CODEX_VOLUME = resolveAgentSpec('codex').dockerVolume;
export const DEFAULT_CODEX_SESSION = 'codex';
/** Workspace inside the box, same as for claude. */
const CONTAINER_CODEX_DIR = '/home/vscode/.codex';
/**
 * Image-baked copy of the AgentBox Codex activity hooks (Dockerfile.box COPYs
 * `scripts/agentbox-codex-hooks.json` here). The generic seeder copies it
 * into the codex-config volume as `~/.codex/hooks.json`.
 */
/**
 * Image-baked box "system prompt": operational facts about the sandbox (it's a
 * container, `/workspace` is a per-box worktree, push/PR/cp go through the host
 * relay, identity in `/etc/agentbox/box.env`). Installed at this path on every
 * provider (Dockerfile.box COPY for docker/daytona; the cloud install scripts
 * copy it here too). {@link buildCodexAgentsOverrideScript} folds it into
 * `~/.codex/AGENTS.override.md` so the in-box Codex agent reads the same facts
 * Claude gets — Codex has no `/etc`-level memory slot of its own.
 */
export const BOX_SYSTEM_PROMPT_PATH = '/etc/claude-code/CLAUDE.md';
/** Marks our generated override so we never fold our own output back in. */
const CODEX_OVERRIDE_SENTINEL = '<!-- agentbox:box-facts (generated; edit AGENTS.md instead) -->';
/**
 * Stdout marker the generator prints ONLY after it actually writes the override.
 * Callers key their "seeded" log off this (not just exit 0), since the script
 * also exits 0 in the no-op case where the box-facts file is absent.
 */
export const CODEX_OVERRIDE_WROTE_MARKER = 'agentbox:codex-override-written';

/**
 * Build the `sh` snippet that (re)generates `<codexHome>/AGENTS.override.md` =
 * sentinel + box facts ({@link BOX_SYSTEM_PROMPT_PATH}) + the user's own global
 * Codex instructions. Codex loads the first non-empty of
 * `AGENTS.override.md` then `AGENTS.md` from CODEX_HOME (first-match-wins, no
 * concat, no `@import`), so to be additive we must own the override and fold the
 * user's content in below the facts.
 *
 * Idempotent: a sentinel on line 1 distinguishes our file from a user-authored
 * one, so re-runs don't fold our own output back in (no feedback loop). The
 * user's global — `AGENTS.md`, or a hand-authored `AGENTS.override.md` — is
 * folded in beneath the box facts. Because the host `~/.codex` is re-synced
 * before each seed (docker) the user's source is restored every create, so the
 * fold is stable across runs; the sentinel-only file is regenerated from that
 * fresh source. Box facts are read fresh too, so an image upgrade propagates on
 * the next create. No-op when the box-facts file is absent.
 *
 * Caller owns the file afterwards (docker chowns to uid 1000; the cloud path
 * runs the script as `vscode`, so ownership is already correct). `codexHome` is
 * `/dst` for the docker volume-seed container and `$HOME/.codex` in-box.
 */
export function buildCodexAgentsOverrideScript(codexHome: string): string {
  // `codexHome` is a build-time constant from our own callers, never user input.
  return [
    'set -e',
    `BOX=${BOX_SYSTEM_PROMPT_PATH}`,
    '[ -f "$BOX" ] || exit 0',
    `DIR=${codexHome}`,
    'OVR="$DIR/AGENTS.override.md"',
    'AGT="$DIR/AGENTS.md"',
    `SENTINEL='${CODEX_OVERRIDE_SENTINEL}'`,
    'UC=""',
    'if [ -f "$OVR" ] && ! head -n1 "$OVR" | grep -qF "$SENTINEL"; then',
    '  UC=$(cat "$OVR")',
    'elif [ -f "$AGT" ]; then',
    '  UC=$(cat "$AGT")',
    'fi',
    'mkdir -p "$DIR"',
    'TMP="$OVR.agentbox.tmp"',
    '{',
    '  printf \'%s\\n\' "$SENTINEL"',
    // The box owner's own instructions (a marked block at the end) stay out:
    // codex gets them from its box-local `/etc/codex/config.toml`, and on
    // docker this file lands in the config volume every box shares.
    `  sed '/^${BOX_INSTRUCTIONS_BEGIN}$/,/^${BOX_INSTRUCTIONS_END}$/d' "$BOX"`,
    '  if [ -n "$UC" ]; then',
    "    printf '\\n\\n'",
    '    printf \'%s\\n\' "$UC"',
    '  fi',
    '} > "$TMP"',
    'mv "$TMP" "$OVR"',
    // Printed only on a real write; the early `exit 0` (box facts absent) skips
    // it, so callers can distinguish "wrote" from "no-op" on a 0 exit.
    `printf '%s\\n' '${CODEX_OVERRIDE_WROTE_MARKER}'`,
  ].join('\n');
}

export interface CodexConfigSpec {
  /** Resolved Docker volume name mounted at /home/vscode/.codex. */
  volume: string;
}

export function resolveCodexVolume(opts: { isolate: boolean; boxId: string }): CodexConfigSpec {
  if (opts.isolate) {
    return { volume: `${SHARED_CODEX_VOLUME}-${opts.boxId}` };
  }
  return { volume: SHARED_CODEX_VOLUME };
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
 * alphabet gets wrapped. Mirrors the helper in claude.ts (not exported there).
 */
function shQuote(arg: string): string {
  if (arg.length === 0) return `''`;
  if (/^[A-Za-z0-9_\-./=:@%+,]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface EnsureCodexVolumeOptions {
  /**
   * When true and the host's ~/.codex exists, rsync host -> volume on every
   * call. Additive (no `--delete`): host files win on overlap, box-only files
   * (e.g. an `auth.json` written by an in-box `codex login`) are preserved.
   * `config.toml` is the exception — never rsynced; reconcileVolumeCodexConfig
   * rewrites it as sanitized-host + box-only entries merged.
   */
  syncFromHost: boolean;
  /** Image used by the throwaway sync helper container (the box image). */
  image: string;
  /** A NAMED LLM account's volume: never copy the host's `auth.json` into it. */
  account?: string;
}

export interface EnsureCodexVolumeResult {
  /** True only the very first time the volume is created (on this host). */
  created: boolean;
  /** True when the rsync helper ran (syncFromHost was true AND host ~/.codex existed). */
  synced: boolean;
  /** Host-loopback model endpoints rewritten to `host.docker.internal` (#403). */
  loopbackEndpoints: LoopbackEndpoint[];
}

/**
 * Ensure the codex-config volume exists, then (when {@link
 * EnsureCodexVolumeOptions.syncFromHost} is true and the host has a `~/.codex`)
 * rsync host -> volume via a throwaway helper container. The host is treated as
 * authoritative — same model as {@link import('./claude.js').ensureClaudeVolume}.
 *
 * Rollout transcripts (`sessions/`), logs (`log/`) and shell history
 * (`history.jsonl`) are excluded: large, box-irrelevant, and not something the
 * in-box codex needs seeded.
 *
 * Codex's session-state DBs and indexes are also excluded:
 *   - `state_*.sqlite*` is the `threads` INDEX over the rollout files
 *     (id -> rollout_path, cwd, title, git, ...). Codex reads the resume cwd
 *     from `threads.cwd`, so seeding the host copy made a teleported session
 *     resume at its *host* cwd and pop Codex's "Choose working directory"
 *     prompt — overriding the cwd we rewrite in the rollout. The index is a
 *     derived cache (Codex backfills it from the rollouts present, see the
 *     `backfill_state` table), so the box rebuilds it from the one teleported
 *     rollout (already rewritten to /workspace) -> no prompt.
 *   - `logs_*.sqlite*`, `session_index.jsonl`,
 *     `external_agent_session_imports.json`, `shell_snapshots/` are likewise
 *     host-session runtime state, not config. Excluding them also stops the
 *     host's entire cross-project Codex history from leaking into every box.
 * Config / auth / extensions (`config.toml`, `auth.json`, `prompts/`, `skills/`,
 * `plugins/`, `rules/`, `memories/`) are still synced.
 *
 * When there is nothing to sync the volume root is still `chown`ed to uid 1000
 * so a throwaway `codex login` container (running as `vscode`) can write
 * `auth.json` into a freshly created, otherwise root-owned volume.
 */
export async function ensureCodexVolume(
  spec: CodexConfigSpec,
  opts: EnsureCodexVolumeOptions,
): Promise<EnsureCodexVolumeResult> {
  const existed = await volumeExists(spec.volume);
  await ensureVolume(spec.volume);
  const created = !existed;

  const hostCodex = join(homedir(), '.codex');
  const willSync = opts.syncFromHost && (await pathExists(hostCodex));
  if (willSync) {
    // Skills handling depends on whether the host uses the shared ~/.agents dir.
    // WITH ~/.agents: ~/.codex/skills/<x> are symlinks into ~/.agents/skills,
    //   which the box mounts from its own volume (agents.ts) — codex reads
    //   ~/.agents/skills directly, so the per-codex copies are redundant.
    //   Exclude `skills` (also dodges an rsync "could not make way for new
    //   symlink" failure when the shared volume holds them as real dirs from an
    //   earlier deref) and `find`-purge those stale non-system dirs, keeping
    //   codex's runtime-managed `.system`.
    // WITHOUT ~/.agents: the user keeps real skills directly under
    //   ~/.codex/skills — sync them as-is (no exclude, no purge) so they reach
    //   the box (the box has no ~/.agents volume to fall back on).
    const hasAgents = await pathExists(join(homedir(), '.agents'));
    await execa('docker', [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${spec.volume}:/dst`,
      '-v',
      `${hostCodex}:/src:ro`,
      opts.image,
      'sh',
      '-c',
      buildCodexVolumeSyncScript(hasAgents, { namedAccount: opts.account !== undefined }),
    ]);
    const { loopbackEndpoints } = await reconcileVolumeCodexConfig(spec.volume, opts.image);
    return { created, synced: true, loopbackEndpoints };
  }

  // No host ~/.codex to sync — still make the (possibly freshly created,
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
  // Even with nothing to sync, pre-trust /workspace so a Codex user with no host
  // ~/.codex/config.toml doesn't hit the trust prompt. reconcileVolumeCodexConfig
  // merges the minimal trusted config into whatever the box already has.
  if (!(await pathExists(join(hostCodex, 'config.toml')))) {
    await reconcileVolumeCodexConfig(spec.volume, opts.image);
  }
  return { created, synced: false, loopbackEndpoints: [] };
}

/**
 * Regenerate `~/.codex/AGENTS.override.md` in the codex-config volume so the
 * in-box Codex agent picks up the box "system prompt" ({@link
 * BOX_SYSTEM_PROMPT_PATH}). Runs in a throwaway container with the volume at
 * `/dst`; reads the box-facts file from the image's own fs and any user global
 * from the volume. Must run AFTER {@link ensureCodexVolume} (the host rsync) so
 * the user's synced `AGENTS.md`/override is in place to fold in. Best-effort —
 * never fail box creation. See {@link buildCodexAgentsOverrideScript}.
 */
export async function seedCodexAgentsOverride(
  volume: string,
  image: string,
): Promise<{ seeded: boolean }> {
  try {
    const { stdout } = await execa('docker', [
      'run',
      '--rm',
      '--user',
      '0',
      '-v',
      `${volume}:/dst`,
      image,
      'sh',
      '-c',
      buildCodexAgentsOverrideScript('/dst') + '\nchown 1000:1000 "$OVR" 2>/dev/null || true',
    ]);
    return { seeded: stdout.includes(CODEX_OVERRIDE_WROTE_MARKER) };
  } catch {
    return { seeded: false };
  }
}

/**
 * Shell snippet that deletes marketplace artifacts the merged config no longer
 * references: `plugins/cache/<name>` (installed-plugin payloads — the host's
 * desktop-app caches carry macOS junk) and `.tmp/marketplaces/<name>` (snapshot
 * checkouts, incl. codex's transient `.staging`). Keep-set names are
 * shell-quoted; an empty keep-set purges everything (no marketplaces
 * configured ⇒ nothing to keep). Exported for unit tests.
 */
export function buildCodexOrphanPurgeScript(keptMarketplaces: string[]): string {
  const keepFlags = keptMarketplaces.map((n) => `! -name ${shQuote(n)}`).join(' ');
  const purgeDir = (dir: string): string =>
    `{ [ -d ${dir} ] && find ${dir} -mindepth 1 -maxdepth 1` +
    (keepFlags.length > 0 ? ` ${keepFlags}` : '') +
    ` -exec rm -rf {} + || true; }`;
  return `${purgeDir('/dst/plugins/cache')} && ${purgeDir('/dst/.tmp/marketplaces')}`;
}

/**
 * Reconcile the box's `~/.codex/config.toml` in the codex-config volume: the
 * sanitized host config ({@link sanitizeCodexConfigForBox} — drops
 * desktop-Codex.app MCP servers, the macOS `notify` helper, local-source
 * marketplaces) is the base, and the box's existing config is folded in
 * additively ({@link mergeCodexConfigForBox}) so in-box `codex plugin add` /
 * `codex mcp add` / bootstrapped marketplaces survive re-syncs. The rsync in
 * {@link ensureCodexVolume} deliberately excludes `config.toml`; this function
 * is the file's sole writer.
 *
 * Afterwards, in the same helper container, marketplace caches/snapshots not
 * referenced by the *merged* config are purged (the merged set — not the
 * sanitize set — so marketplaces installed in-box keep their caches).
 *
 * Best-effort throughout: on a host-config parse failure the minimal trusted
 * config is the base (fail closed: the raw host text could carry MCP servers
 * and keys), merged with the box's own; on any container error the volume is
 * left as-is. The first reconcile of a volume also drops the MCP servers an
 * older sync copied from the host (a marker makes it once).
 */
async function reconcileVolumeCodexConfig(
  volume: string,
  image: string,
): Promise<{ reconciled: boolean; loopbackEndpoints: LoopbackEndpoint[] }> {
  try {
    // Read the box's current config first — the merge input, and the fallback
    // decider when the host config doesn't parse.
    // The first line says whether the volume had its one-time MCP scrub.
    const boxRead = await execa(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${volume}:/dst`,
        image,
        'sh',
        '-c',
        `if [ -e /dst/${MCP_SCRUB_MARKER} ]; then echo scrubbed; else echo fresh; fi; cat /dst/config.toml`,
      ],
      { reject: false },
    );
    const [markerLine, ...rest] = boxRead.stdout.split('\n');
    const scrubbed = markerLine === 'scrubbed';
    const boxText = boxRead.exitCode === 0 ? rest.join('\n') : null;

    const hostConfig = join(homedir(), '.codex', 'config.toml');
    // No host config: merge the minimal /workspace-pre-trust config into
    // whatever the box has, so a Codex user without a host config.toml doesn't
    // hit the "trust this folder?" prompt and box-side state still survives.
    let base: string;
    let loopbackEndpoints: LoopbackEndpoint[] = [];
    if (!(await pathExists(hostConfig))) {
      base = MINIMAL_TRUSTED_CODEX_CONFIG;
    } else {
      const hostText = await readFile(hostConfig, 'utf8');
      try {
        // Host-originated loopback endpoints become host.docker.internal here,
        // BEFORE the merge, so box-only providers are never rewritten (#403).
        const sanitized = sanitizeCodexConfigForBox(hostText, homedir(), {
          loopbackHost: DOCKER_HOST_ALIAS,
        });
        base = sanitized.text;
        loopbackEndpoints = sanitized.loopbackEndpoints;
      } catch {
        // Host TOML doesn't parse, so nothing in it can be checked: fail
        // closed. The raw host text would carry its MCP servers and keys into
        // the volume. Use the minimal trusted config as the base; the merge
        // below keeps the box's own settings and only ctl's MCP entries.
        base = MINIMAL_TRUSTED_CODEX_CONFIG;
      }
    }

    // A volume filled before boxes stopped receiving the host's MCP servers
    // still holds them: drop them once, then never touch the box's own.
    const merged = mergeCodexConfigForBox(base, boxText, { dropBoxMcp: !scrubbed });
    await writeVolumeCodexConfig(volume, image, merged.text, merged.marketplaces);
    return { reconciled: true, loopbackEndpoints };
  } catch {
    return { reconciled: false, loopbackEndpoints: [] };
  }
}

/**
 * Write `config.toml` into the volume via a throwaway container, then (when a
 * keep-set is known) purge orphaned marketplace dirs in the same shell. `-i`
 * keeps stdin attached so execa's `input` reaches `cat`; without it the
 * container gets immediate EOF and `>` truncates config.toml to empty. Write
 * to a temp file then `mv` so a partial/failed write never clobbers the
 * existing copy.
 */
/** Marks a codex volume whose host-copied MCP servers were dropped (once). */
const MCP_SCRUB_MARKER = '.agentbox-mcp-scrubbed-v1';

async function writeVolumeCodexConfig(
  volume: string,
  image: string,
  text: string,
  keptMarketplaces: string[] | null,
): Promise<void> {
  const purge =
    keptMarketplaces === null ? '' : ` && ${buildCodexOrphanPurgeScript(keptMarketplaces)}`;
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
      'cat > /dst/config.toml.tmp && chown 1000:1000 /dst/config.toml.tmp && ' +
        'mv /dst/config.toml.tmp /dst/config.toml' +
        ` && touch /dst/${MCP_SCRUB_MARKER}` +
        purge,
    ],
    { input: text },
  );
}

export interface CodexMountResult {
  /** Docker -v spec strings to append to runBox(extraVolumes). */
  extraVolumes: string[];
  /** Env vars to forward into the container; only keys set + non-empty on the host. */
  env: Record<string, string>;
  volumeName: string;
}

// Forwarded from the host's `process.env` into the box at `docker run -e` time
// (and re-forwarded by `startCodexSession` at `docker exec -e` time). Codex
// stores the selected model in `~/.codex/config.toml`, not the environment, so
// the API key is the only thing worth forwarding.
export const CODEX_FORWARDED_ENV_KEYS = ['OPENAI_API_KEY'] as const;

export function buildCodexMounts(
  spec: CodexConfigSpec,
  hostEnv: NodeJS.ProcessEnv,
): CodexMountResult {
  const env: Record<string, string> = {};
  for (const k of CODEX_FORWARDED_ENV_KEYS) {
    const v = hostEnv[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  return {
    extraVolumes: [`${spec.volume}:${CONTAINER_CODEX_DIR}`],
    env,
    volumeName: spec.volume,
  };
}

export class CodexSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexSessionError';
  }
}

export interface EnsureCodexInstalledResult {
  /**
   * True when codex had to be installed just now — i.e. it was absent from the
   * box image. Happens for boxes created from a checkpoint image captured
   * before Codex was baked into the base image, or from an older base image.
   */
  installed: boolean;
}

/**
 * Make sure the `codex` binary is on PATH inside the box. Codex is baked into
 * the current base image, but a box created from a **checkpoint** image (a
 * frozen snapshot — see docs/create-and-checkpoints.md) captured before Codex
 * support, or from an older base image, won't have it. In that case we
 * `npm install -g @openai/codex` into the box's writable layer (persists across
 * stop/start, wiped on destroy), mirroring how `--with-playwright` installs at
 * create time.
 *
 * Fast no-op (one `command -v`) when codex is already present — the case for
 * every box built from the current base image. Throws {@link CodexSessionError}
 * when codex is absent *and* the install fails.
 */
export async function ensureCodexInstalled(
  container: string,
  opts: { onProgress?: (line: string) => void } = {},
): Promise<EnsureCodexInstalledResult> {
  try {
    // The box's account decides which login an install seeds (never the
    // owner's default into a box on a named account).
    const account = await boxAccountForContainer('codex', container);
    return await ensureAgentInstalled(createDockerSyncTransport({ container }), 'codex', {
      ...opts,
      ...(account ? { account } : {}),
    });
  } catch (err) {
    // Rewrap so the CLI's existing `instanceof CodexSessionError` catch sites
    // keep working — this function's contract is unchanged.
    if (err instanceof AgentInstallError) throw new CodexSessionError(err.message);
    throw err;
  }
}

export interface StartCodexSessionOptions {
  container: string;
  codexArgs: string[];
  sessionName?: string;
}

/**
 * Start a detached tmux session running the Codex CLI inside the container.
 * Survives client disconnects; reattach via {@link buildCodexAttachArgv}. The
 * shared {@link buildTmuxSessionArgs} remaps the prefix (Ctrl+a / Ctrl+b) and
 * hides the inner status bar, exactly as for the claude session.
 */
// The flags codex needs to load the hooks.json its `seeds` declaration places.
// Data on the registry row (`AgentSyncSpec.launchFlags`) rather than a constant
// here, because the cloud launcher needs the identical prefix and previously had
// no way to know about it — codex ran bare on every cloud box.

export async function startCodexSession(opts: StartCodexSessionOptions): Promise<void> {
  const sessionName = opts.sessionName ?? DEFAULT_CODEX_SESSION;
  const flags = agentLaunchFlags(resolveAgentSpec('codex'));
  const cmd = await withSessionLlmProxy(
    'codex',
    opts.container,
    ['codex', ...flags, ...opts.codexArgs].map(shQuote).join(' '),
  );
  const term = process.env['TERM'] ?? 'xterm-256color';
  const envFlags: string[] = ['-e', `TERM=${term}`];
  const hostForwarded: Record<string, string> = {};
  for (const k of CODEX_FORWARDED_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string' && v.length > 0) hostForwarded[k] = v;
  }
  // A box on a named account must not get the host's key back at exec time.
  for (const [k, v] of Object.entries(
    await sessionForwardEnv('codex', opts.container, hostForwarded),
  )) {
    envFlags.push('-e', `${k}=${v}`);
  }
  // Values by name, off the argv: they include API keys (#437-6).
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
    throw new CodexSessionError(
      `tmux is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/codex.*not found|exec: "codex"/i.test(stderr)) {
    throw new CodexSessionError(
      `codex is missing from the box image. Rebuild with: docker rmi agentbox/box:dev && retry.`,
    );
  }
  if (/duplicate session/i.test(stderr)) {
    throw new CodexSessionError(
      `a tmux session "${sessionName}" already exists in ${opts.container}; use \`agentbox codex attach\` to reattach.`,
    );
  }
  throw new CodexSessionError(
    `failed to start codex session in ${opts.container}: ${stderr.trim() || `exit ${String(result.exitCode)}`}`,
  );
}

/**
 * The `docker` argv that attaches an interactive terminal to a box's Codex
 * tmux session. Mirrors {@link import('./claude.js').buildClaudeAttachArgv}.
 */
export function buildCodexAttachArgv(container: string, sessionName?: string): string[] {
  const name = sessionName ?? DEFAULT_CODEX_SESSION;
  return buildTermSafeTmuxExec({
    container,
    user: CONTAINER_USER,
    tmuxScript: 'exec tmux attach -t "$1"',
    positionals: [name],
  });
}

/**
 * The `docker run` argv for an interactive `codex login` in a throwaway
 * container. Mounts the codex-config volume at `~/.codex` so the written
 * credentials persist. Defaults to `--device-auth` — the headless device-code
 * flow (prints a URL + one-time code, no localhost callback to publish) — which
 * is the only OAuth flow that works cleanly from inside a container. Explicit
 * `extraArgs` (e.g. `['--api-key']`) override the default verbatim.
 *
 * `DISPLAY` is blanked for the same reason as the claude login: the image bakes
 * `DISPLAY=:1` (a VNC X server) and codex must not try to open a browser there.
 */
export function buildCodexLoginRunArgv(opts: {
  volume: string;
  image: string;
  extraArgs: string[];
}): string[] {
  const term = process.env['TERM'] ?? 'xterm-256color';
  const loginArgs = opts.extraArgs.length > 0 ? opts.extraArgs : ['--device-auth'];
  return [
    'run',
    '-it',
    '--rm',
    '-e',
    `TERM=${term}`,
    '-e',
    'DISPLAY=',
    '-v',
    `${opts.volume}:${CONTAINER_CODEX_DIR}`,
    '--user',
    CONTAINER_USER,
    opts.image,
    'codex',
    'login',
    ...loginArgs,
  ];
}

/**
 * The `docker run` argv for codex's native BROWSER login (`codex login`, no
 * `--device-auth`) in a throwaway, named container: codex listens on
 * `127.0.0.1:<port>` inside it and prints an authorize URL whose
 * `redirect_uri` is that port, which the host carries in (see
 * `runLoopbackLogin` in `@agentbox/cli-kit`). The name is how the host dials
 * the container's loopback and removes it whatever happens.
 *
 * Not interactive: the flow completes in the browser, so no `-i`/`-t`.
 * `BROWSER=true` keeps codex from handing the URL to the image's
 * `agentbox-open` shim (`$BROWSER`/`xdg-open`); the host shows and opens it.
 */
export function buildCodexBrowserLoginRunArgv(opts: {
  volume: string;
  image: string;
  container: string;
}): string[] {
  return [
    'run',
    '--rm',
    '--name',
    opts.container,
    '-e',
    'DISPLAY=',
    '-e',
    'BROWSER=true',
    '-v',
    `${opts.volume}:${CONTAINER_CODEX_DIR}`,
    '--user',
    CONTAINER_USER,
    opts.image,
    'codex',
    'login',
  ];
}

/**
 * The codex-config volume's `auth.json` as text, or null when it has none.
 * Held in memory only, to tell a fresh login from the one already there.
 */
export async function readCodexVolumeAuth(
  volume: string,
  image: string,
  run: DockerRun = localDockerRun,
): Promise<string | null> {
  const res = await run([
    'run',
    '--rm',
    '--user',
    CONTAINER_USER,
    '-v',
    `${volume}:/dst`,
    image,
    'sh',
    '-c',
    'test -f /dst/auth.json && cat /dst/auth.json',
  ]);
  return res.exitCode === 0 ? res.stdout : null;
}

/** True when an `auth.json` holds a ChatGPT login (tokens with a refresh token), not an API key alone. */
export function isCodexChatgptAuth(text: string): boolean {
  try {
    const auth = JSON.parse(text) as { tokens?: { refresh_token?: unknown } } | null;
    const rt = auth?.tokens?.refresh_token;
    return typeof rt === 'string' && rt.length > 0;
  } catch {
    return false;
  }
}

/**
 * Run an interactive docker argv (from {@link buildCodexLoginRunArgv}) with the
 * user's terminal attached. Returns the exit code; a null status is reported
 * as 1.
 */
export function runInteractiveCodexLogin(dockerArgv: string[]): { exitCode: number } {
  const child = spawnSync('docker', dockerArgv, { stdio: 'inherit' });
  return { exitCode: child.status ?? 1 };
}

/**
 * True when the codex-config volume already holds an `auth.json`. Used to skip
 * the first-run sign-in offer when an earlier box / `agentbox codex login`
 * already authenticated.
 */
export async function volumeHasCodexAuth(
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

export interface CodexSessionInfo {
  running: boolean;
  sessionName: string;
  /** ISO-8601 timestamp from tmux's `#{session_created}`, or null when not running. */
  startedAt: string | null;
}

/**
 * Best-effort: returns `{ running: false, …, startedAt: null }` for any
 * non-zero exit from `tmux has-session`. Mirrors `claudeSessionInfo`.
 */
export async function codexSessionInfo(
  container: string,
  sessionName?: string,
): Promise<CodexSessionInfo> {
  const name = sessionName ?? DEFAULT_CODEX_SESSION;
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
