import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { execa } from 'execa';
import { ConfigError, loadConfig } from '@agentbox/ctl';
import { skipWebProxyAlias } from './direct-web-url.js';
import {
  AGENT_SYNC_SPECS,
  applyOwnerBoxInstructions,
  borrowedCredentialCarry,
  findAgentSpec,
  makeSyncContext,
  relayPort,
  syncAgentboxSshConfig,
  CarryCopyError,
  withPerBoxCarry,
  type AgentSyncSpec,
  accountEnvPolicy,
  applyAccountEnv,
  isRealAgentCredential,
  readCredentialBackup,
  resolveAgentSpec,
  resolveCarryAll,
  GIT_MODE_EXCLUDE_DIRS,
  STATE_DIR,
  repoKeyAtEdge,
  type RegistrationOrigin,
} from '@agentbox/sandbox-core';
import { DEFAULT_BOX_RELAY_PORT } from '@agentbox/relay';
import { loadEffectiveConfig, stripRepoUrlCredentials } from '@agentbox/config';
import { BOX_GITCONFIG_PATH } from './sync/box-gitconfig.js';
import { makeDockerSync } from './sync/docker-sync.js';
import {
  buildAgentsMounts,
  resolveAgentsVolume,
  type AgentsMountResult,
} from './sync/agents/skills.js';
import {
  type BoxLimitSpec,
  containerExists,
  dockerInfo,
  dockerStorageDriver,
  ensureVolume,
  execInBox,
  publishedHostPort,
  runBox,
} from './docker.js';
import { dockerVolumeName, launchDockerdDaemon } from './dockerd.js';
import { generateVncPassword, launchVncDaemon, VNC_CONTAINER_PORT } from './vnc.js';
import { setUpBoxSshd, SSH_CONTAINER_PORT } from './ssh.js';
import { WEB_CONTAINER_PORT } from './web.js';
import {
  detectGitRepos,
  GitWorktreeError,
  pickFreshBranchAcross,
  type DetectedGitRepo,
} from './git-worktree.js';
import {
  bindWorktrees,
  chownGitBindParents,
  collectRepoCarryOver,
  gitWorktreePathFor,
  regenerateRestoredWorktrees,
  removeInBoxWorktree,
  seedWorkspace,
  seedWorkspaceFromDir,
  type RepoCarryOver,
  type RestoreWorktreePlan,
} from './sync/in-box-git.js';
import {
  CONTAINER_EXPORT_MERGED,
  DEFAULT_ENV_PATTERNS,
  boxRunDirFor,
  copyHostFilesToBox,
  detectEngine,
} from './sync/host-export.js';
import {
  detectPortless,
  portlessAlias,
  portlessBrowserEnv,
  portlessGetUrl,
  portlessStartHint,
  BOX_PORTLESS_CA_PATH,
  hostPortlessCaPath,
} from './portless.js';
import { DEFAULT_BOX_IMAGE, ensureImage } from './image.js';
import {
  boxCredentialMount,
  emptyCredentialPlaceholder,
  ensureVolumeCredentialIsFile,
  hasBoxCredentialFile,
  removeBoxCredentialFiles,
  writeBoxCredentialFile,
} from './box-credentials.js';
import { volumeSettingsTarget } from './sync/settings-propagate.js';
import {
  readState,
  recordBox,
  removeBoxRecord,
  reserveProjectIndex,
  type BoxRecord,
  type GitWorktreeRecord,
} from './state.js';
import {
  accountConfigVolume,
  generateBoxId,
  accountSecretPath,
  isDefaultAccount,
  namedAccounts,
  ownerStampOf,
  primaryGitWorktree,
  providerWarning,
  type BoxRepoSource,
  type LifecycleStep,
  type LlmProxyRecord,
  type ResolvedGitIdentity,
  type ResolvedCarryEntry,
  type ResyncResult,
  type SkillSelection,
  type TenantScope,
} from '@agentbox/core';
import { createSnapshot, snapshotPathFor } from './snapshot.js';
import { resolveCheckpoint } from './checkpoint.js';
import { computeDockerContextFingerprint, readPreparedDockerState } from './prepared-state.js';
import { launchCtlDaemon } from './ctl.js';
import { writeBoxEnvFile } from './box-env.js';
import {
  requireAgentSyncModule,
  type AgentMountResult,
  type AgentVolumeChoice,
} from './sync/agents/module.js';
import { resolveAgentIsolation } from './agent-isolation.js';
import { ensureHomeOwnedByVscode } from './home-ownership.js';
import {
  ensureRelay,
  generateRelayToken,
  registerBoxWithRelay,
  rehydrateRelayRegistry,
} from './relay.js';
import {
  buildIdeMounts,
  cursorServerVolumeName,
  ensureIdeVolumes,
  repairIdeOwnership,
  vscodeServerVolumeName,
} from './vscode.js';

export interface CreateBoxOptions {
  /**
   * `box.credentialSync` resolved by the caller (CLI flag override included).
   * Undefined → fall back to the local config load below.
   */
  credentialSync?: boolean;
  /**
   * Which of the hub's library skills this box gets (`--skills`, `--skip-skills`,
   * `--no-skills`). Absent = all. Recorded on the box and its relay registration.
   */
  skills?: SkillSelection;
  /** Which of the hub's library MCP servers this box gets. Absent = its bindings alone. */
  mcp?: SkillSelection;
  /** See `CreateBoxRequest.tenant` in @agentbox/core. */
  tenant?: TenantScope;
  /** See `CreateBoxRequest.ownerUserId` in @agentbox/core. */
  ownerUserId?: string;
  createdByUserId?: string;
  triggeredByUserId?: string;
  workspacePath: string;
  name?: string;
  /**
   * Basis for the default name when `name` is absent and `workspacePath` isn't a
   * meaningful identity — see {@link defaultBoxName}. Mirrors `nameBasis` on
   * `CreateBoxRequest`.
   */
  nameBasis?: string;
  /**
   * Take a `cp -c` APFS clone of the host workspace into
   * `~/.agentbox/snapshots/<id>/` before seeding `/workspace`. Stabilizes the
   * source of the tar pipe in the non-git case (and the untracked-file
   * pipe in the git case) against host edits during create. Effectively a
   * no-op when a git worktree is detected — the worktree's tracked content
   * comes from `.git`, not from a workspace copy.
   */
  useSnapshot: boolean;
  /**
   * Start the box from a project checkpoint (the `--snapshot <ref>` path).
   * Resolved against `projectRoot` (or `workspacePath` when unset). The
   * checkpoint is a local Docker *image* tag now; the box is created with
   * `docker run <ckpt-image>` and inherits a populated `/workspace`. No
   * `seedWorkspace` runs in this path.
   */
  checkpointRef?: string;
  /**
   * Base ref the box's per-box branch is forked from (default: HEAD). Caller
   * is responsible for validation + any required fetch beforehand. Accepts
   * any ref `git rev-parse` resolves; passed verbatim to `git worktree add`.
   */
  fromBranch?: string;
  /**
   * Reuse an existing branch (root repo only) instead of forking a fresh
   * `agentbox/<name>`. The root worktree is created with `git worktree add
   * <wt> <branch>` (no `-b`), so git fails fast if the host already has
   * `<useBranch>` checked out. No host stash / untracked carry-over is
   * replayed — the box gets the branch's committed tip. Nested repos keep
   * their per-box `agentbox/<name>--<sub>` branches. Mutually exclusive with
   * `fromBranch` (enforced by the CLI).
   */
  useBranch?: string;
  /**
   * The repos to seed, resolved by the host (`CreateBoxRequest.repos`). Absent:
   * scan the workspace folder. Every entry must have a host `folder`: docker
   * seeds from a local checkout only.
   */
  repos?: BoxRepoSource[];
  /**
   * When starting from a checkpoint, merge the host's current branch into the
   * restored worktree and overlay the host's uncommitted/untracked changes
   * (box wins on conflict). Defaults to true. No effect on a non-checkpoint
   * fresh create (which already forks from HEAD + carry-over).
   */
  resyncOnStart?: boolean;
  image?: string;
  /** Try the registry before building the base image. Defaults to true. */
  allowPull?: boolean;
  /** Registry repo for the base-image pull. Defaults to `BOX_IMAGE_REGISTRY`; empty disables. */
  imageRegistry?: string;
  onLog?: (line: string) => void;
  /** A create step began (`CreateBoxRequest.onStep`); the caller owns the clock. */
  onStep?: (step: LifecycleStep) => void;
  /**
   * Which agents this box is FOR. When set, it is authoritative: only these
   * agents get a config volume, a mount, a credential seed, or a home dir, so a
   * `agentbox claude` box carries no codex/opencode credentials at all.
   *
   * When absent, we fall back to the historical behaviour (mount whatever the
   * host happens to have) so any caller not yet passing a selection keeps
   * working. An agent left out is not lost — `ensureAgentInstalled` adds it to
   * a live box on demand.
   */
  agents?: string[];
  /**
   * Other agents' host logins seeded as model auth for a service agent, at
   * each lender's own credential path (`AgentSyncSpec.modelAuth`). Already
   * validated against the agent's declaration by the caller.
   */
  borrowCredentials?: string[];
  /**
   * Named LLM account per agent, validated by the caller (llm-accounts
   * Phase 3). Such an agent mounts its account's config volume instead of the
   * shared (or isolated) one, and its launch env follows the account.
   */
  accounts?: Record<string, string>;
  /** The hub egress proxy, resolved by the caller (llm-accounts Phase 7). */
  llmProxy?: LlmProxyRecord;
  /** Committer identity resolved by the caller; used only when the box has none. */
  gitIdentity?: ResolvedGitIdentity;
  /**
   * Claude Code config volume. When omitted, defaults to `{ isolate: false }` —
   * every box mounts the shared `agentbox-claude-config` volume at
   * /home/vscode/.claude so auth / skills / plugins persist across boxes.
   */
  claudeConfig?: { isolate: boolean };
  /** Extra env vars forwarded to the container (merged on top of claude env forwarding). */
  claudeEnv?: Record<string, string>;
  /**
   * Codex CLI config volume. When provided (i.e. `agentbox codex`), the box
   * always mounts a synced `agentbox-codex-config` volume at /home/vscode/.codex.
   * When omitted, `createBox` still mounts it *if the host has a `~/.codex`*
   * (so a plain `agentbox create` for a Codex user gets a working box) — see
   * the codex block below. `isolate: true` opts into a per-box volume.
   */
  codexConfig?: { isolate: boolean };
  /**
   * OpenCode CLI config volume. When provided (i.e. `agentbox opencode`), the
   * box always mounts a synced `agentbox-opencode-config` volume. When omitted,
   * `createBox` still mounts it *if the host uses OpenCode* (`~/.config/opencode`
   * or `~/.local/share/opencode` exists). `isolate: true` opts into a per-box
   * volume. See the opencode block below.
   */
  opencodeConfig?: { isolate: boolean };
  /**
   * Per-agent config-volume options, keyed by agent id — the generic form of
   * the three named fields above, which stay for their existing callers and
   * win when both are given.
   *
   * This is what lets an agent outside the built-in three isolate its config:
   * `box.isolate<Agent>Config` is generated for EVERY agent in `AGENT_KINDS`,
   * so the key already existed for the demo agent and had nowhere to go.
   */
  agentConfig?: Record<string, { isolate?: boolean }>;
  /**
   * When true, run `npm install -g @playwright/cli@latest` inside the box after
   * `/workspace` is seeded. agent-browser is always installed in the image;
   * this flag adds the Playwright CLI on top for boxes that need it.
   */
  withPlaywright?: boolean;
  /**
   * When true, copy the host's env/config files (DEFAULT_ENV_PATTERNS basename
   * globs — `.env*`, `secrets.toml`, `agentbox.yaml`, ...) into the box's
   * /workspace after seeding, bypassing gitignore. The reverse of `pull env`.
   * One-shot at create time; the files persist in the container's writable
   * layer across pause/stop/start.
   */
  withEnv?: boolean;
  /**
   * Explicit relative-path file list to copy from `workspacePath` into the
   * box's /workspace after seeding (no glob expansion, no scan — the list is
   * pre-vetted, e.g. picked by the wizard's multiselect). Independent of
   * `withEnv`: if both are set, both run (idempotent on overlapping files).
   * One-shot at create time; persists across pause/stop/start.
   */
  envFilesToImport?: string[];
  /**
   * Pre-approved host→box file copies from `agentbox.yaml`'s `carry:` block.
   * Resolved + user-approved by the apps/cli layer (resolveCarry + the carry
   * prompt) before being threaded in here. Each entry is copied to its
   * declared `absDest` (NOT under /workspace) after env-file imports and
   * before the supervisor starts, so the first declared task can already
   * read e.g. `~/.agentbox/secrets.env`. Empty / undefined → no-op.
   */
  carry?: ResolvedCarryEntry[];
  /**
   * VNC stack (Xvnc on :1 + websockify serving noVNC on container :6080).
   * Defaults to enabled. The CLI exposes `--no-vnc` for opt-out. Disabling
   * skips port mapping + password generation + the in-container supervisor
   * launch; the apt-installed binaries stay in the image but are unused.
   */
  vnc?: { enabled: boolean };
  /**
   * Create this box as PERSISTENT (always-on). Absent → the effective
   * `box.persistent`. Mirrors `CreateBoxRequest.persistent`.
   */
  persistent?: boolean;
  /**
   * Docker-in-Docker. Always-on (the in-box dockerd is part of the box
   * surface). When `sharedCache` is true the per-box `agentbox-docker-<id>`
   * volume is replaced with the shared `agentbox-docker-cache` volume — image
   * layers persist across boxes (and `destroy`/`prune` won't remove it).
   */
  docker?: { sharedCache: boolean };
  /**
   * When true, register a Portless route (`portless alias <box-name> <webPort>`)
   * so the box web app is reachable at `https://<box-name>.localhost`. Only
   * acts on non-OrbStack engines (OrbStack already has `.orb.local`) and only
   * when Portless is installed on the host — best-effort, never fails create.
   */
  portless?: boolean;
  /**
   * Override for the host Portless state directory whose `ca.pem` is shared
   * read-only into the box (the `portless.stateDir` config key). When unset,
   * `createBox` resolves Portless's own default. Only consulted when `portless`
   * is true.
   */
  portlessStateDir?: string;
  /**
   * Absolute host path of the cwd's project at create time. When provided,
   * `createBox` stamps `projectRoot` + an allocated `projectIndex` on the
   * BoxRecord so the CLI can auto-pick / resolve by index. The CLI computes
   * this via `findProjectRoot(workspacePath)` from `@agentbox/config`; this
   * package stays free of the config dep. Omit for unowned boxes created
   * directly via the programmatic API.
   */
  projectRoot?: string;
  /**
   * Container resource ceilings (engine-agnostic: bytes / fractional cpus /
   * pid count / raw disk size string). Absent fields = unlimited. `disk` is
   * best-effort: dropped (with a warning via `onLog`) when the engine's
   * storage driver can't enforce `--storage-opt size=` (overlay2 / macOS).
   */
  limits?: BoxLimitSpec;
}

export interface CreatedBox {
  record: BoxRecord;
  imageBuilt: boolean;
  /** Conflicts from the on-create resync (checkpoint-restore path). Absent when no resync ran. */
  resync?: ResyncResult;
}

/**
 * Compact the engine-applied limits into the BoxRecord shape: only fields that
 * actually constrain the box (>0 / non-empty). Returns undefined when nothing
 * was applied so legacy/unlimited boxes stay free of the field.
 */
function persistableLimits(lim: BoxLimitSpec | undefined): BoxRecord['resourceLimits'] | undefined {
  if (!lim) return undefined;
  const out: NonNullable<BoxRecord['resourceLimits']> = {};
  if (lim.memoryBytes && lim.memoryBytes > 0) out.memoryBytes = Math.floor(lim.memoryBytes);
  if (lim.cpus && lim.cpus > 0) out.cpus = lim.cpus;
  if (lim.pidsLimit && lim.pidsLimit > 0) out.pidsLimit = Math.floor(lim.pidsLimit);
  if (lim.disk) out.disk = lim.disk;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Reduce an arbitrary token to the box-name charset. Not path-aware. */
function sanitizeNameToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 30)
    .replace(/[-._]+$/, '');
}

export function sanitizeBasename(workspacePath: string): string {
  return sanitizeNameToken(basename(resolve(workspacePath)));
}

/**
 * `nameBasis` replaces the workspace basename when the caller knows the path
 * isn't a meaningful identity — a control box builds every box from a per-job
 * clone dir it then deletes, so without it the box is named after a directory
 * that no longer exists and says nothing about the project.
 */
export function defaultBoxName(workspacePath: string, id: string, nameBasis?: string): string {
  const base = nameBasis ? sanitizeNameToken(nameBasis) : sanitizeBasename(workspacePath);
  return base.length > 0 ? `${base}-${id}` : id;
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
 * Trust the (TLS) host Portless CA inside a docker box so the in-box VNC
 * browser (Chrome or Chromium) and Playwright accept `https://<name>.localhost`. The CA is the
 * host's, copied in (never mounted) to BOX_PORTLESS_CA_PATH, so a box can't
 * write the host's state dir and a CA later removed on the host can't stop the
 * container from starting.
 * The baked `agentbox-portless-trust` helper installs it into the system store
 * + the vscode NSS db; we then drop a profile.d export of NODE_EXTRA_CA_CERTS
 * for Node-based agents. Best-effort: never throws.
 */
export async function trustInBoxPortlessCa(
  container: string,
  stateDir: string | undefined,
  log: (line: string) => void,
): Promise<void> {
  const caPath = await hostPortlessCaPath(stateDir);
  if (caPath === null) {
    log('portless: no host CA found — in-box https may warn');
    return;
  }
  let ca: string;
  try {
    ca = await readFile(caPath, 'utf8');
  } catch {
    log('portless: host CA unreadable — in-box https may warn');
    return;
  }
  const script =
    `mkdir -p ${dirname(BOX_PORTLESS_CA_PATH)} && cat > ${BOX_PORTLESS_CA_PATH} && ` +
    `chmod 644 ${BOX_PORTLESS_CA_PATH}; ` +
    `agentbox-portless-trust ${BOX_PORTLESS_CA_PATH} >/dev/null 2>&1 || true; ` +
    "echo 'export NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/agentbox-portless-ca.crt' " +
    '> /etc/profile.d/agentbox-portless-ca.sh 2>/dev/null || true';
  const r = await execa(
    'docker',
    ['exec', '-i', '--user', 'root', container, 'bash', '-lc', script],
    { input: ca, reject: false },
  );
  if (r.exitCode === 0) log('portless: trusted host CA in box (system store + NSS)');
  else log('portless: in-box CA trust failed (best-effort) — in-box https may warn');
}

// ~/.claude and ~/.codex are intentionally NOT in this list: each lives in a
// named volume (`agentbox-claude-config` / `agentbox-codex-config`, see
// resolveClaudeVolume / resolveCodexVolume) so auth persists inside the
// container without leaking host state. Only the remaining identity files are
// bind-mounted from the host.
async function buildIdentityMounts(): Promise<string[]> {
  const home = homedir();
  const candidates: Array<{ src: string; dst: string; readOnly: boolean }> = [
    { src: join(home, '.gitconfig'), dst: '/home/vscode/.gitconfig', readOnly: true },
  ];
  const out: string[] = [];
  for (const c of candidates) {
    if (await pathExists(c.src)) {
      out.push(`${c.src}:${c.dst}${c.readOnly ? ':ro' : ''}`);
    }
  }
  return out;
}

export async function createBox(opts: CreateBoxOptions): Promise<CreatedBox> {
  const log = opts.onLog ?? (() => {});
  const step = opts.onStep ?? (() => {});
  step('preflight');
  const workspace = resolve(opts.workspacePath);
  if (!(await pathExists(workspace))) {
    throw new Error(`workspace does not exist: ${workspace}`);
  }

  // Pre-flight agentbox.yaml validation on the host so the user sees the real
  // ConfigError instead of an opaque "socket did not appear" timeout from the
  // detached daemon exec later. The daemon re-validates inside the box anyway
  // — defence in depth, and necessary because the file lives in the
  // container's writable layer and can be edited after create.
  const cfgPath = join(workspace, 'agentbox.yaml');
  if (await pathExists(cfgPath)) {
    try {
      const cfg = await loadConfig(cfgPath);
      log(`agentbox.yaml validated (${String(cfg.services.length)} service(s))`);
    } catch (err) {
      if (err instanceof ConfigError) {
        throw new Error(`agentbox.yaml validation failed:\n  ${err.message}`);
      }
      throw err;
    }
  }

  await dockerInfo();
  log('docker daemon reachable');

  step('image');

  // Checkpoint resolution happens *before* image ensure because a checkpoint
  // image replaces the base image as the docker-run base. resolveCheckpoint
  // returns null on miss; we error with the ref so the user can fix it.
  let checkpointImage: string | undefined;
  let checkpointSource: BoxRecord['checkpointSource'];
  let restoredWorktrees: GitWorktreeRecord[] | undefined;
  let resyncResult: ResyncResult | undefined;
  if (opts.checkpointRef) {
    const projectRootForCkpt = opts.projectRoot ?? workspace;
    const head = await resolveCheckpoint(projectRootForCkpt, opts.checkpointRef);
    if (!head) {
      throw new Error(`checkpoint not found: ${opts.checkpointRef}`);
    }
    checkpointImage = head.manifest.image;
    // Chain: head first then its parents (base-most last). For a flattened
    // checkpoint this collapses to a single-entry chain.
    const chain = [head.name, ...head.manifest.parents];
    checkpointSource = { ref: opts.checkpointRef, type: head.manifest.type, chain };
    // The source's per-worktree paths persisted on the manifest so we can
    // re-establish the /workspace bind mount(s) after `docker run` (docker
    // commit doesn't capture bind-mount content, so the image's /workspace
    // is empty until we re-bind).
    restoredWorktrees = head.manifest.worktrees;
    log(
      `starting from checkpoint ${opts.checkpointRef} (${head.manifest.type}, ${String(chain.length)} layer(s), image ${head.manifest.image})`,
    );

    // Stale-checkpoint warning: the checkpoint image replaces the base image
    // as the docker-run base, so any base-image update (a CLI upgrade, an
    // edit to `custom-system-CLAUDE.md`, etc.) is invisible inside a box
    // restored from a pre-update checkpoint. Compare the captured
    // fingerprint with the current prepared state and surface the
    // mismatch loudly. We never block — the user might intentionally pin
    // an old image — but they need to know.
    const ckptFingerprint = head.manifest.baseFingerprint;
    const ckptCliVersion = head.manifest.cliVersion ?? 'unknown';
    if (head.manifest.schema === 2) {
      log(
        `WARNING: checkpoint '${opts.checkpointRef}' was captured before checkpoint versioning landed.\n` +
          `  Its base-image layers may be older than your current base image. If the box is missing\n` +
          `  expected updates, remove the checkpoint with \`agentbox checkpoint rm ${opts.checkpointRef}\` and recreate it.`,
      );
    } else {
      const prepared = readPreparedDockerState();
      const currentFingerprint =
        prepared?.base?.contextSha256 ?? (await computeDockerContextFingerprint())?.contextSha256;
      if (ckptFingerprint && currentFingerprint && ckptFingerprint !== currentFingerprint) {
        log(
          `WARNING: checkpoint '${opts.checkpointRef}' was captured against an older base image.\n` +
            `  captured: cli ${ckptCliVersion}, fingerprint ${ckptFingerprint.slice(0, 12)}\n` +
            `  current : cli ${prepared?.base?.cliVersion ?? 'unknown'}, fingerprint ${currentFingerprint.slice(0, 12)}\n` +
            `  The restored box will keep the old base layers and will NOT include base-image updates.\n` +
            `  To pick up updates: \`agentbox checkpoint rm ${opts.checkpointRef}\` and recreate from a fresh box.`,
        );
      }
    }
  }

  // `opts.agents`, when given, is the authoritative selection: exactly those
  // agents are baked into the image and wired into the box. Without it we keep
  // the historical "mount whatever the host has" behaviour so un-migrated
  // callers still work.
  const selected = opts.agents ? new Set(opts.agents) : undefined;
  const wants = async (agent: string, hostHints: () => Promise<boolean>): Promise<boolean> =>
    selected ? selected.has(agent) : await hostHints();

  const baseRef = checkpointImage
    ? (opts.image ?? DEFAULT_BOX_IMAGE)
    : (opts.image ?? DEFAULT_BOX_IMAGE);
  // ensureImage only acts on the base image; checkpoint images are local-only
  // and must already exist (they were created by `agentbox checkpoint`). It
  // returns the VARIANT ref (`…:dev-claude`), which is what the box must run.
  const { ref: ensureRef, built } = await ensureImage(baseRef, {
    // `ensureImage`'s own decision lines already carry the `[image]` tag; only
    // docker's raw per-layer output needs it added, or they read `[image] [image] …`.
    onProgress: (line) => log(line.startsWith('[image]') ? line : `[image] ${line}`),
    allowPull: opts.allowPull,
    registry: opts.imageRegistry,
    ...(opts.agents ? { agents: opts.agents } : {}),
  });
  const imageRef = checkpointImage ?? ensureRef;
  log(built ? `built image ${ensureRef}` : `using cached image ${imageRef}`);

  // Bring up the host relay before the box so the box can post events
  // immediately on boot. Best-effort — a relay outage shouldn't block create.
  // Always re-push known box tokens after ensure: the relay's registry is
  // in-memory, so a daemon restart or `docker restart agentbox-relay` between
  // CLI invocations leaves it empty. Repushing is idempotent and cheap.
  step('prepare-workspace');
  let relayUp = false;
  try {
    await ensureRelay({ onLog: log });
    const existing = await readState();
    await rehydrateRelayRegistry(existing.boxes);
    relayUp = true;
  } catch (err) {
    log(`relay unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }

  const id = generateBoxId();
  const name = opts.name ?? defaultBoxName(workspace, id, opts.nameBasis);
  const containerName = `agentbox-${name}`;
  const createdAt = new Date().toISOString();
  if (await containerExists(containerName)) {
    throw new Error(`container ${containerName} already exists; remove it first`);
  }

  // Per-project monotonic index. Reserved *atomically* here (under the state
  // lock, persisting a minimal record that claims it) so it can flow into the
  // box / snapshot dir segments (`<id>-<n>-<mnemonic>`) and the
  // `AGENTBOX_PROJECT_INDEX` env var with no risk of a concurrent create
  // claiming the same number and forcing a later bump that would desync the
  // recorded index from the dir already created from it. The full record is
  // written over this reservation by the provisional + final recordBox below.
  // Pre-feature legacy boxes never pass `projectRoot`; those keep `projectIndex`
  // undefined and the dir segments fall back to `<id>-<mnemonic>`.
  let projectIndex: number | undefined;
  if (opts.projectRoot) {
    projectIndex = await reserveProjectIndex(
      { id, name, container: containerName, image: imageRef, workspacePath: workspace, createdAt },
      opts.projectRoot,
    );
  }

  // Repo detection + host-side carry-over capture. Branches are picked here
  // (against the host main repos' refs) so they're recorded on the BoxRecord
  // regardless of whether the in-container `git worktree add` succeeds later.
  // When restoring from a checkpoint, the source's per-worktree records are
  // restored from the manifest *here* (not after `docker run`) so the
  // `.git/` bind-mounts in `extraVolumes` know which host main repos to
  // wire up — without those binds the in-container `/workspace/.git` would
  // resolve to a path that doesn't exist in the new container.
  const repoCarryOvers: RepoCarryOver[] = [];
  const gitWorktreeRecords: GitWorktreeRecord[] = [];
  // Checkpoint restore: the manifest's worktree records carry the *source*
  // box's branch + path. Reusing them verbatim is the shared-worktree bug —
  // every box from one checkpoint would share a single branch + index, and the
  // baked /workspace/.git gitfile dangles once the source box's host worktree
  // metadata was pruned. So mint a FRESH per-box branch + unique worktree path
  // here (host-side, before docker run, like the non-checkpoint path) and
  // regenerate the in-box worktree over the baked content after run.
  const restoreWorktreePlans: RestoreWorktreePlan[] = [];
  if (checkpointImage && restoredWorktrees && restoredWorktrees.length > 0) {
    // `agentbox/<box>` in every repo, free in all of them; the worktree path
    // keeps the repos apart.
    const freshBranch = await pickFreshBranchAcross(
      restoredWorktrees.map((w) => w.hostMainRepo),
      `agentbox/${name}`,
    );
    for (const w of restoredWorktrees) {
      const freshGitWorktreePath = gitWorktreePathFor(freshBranch, w.relPathFromWorkspace);
      restoreWorktreePlans.push({
        hostMainRepo: w.hostMainRepo,
        kind: w.kind,
        bakedGitWorktreePath: w.gitWorktreePath,
        freshBranch,
        freshGitWorktreePath,
      });
      gitWorktreeRecords.push({
        kind: w.kind,
        hostMainRepo: w.hostMainRepo,
        containerPath: w.containerPath,
        gitWorktreePath: freshGitWorktreePath,
        branch: freshBranch,
        sanctionedBranch: freshBranch,
        relPathFromWorkspace: w.relPathFromWorkspace,
        ...(await repoIdentity(w.hostMainRepo)),
      });
    }
  }
  // `box.carryAll`: whether the seed keeps the host's untracked generated dirs.
  const carryAll = await resolveCarryAll(opts.projectRoot ?? workspace);
  // Repos the folder holds that the host's list leaves out: kept out of the box.
  let leftOutRepos: string[] = [];
  if (!checkpointImage) {
    const repos = opts.repos
      ? reposFromPlan(opts.repos, workspace)
      : await detectGitRepos(workspace);
    if (opts.repos) {
      const listed = new Set(repos.map((r) => r.relPathFromWorkspace));
      leftOutRepos = (await detectGitRepos(workspace))
        .filter((r) => r.kind === 'nested' && !listed.has(r.relPathFromWorkspace))
        .map((r) => r.relPathFromWorkspace);
    }
    const baseOf = (rel: string): string | undefined =>
      opts.repos?.find((r) => r.path === rel)?.base;
    if (repos.length > 0) {
      log(
        `detected ${String(repos.length)} git repo(s): ` +
          repos
            .map((r) => `${r.kind}${r.relPathFromWorkspace ? '@' + r.relPathFromWorkspace : ''}`)
            .join(', '),
      );
    }
    // One `agentbox/<box>` for every forked repo, free in all of them.
    const boxBranch = await pickFreshBranchAcross(
      repos
        .filter((r) => !(r.kind === 'root' && opts.useBranch !== undefined))
        .map((r) => r.hostMainRepo),
      `agentbox/${name}`,
    );
    for (const r of repos) {
      const containerPath =
        r.kind === 'root' ? '/workspace' : `/workspace/${r.relPathFromWorkspace}`;
      // --use-branch reuses the named branch for the *root* repo only: no
      // pickFreshBranch (we want the exact branch), no carry-over replay (the
      // user wants the branch's committed tip, not host uncommitted state).
      // Nested repos always fork their own per-box branch — the root's reused
      // branch won't exist in a nested repo.
      const reuseBranch = r.kind === 'root' && opts.useBranch !== undefined;
      if (reuseBranch) {
        const branch = opts.useBranch as string;
        const gitWorktreePath = gitWorktreePathFor(branch, r.relPathFromWorkspace);
        repoCarryOvers.push({
          repo: r,
          containerPath,
          gitWorktreePath,
          branch,
          stashSha: null,
          untrackedNul: '',
          hostSource: r.hostMainRepo,
          reuseBranch: true,
        });
        gitWorktreeRecords.push({
          kind: r.kind,
          hostMainRepo: r.hostMainRepo,
          containerPath,
          gitWorktreePath,
          branch,
          sanctionedBranch: branch,
          relPathFromWorkspace: r.relPathFromWorkspace,
          ...(await repoIdentity(r.hostMainRepo)),
        });
        continue;
      }
      // `agentbox/<box>` in every repo (bumped per repo when taken there); the
      // worktree path carries the repo's folder so two repos never collide.
      const branch = boxBranch;
      const gitWorktreePath = gitWorktreePathFor(branch, r.relPathFromWorkspace);
      const carry = await collectRepoCarryOver(r, branch, containerPath, gitWorktreePath, {
        all: carryAll,
      });
      const base = baseOf(r.relPathFromWorkspace);
      repoCarryOvers.push(base ? { ...carry, baseRef: base } : carry);
      // Repos of the box itself are dropped later without a word; anything
      // else is a clone the box will not have.
      for (const d of carry.droppedRepos ?? []) {
        const rel = r.relPathFromWorkspace ? `${r.relPathFromWorkspace}/${d}` : d;
        // A repo `repos:` left out was already named by the host's resolver.
        if (repos.some((x) => x.relPathFromWorkspace === rel) || leftOutRepos.includes(rel)) {
          continue;
        }
        log(
          providerWarning(
            `${rel} is a git repo inside ${r.relPathFromWorkspace || 'this repo'} and is not one of the box's repos, so it is left out of the box (list it in repos: or pass --repo to add it)`,
          ),
        );
      }
      gitWorktreeRecords.push({
        kind: r.kind,
        hostMainRepo: r.hostMainRepo,
        containerPath,
        gitWorktreePath,
        branch,
        sanctionedBranch: branch,
        relPathFromWorkspace: r.relPathFromWorkspace,
        ...(await repoIdentity(r.hostMainRepo)),
      });
    }
  }

  // --host-snapshot: APFS clone the workspace into a per-box scratch dir.
  // Only the no-git, no-checkpoint path actually consumes the clone (as the
  // source of the tar pipe in seedWorkspaceFromDir). For the git path the
  // worktree content comes from `.git`'s object DB (bind-mounted) and the
  // untracked-file tar pipe reads from the live host main repo — neither
  // touches `snapshotDir`, so we skip it. For checkpoint restore there's no
  // seedWorkspace at all. Kept on the BoxRecord so destroyBox can clean it up.
  let snapshotDir: string | null = null;
  const snapshotIsUseful = !checkpointImage && repoCarryOvers.length === 0;
  if (opts.useSnapshot && snapshotIsUseful) {
    snapshotDir = snapshotPathFor({ id, name, projectIndex });
    log(`cloning workspace to ${snapshotDir} (APFS clone where available)`);
    const snap = await createSnapshot({
      source: workspace,
      destination: snapshotDir,
      ...(carryAll ? { excluded: new Set(GIT_MODE_EXCLUDE_DIRS) } : {}),
    });
    log(`pruned ${snap.prunedPaths.length} platform-dependent dirs from snapshot`);
  } else if (opts.useSnapshot && !checkpointImage) {
    log(
      'skipping --host-snapshot: git worktree path reads content from .git, not from a workspace clone',
    );
  }

  await ensureIdeVolumes(id);
  const dockerCacheShared = opts.docker?.sharedCache === true;
  const dockerVolume = dockerVolumeName(id, dockerCacheShared);
  await ensureVolume(dockerVolume);
  log(
    `prepared volumes ${vscodeServerVolumeName(id)}, ${cursorServerVolumeName(id)}, ${dockerVolume}`,
  );
  const ide = buildIdeMounts(id);

  step('push-credentials');
  // Agent config volumes (claude/codex/agents/opencode). Each is
  // host-authoritative and additively synced from the host on every create (a
  // new login/skill/MCP on the host flows into the next box; box-only state like
  // session logs is preserved). `--isolate-<tool>-config` opts into a per-box
  // volume. Resolve the specs + want-conditionals here (one source of truth —
  // they also drive the mounts below), then walk the docker ProviderSync facade
  // to run the actual volume seeds + credential sync.
  // One entry per agent the registry knows, not three hand-written consts.
  //
  // The consts were the last per-agent table in the create path, and the demo
  // agent found it the way a canary should: `agentbox example` produced a box
  // with no config volume at all, silently, because there was no
  // `exampleSpec` for `wants()` to have an opinion about.
  //
  // The host HINT is what differs. `--agents` (or `agentbox <agent>`) is
  // authoritative when given; without it the historical behaviour is "mount
  // whatever the host already has", which for every agent means "any of its
  // declared static paths exists". Claude is the one exception and stays
  // explicit: it is mounted always, even on a host with no `~/.claude` yet,
  // because a first-run claude box has to have somewhere to put its login.
  // Isolation (shared volume vs per-box) is `resolveAgentIsolation`'s call:
  // per-agent from the options object, defaulting to the agent's own surface.
  const hostHasAnyStaticPath = async (spec: AgentSyncSpec): Promise<boolean> => {
    for (const path of spec.staticPaths) {
      if (await pathExists(join(homedir(), ...path.hostHomeRel))) return true;
    }
    return false;
  };
  const agentSpecs: Record<string, AgentVolumeChoice> = {};
  for (const spec of AGENT_SYNC_SPECS) {
    const wanted = await wants(spec.id, () =>
      spec.id === 'claude' ? Promise.resolve(true) : hostHasAnyStaticPath(spec),
    );
    if (!wanted) continue;
    const account = opts.accounts?.[spec.id];
    if (account && !isDefaultAccount(account)) {
      // The account's own volume, shared by every box on that account (Phase 0:
      // a refresh lands in the one copy all its holders read). It wins over
      // isolation, which would give each box a private copy to revoke.
      if (resolveAgentIsolation(spec, opts, () => {})) {
        log(`${spec.id}: account '${account}' uses its own volume; ignoring per-box isolation`);
      }
      agentSpecs[spec.id] = { volume: accountConfigVolume(spec.dockerVolume, account), account };
      continue;
    }
    agentSpecs[spec.id] = requireAgentSyncModule(spec.id).resolveVolume({
      isolate: resolveAgentIsolation(spec, opts, log),
      boxId: id,
    });
  }

  // Agents skills (~/.agents): mounted whenever the host has one; shared across
  // boxes (skills only, no auth). Codex discovers skills from ~/.agents/skills.
  const agentsSpec = (await pathExists(join(homedir(), '.agents')))
    ? resolveAgentsVolume()
    : undefined;
  // Walk the docker ProviderSync facade (see sync/docker-sync.ts for the full
  // per-op picture): seed every agent-config volume (claude static+skills+dynamic
  // +box-facts, codex hooks+AGENTS.override, opencode plugin) then sync the claude
  // credentials. The seeds run against throwaway helper containers + the box image
  // — the box container `containerName` doesn't exist yet, which is fine (those
  // ops don't touch it). Workspace *seed* + the mount building below stay here:
  // they're docker-specific, non-facade steps that feed `runBox`.
  const syncCtx = makeSyncContext({
    boxName: name,
    boxId: id,
    provider: 'docker',
    hostWorkspace: workspace,
    projectRoot: opts.projectRoot ?? workspace,
    onLog: log,
    ...(opts.gitIdentity ? { gitIdentity: opts.gitIdentity } : {}),
  });
  const sync = makeDockerSync({
    container: containerName,
    image: ensureRef,
    // Keyed by agent id, straight from the registry-derived map above: the sync
    // walks the registry, so an agent this file never names still gets its
    // volume seeded.
    agentSpecs,
    claudeIsolate: opts.claudeConfig?.isolate ?? false,
    agentsSpec,
  });
  await sync.seedAgentConfig(syncCtx);
  await sync.seedCredentials(syncCtx);

  // Container mounts, built from the same specs (pure). Through the registry, so
  // an agent contributes its mounts without this file naming it.
  // Mounts, from the same map. One loop, so an agent contributes its mounts
  // without this file naming it.
  const agentMounts: AgentMountResult[] = [];
  const configVolumes: Record<string, string> = {};
  for (const [agent, choice] of Object.entries(agentSpecs)) {
    const mounts = requireAgentSyncModule(agent).buildMounts(choice, process.env);
    // A named account gets exactly its own auth: the host's spray of this
    // agent's auth keys is dropped, and a pasted account's token is added.
    if (choice.account) {
      mounts.env = applyAccountEnv(
        mounts.env,
        await accountEnvPolicy(resolveAgentSpec(agent), choice.account),
      );
    }
    agentMounts.push(mounts);
    configVolumes[agent] = choice.volume;
  }
  // The three named fields are a DERIVED mirror of the map for older readers;
  // `agentConfigVolumes` is what a fourth or plugin agent lands in. This used to
  // narrow the map to these three and discard the rest, which is why every
  // consumer downstream had to guess with a `default:` arm.
  const claudeConfigVolume = configVolumes['claude'];
  const codexConfigVolume = configVolumes['codex'];
  const opencodeConfigVolume = configVolumes['opencode'];

  let agentsMounts: AgentsMountResult | undefined;
  let agentsConfigVolume: string | undefined;
  if (agentsSpec) {
    agentsMounts = buildAgentsMounts(agentsSpec);
    agentsConfigVolume = agentsSpec.volume;
  }

  const boxDir = boxRunDirFor({ id, name, projectIndex });
  const socketDir = join(boxDir, 'run');
  const socketPath = join(socketDir, 'ctl.sock');
  // Per-box host dir that `agentbox open` refreshes the merged /workspace
  // into. Bound in at create time so `docker exec rsync` can write straight
  // to the host filesystem — no container restart needed.
  const mergedExportDir = join(boxDir, 'workspace');
  await mkdir(socketDir, { recursive: true });
  await mkdir(mergedExportDir, { recursive: true });

  const extraVolumes = await buildIdentityMounts();
  for (const m of agentMounts) extraVolumes.push(...m.extraVolumes);
  if (agentsMounts) extraVolumes.push(...agentsMounts.extraVolumes);
  extraVolumes.push(...ide.extraVolumes);
  // Each agent's credential is this box's own file, so a later login switch
  // writes that file and not the volume every other box on the account
  // shares. Seeded from the account's stored login (the fan-out keeps that
  // current; the volume stops being written once its boxes have their own
  // files), then from the volume for a login made only there.
  const credentialFiles: string[] = [];
  for (const [agent, choice] of Object.entries(agentSpecs)) {
    const cred = resolveAgentSpec(agent).credential;
    if (!cred || !hasBoxCredentialFile(agent)) continue;
    const stored = await readCredentialBackup(agent, {
      backupPath: accountSecretPath(
        resolveAgentSpec(agent),
        choice.account ?? 'default',
        STATE_DIR,
      ),
    }).catch(() => null);
    const held =
      stored !== null && isRealAgentCredential(agent, stored)
        ? stored
        : await volumeSettingsTarget(choice.volume, ensureRef, choice.volume)
            .readText(cred.boxRelPath)
            .catch(() => null);
    const content = held?.trim() ? held : emptyCredentialPlaceholder(agent);
    if (content === null) continue;
    try {
      await ensureVolumeCredentialIsFile(choice.volume, ensureRef, agent);
      await writeBoxCredentialFile({ id, name, projectIndex }, agent, content);
    } catch (err) {
      await removeBoxCredentialFiles({ id, name, projectIndex });
      throw err;
    }
    extraVolumes.push(boxCredentialMount({ id, name, projectIndex }, agent));
    credentialFiles.push(agent);
  }
  extraVolumes.push(`${socketDir}:/run/agentbox`);
  extraVolumes.push(`${mergedExportDir}:${CONTAINER_EXPORT_MERGED}`);
  // In-box dockerd's data root. Per-box (`agentbox-docker-<id>`, wiped on
  // destroy) by default; shared (`agentbox-docker-cache`, preserved) when
  // `box.dockerCacheShared` is set.
  extraVolumes.push(`${dockerVolume}:/var/lib/docker`);
  // Bind-mount each main repo's `.git/` at its identical absolute host path,
  // RW. The in-container `git worktree add` writes to <main>/.git/worktrees/
  // and the agent's commits write to refs/objects; both have to hit the same
  // path on host and inside the container so `git push` from the host main
  // repo sees the new commits without further sync.
  for (const w of gitWorktreeRecords) {
    extraVolumes.push(`${w.hostMainRepo}/.git:${w.hostMainRepo}/.git`);
  }

  // Portless: when enabled (and not OrbStack), (1) make the in-box browser
  // route the box's `<name>.localhost` URL out to the host proxy
  // (`portlessBrowserEnv`). Nothing of the host's Portless state dir is
  // mounted: `portless alias` runs on the host, nothing in the box reads the
  // host's routes, and a box that wrote there (an in-box proxy rewriting
  // `routes.json` by rename) left the host proxy watching a dead inode. The CA
  // a TLS host proxy needs trusted is copied in after start
  // (`trustInBoxPortlessCa`); any Portless state the box writes stays box-local.
  const portlessEnv: Record<string, string> = {};
  if (opts.portless === true && (await detectEngine()) !== 'orbstack') {
    Object.assign(portlessEnv, portlessBrowserEnv(name, { mapTarget: 'host.docker.internal' }));
  }

  for (const v of extraVolumes) log(`mounting agent dir: ${v}`);

  // Resolve the per-box host-action auto-approve policy from config (workspace
  // > project > global). Read here, in the construction layer, so every
  // entrypoint (create/claude/codex/opencode/wizard/queued worker) gets the
  // same behavior without each caller threading the flag.
  const effectiveBoxCfg = (await loadEffectiveConfig(opts.projectRoot ?? workspace)).effective.box;
  const autoApproveHostActions = effectiveBoxCfg.autoApproveHostActions;
  const autoApproveSafeHostActions = effectiveBoxCfg.autoApproveSafeHostActions;
  // Persistent (always-on) boxes: resolved here so every entrypoint agrees, with
  // the caller's explicit `--persistent` winning over the config layers.
  const persistent = opts.persistent ?? effectiveBoxCfg.persistent;

  // Per-box bearer token for the host relay. Register *before* runBox so the
  // box's supervisor can post on boot. Skip if the relay isn't reachable —
  // the box still works, it just won't deliver events to the host.
  const relayToken = generateRelayToken();
  // Repo identity, so a thin client can map this box to a local project by
  // origin URL (cross-machine), not just by folder path — the registration-side
  // half of Step 4's box resolution. Best-effort: a box without a git origin
  // simply registers none.
  // The box's repo is its PRIMARY's (§3.1 of the multi-repo plan): the root
  // repo, else the first recorded clone of a folder of clones. Not whichever
  // repo `readdir` listed first.
  const primaryTree = primaryGitWorktree(gitWorktreeRecords);
  const originRepo = primaryTree?.hostMainRepo ?? opts.projectRoot ?? workspace;
  const originUrl = primaryTree
    ? primaryTree.originUrl
    : await execa('git', ['-C', originRepo, 'remote', 'get-url', 'origin'], {
        reject: false,
      })
        .then((r) => (r.exitCode === 0 ? r.stdout.trim() || undefined : undefined))
        .catch(() => undefined);
  let registered: RegistrationOrigin = {};
  if (relayUp) {
    try {
      registered = await registerBoxWithRelay({
        boxId: id,
        token: relayToken,
        name,
        containerName,
        createdAt,
        projectIndex,
        worktrees: gitWorktreeRecords,
        autoApproveHostActions,
        autoApproveSafeHostActions,
        ...(opts.skills ? { skills: opts.skills } : {}),
        ...(opts.mcp ? { mcp: opts.mcp } : {}),
        ...(opts.tenant ? { tenant: opts.tenant } : {}),
        ...ownerStampOf(opts),
        originUrl,
        workspacePath: originRepo,
        agent: opts.agents?.[0],
        ...(opts.agents && opts.agents.length > 1 ? { agents: [...opts.agents] } : {}),
        ...(namedAccounts(opts.accounts) ? { accounts: namedAccounts(opts.accounts) } : {}),
      });
      log(`registered box token with relay`);
    } catch (err) {
      log(`relay register failed: ${err instanceof Error ? err.message : String(err)}`);
      relayUp = false;
    }
  }
  const relayEnv: Record<string, string> = relayUp
    ? {
        // The in-box ctl client always talks to its own in-box relay/forwarder
        // on AGENTBOX_BOX_RELAY_PORT (DEFAULT_BOX_RELAY_PORT, 8788). For docker
        // boxes the forwarder transparently proxies to the host relay at
        // host.docker.internal:<relay.port> (the matching `--add-host` is set in
        // runBox). The two ports stay distinct so :8787 inside the box remains
        // free for a nested agentbox to claim its own host relay.
        AGENTBOX_RELAY_URL: `http://127.0.0.1:${String(DEFAULT_BOX_RELAY_PORT)}`,
        AGENTBOX_RELAY_TOKEN: relayToken,
        AGENTBOX_HOST_RELAY_URL: `http://host.docker.internal:${String(relayPort())}`,
      }
    : {};

  // VNC stack defaults on; the CLI surfaces `--no-vnc` for opt-out. Generate
  // the password and the port mapping up front so they're baked into the
  // container's env + `-p` flags before `docker run` — both must be set at
  // create time (env survives stop/start; port mappings are immutable).
  const vncEnabled = opts.vnc?.enabled !== false;
  const vncPassword = vncEnabled ? generateVncPassword() : undefined;
  const vncEnv: Record<string, string> =
    vncEnabled && vncPassword ? { AGENTBOX_VNC_PASSWORD: vncPassword } : {};
  const vncPortMappings = vncEnabled
    ? [{ hostPort: 0, containerPort: VNC_CONTAINER_PORT, hostIp: '127.0.0.1' }]
    : [];

  // Reserve the web port unconditionally: `docker run -p` is immutable, but the
  // `expose:`-flagged service is usually only known after the in-box wizard
  // writes agentbox.yaml. The supervisor forwards :80 to it later; here we just
  // guarantee a published host port exists for whenever that happens.
  const webPortMappings = [{ hostPort: 0, containerPort: WEB_CONTAINER_PORT, hostIp: '127.0.0.1' }];

  // sshd is always-on: publish container :22 on an ephemeral loopback host port
  // so `agentbox open` (sshfs) and the Codex app can reach the box over SSH. Like
  // the web/VNC mappings this must be set at `docker run` (port maps are immutable)
  // and re-resolved on every start (the host port is reassigned).
  const sshPortMappings = [{ hostPort: 0, containerPort: SSH_CONTAINER_PORT, hostIp: '127.0.0.1' }];

  // Identity vars that make the box self-aware. `projectIndex` was allocated
  // earlier (right after `id`/`name`) so dir-segment helpers could see it; we
  // just read the binding here.
  const agentboxEnv: Record<string, string> = {
    AGENTBOX: '1',
    AGENTBOX_BOX_NAME: name,
    AGENTBOX_HOST_WORKSPACE: workspace,
    // Absent = enabled; the ctl credential watcher only checks for '0'. The
    // caller-resolved value wins (it sees CLI overrides like
    // --no-credential-sync that this function's own config load can't).
    ...((opts.credentialSync ?? effectiveBoxCfg.credentialSync) === false
      ? { AGENTBOX_CREDENTIAL_SYNC: '0' }
      : {}),
    ...(opts.projectRoot ? { AGENTBOX_PROJECT_ROOT: opts.projectRoot } : {}),
    ...(projectIndex !== undefined ? { AGENTBOX_PROJECT_INDEX: String(projectIndex) } : {}),
  };
  const boxEnvForFile: Record<string, string> = {
    AGENTBOX_BOX_ID: id,
    ...agentboxEnv,
    ...portlessEnv,
  };

  // `--storage-opt size=` is only enforced by devicemapper/btrfs/zfs.
  const appliedLimits: BoxLimitSpec | undefined = opts.limits;
  let effectiveLimits = appliedLimits;
  if (appliedLimits?.disk) {
    const driver = await dockerStorageDriver();
    if (!/^(devicemapper|btrfs|zfs|windowsfilter)$/.test(driver)) {
      log(
        `warning: --disk/box.disk is a no-op on this engine (storage-driver=${driver || 'unknown'}); ignoring`,
      );
      effectiveLimits = { ...appliedLimits, disk: null };
    }
  }

  // Everything about the box that's known before `docker run`. Recorded
  // provisionally right after the container starts (below) so a failure during
  // the rest of finalization (seed, ctl/vnc/dockerd launch, port publish,
  // portless) still leaves a state.json record — destroy/prune resolve the box
  // by its real name from state.json instead of relying on the orphan-container
  // fallback, and the late-known fields (ports, portless, carry) are merged in
  // by the final `recordBox` on success.
  const baseRecord: BoxRecord = {
    id,
    name,
    container: containerName,
    image: imageRef,
    workspacePath: workspace,
    snapshotDir,
    socketPath,
    claudeConfigVolume,
    codexConfigVolume,
    agentsConfigVolume,
    opencodeConfigVolume,
    agentConfigVolumes: configVolumes,
    vscodeServerVolume: vscodeServerVolumeName(id),
    cursorServerVolume: cursorServerVolumeName(id),
    relayToken: relayUp ? relayToken : undefined,
    gitWorktrees: gitWorktreeRecords.length > 0 ? gitWorktreeRecords : undefined,
    // The agent set this box was created FOR. Already used above to pick the
    // derived image variant; persisting it is what lets a later `checkpoint
    // create` record which agent the checkpoint carries. Distinct from
    // `lastAgent`, which tracks whichever agent most recently ran.
    ...(opts.agents && opts.agents.length > 0 ? { agents: [...opts.agents] } : {}),
    ...(opts.borrowCredentials && opts.borrowCredentials.length > 0
      ? { borrowedCredentials: [...opts.borrowCredentials] }
      : {}),
    ...(namedAccounts(opts.accounts) ? { accounts: namedAccounts(opts.accounts) } : {}),
    ...(credentialFiles.length > 0 ? { credentialFiles } : {}),
    ...(opts.llmProxy ? { llmProxy: opts.llmProxy } : {}),
    // What the registration above was keyed and stamped with, so every
    // re-registration (start, rehydrate) sends the same repo and origin.
    ...(originUrl ? { originUrl } : {}),
    ...registered,
    withPlaywright: opts.withPlaywright ? true : undefined,
    withEnv: opts.withEnv ? true : undefined,
    autoApproveHostActions: autoApproveHostActions ? true : undefined,
    // Default on: persist only when explicitly disabled (mirrors the relay's
    // `!== false` read); an absent field on an older record stays relaxed.
    autoApproveSafeHostActions: autoApproveSafeHostActions === false ? false : undefined,
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    ...ownerStampOf(opts),
    persistent: persistent ? true : undefined,
    vncEnabled: vncEnabled ? true : undefined,
    vncContainerPort: vncEnabled ? VNC_CONTAINER_PORT : undefined,
    vncPassword: vncPassword,
    webContainerPort: WEB_CONTAINER_PORT,
    sshEnabled: true,
    sshContainerPort: SSH_CONTAINER_PORT,
    dockerVolume,
    dockerCacheShared: dockerCacheShared || undefined,
    projectRoot: opts.projectRoot,
    projectIndex,
    checkpointImage,
    checkpointSource,
    resourceLimits: persistableLimits(effectiveLimits),
    createdAt,
  };

  step('provision');
  try {
    await runBox({
      name: containerName,
      image: imageRef,
      extraVolumes,
      limits: effectiveLimits,
      portMappings: [...vncPortMappings, ...webPortMappings, ...sshPortMappings],
      env: {
        AGENTBOX_BOX_ID: id,
        // The box-owned global git config, so a requested identity can outrank
        // the read-only ~/.gitconfig mount (see sync/box-gitconfig.ts).
        GIT_CONFIG_GLOBAL: BOX_GITCONFIG_PATH,
        ...agentboxEnv,
        ...Object.assign({}, ...agentMounts.map((m) => m.env)),
        ...relayEnv,
        ...vncEnv,
        ...portlessEnv,
        ...(opts.claudeEnv ?? {}),
      },
      onLog: log,
    });
  } catch (err) {
    // No record yet, so no destroy will find these: a live refresh token must
    // not outlive a box that never started.
    await removeBoxCredentialFiles({ id, name, projectIndex });
    throw err;
  }
  log(`container ${containerName} started`);
  step('seed-workspace');
  // First thing in the running box: GIT_CONFIG_GLOBAL points at a file this
  // writes, and until it exists git sees no global config at all (not even the
  // mounted ~/.gitconfig it includes), so every in-box git step comes after.
  await sync.seedGitIdentity(syncCtx);

  // Provisional registration: the box now exists, so persist it before the
  // remaining finalization steps. If create dies past this point, the record
  // (with the real name) is already in state.json for destroy/prune to find.
  await recordBox(baseRecord);

  // Flip the in-container parent dir of each bind-mounted `.git` to
  // vscode-owned. Docker auto-creates the intermediates (e.g. the project root
  // path that contains `.git`) as root:root 755 in the writable layer; without
  // this chown the agent can't write siblings of `.git` (`.turbo/`, `.next/`,
  // build caches) at the project root. Non-recursive — the bind-mounted `.git`
  // itself stays untouched (recursive chown would propagate to the host).
  if (gitWorktreeRecords.length > 0) {
    await chownGitBindParents({
      container: containerName,
      hostMainRepos: gitWorktreeRecords.map((w) => w.hostMainRepo),
      onLog: log,
    });
  }

  // /etc/agentbox/box.env: sourced by /etc/profile.d/agentbox.sh in login
  // shells (the docker-run env doesn't reach `agentbox shell <box>` cleanly
  // without it). Best-effort — env vars on the container are the primary
  // path; this file is for shells launched via tools that strip env.
  const boxEnv = await writeBoxEnvFile(containerName, boxEnvForFile);
  if (boxEnv.ok) log('wrote /etc/agentbox/box.env');
  else log(`writing /etc/agentbox/box.env failed: ${boxEnv.reason}`);

  // Re-own /home/vscode to vscode. Root-run exec steps (checkpoint cleanup,
  // dockerd setup) and boxes restored from a checkpoint can leave home-dir
  // files root-owned; the shell + agent run as vscode and would silently
  // fail to write them (e.g. dropped `.bash_history`). Best-effort.
  await ensureHomeOwnedByVscode(containerName);

  // Seed /workspace.
  //   - Checkpoint restore: the image already has the source box's per-box
  //     worktree dir populated; we only need to re-establish the bind mount
  //     onto /workspace (docker commit doesn't capture bind-mount content).
  //   - Git path: create in-container worktrees + bind + replay stash + untracked.
  //   - No-git path: tar-pipe host workspace (or its APFS clone) into
  //     /workspace (no bind — files live directly in the image's writable
  //     layer at /workspace).
  if (!checkpointImage) {
    if (repoCarryOvers.length > 0) {
      try {
        // A folder of clones: `/workspace` is not a repo, so its loose files
        // and the top `agentbox.yaml` reach the box only as plain files. Copied
        // first; each clone is bind-mounted over its own folder after.
        if (!repoCarryOvers.some((r) => r.repo.kind === 'root')) {
          await seedWorkspaceFromDir({
            container: containerName,
            hostSource: workspace,
            carryAll,
            skipTopLevel: [
              ...repoCarryOvers.map((r) => r.repo.relPathFromWorkspace),
              ...leftOutRepos,
            ],
            onLog: log,
          });
        }
        await seedWorkspace({
          container: containerName,
          repos: repoCarryOvers,
          fromBranch: opts.fromBranch,
          onLog: log,
        });
        log('seeded /workspace from in-container git worktree(s)');
      } catch (err) {
        // --use-branch seed failures are almost always "branch already used by
        // another worktree" (the host has it checked out). There's nothing
        // useful to inspect, and a leftover container + worktree registration
        // would block the next attempt, so tear it down. Other seed failures
        // keep the existing inspect-on-failure behavior.
        if (opts.useBranch !== undefined) {
          log(`seedWorkspace failed for --use-branch ${opts.useBranch}; cleaning up the box`);
          await execa('docker', ['rm', '-f', containerName], { reject: false });
          // Drop the provisional record written after runBox so we don't leave
          // a dangling state.json entry pointing at the now-removed container.
          await removeBoxRecord(id);
          for (const w of gitWorktreeRecords) {
            await removeInBoxWorktree({
              hostMainRepo: w.hostMainRepo,
              gitWorktreePath: w.gitWorktreePath,
            });
          }
        } else {
          log(`seedWorkspace failed; leaving ${containerName} running so you can inspect it`);
        }
        throw err;
      }
    } else {
      const source = snapshotDir ?? workspace;
      await seedWorkspaceFromDir({
        container: containerName,
        hostSource: source,
        carryAll,
        ...(leftOutRepos.length > 0 ? { skipTopLevel: leftOutRepos } : {}),
        onLog: log,
      });
    }
  } else if (restoreWorktreePlans.length > 0) {
    // gitWorktreeRecords was populated above (pre-`docker run`) with FRESH
    // per-box branches/paths, so the .git bind-mounts in extraVolumes are
    // wired. The container is now running, so regenerate each baked worktree
    // onto its fresh branch (rename + fresh metadata + reindex), then apply the
    // /workspace bind mount(s) onto the fresh paths.
    await regenerateRestoredWorktrees({
      container: containerName,
      plans: restoreWorktreePlans,
      fromBranch: opts.fromBranch,
      onLog: log,
    });
    await bindWorktrees(
      containerName,
      gitWorktreeRecords.map((w) => ({
        kind: w.kind,
        containerPath: w.containerPath,
        gitWorktreePath: w.gitWorktreePath,
      })),
      log,
    );
    log('re-bound /workspace from checkpoint image (fresh per-box worktree)');
    // Each fresh branch was forked from the host's base ref, and
    // regenerateRestoredWorktrees already `reset --hard`ed the tracked tree to
    // it (the checkpoint's stale tracked deviations are dropped; gitignored warm
    // artifacts like node_modules are kept). Resync then merges the host's
    // current branch in + overlays the host's uncommitted/untracked changes, so
    // the box matches a fresh create from HEAD (box wins on conflict).
    if (opts.resyncOnStart !== false) {
      resyncResult = await sync.resyncWorkspace(syncCtx, gitWorktreeRecords);
    }
  } else {
    log('using /workspace from checkpoint image (no worktrees recorded; no rebind)');
  }

  await repairIdeOwnership(containerName);
  log('.vscode-server + .cursor-server ownership verified');

  step('carry');
  if (opts.withEnv) {
    log('copying host env/config files into /workspace (--with-env)');
    const { copied } = await sync.seedEnvFiles(syncCtx, DEFAULT_ENV_PATTERNS);
    log(copied > 0 ? `copied ${String(copied)} env/config file(s)` : 'no env/config files found');
  }

  if (opts.envFilesToImport && opts.envFilesToImport.length > 0) {
    log(
      `copying ${String(opts.envFilesToImport.length)} selected env/config file(s) into /workspace`,
    );
    const { copied } = await copyHostFilesToBox({
      container: containerName,
      workspaceDir: workspace,
      files: opts.envFilesToImport,
      onLog: log,
    });
    if (copied !== opts.envFilesToImport.length) {
      log(
        `copied ${String(copied)}/${String(opts.envFilesToImport.length)} selected env/config file(s)`,
      );
    }
  }

  // carry: from agentbox.yaml — resolved and approved by the host CLI, then
  // threaded in here. Runs after the env-file copies and BEFORE the ctl daemon
  // launches, so the first supervisor task can already see e.g.
  // ~/.agentbox/secrets.env or a borrowed model login. It used to run after
  // the daemon, which raced a task that reads a carried file on first boot.
  let carrySummary: BoxRecord['carry'] | undefined;
  // The agent's own per-box files (a bot's channel tokens) join the user's
  // approved entries here, where the final box name exists — the source path is
  // keyed by it, which is what keeps two bots from sharing one token.
  const carryEntries = await withPerBoxCarry(
    opts.carry,
    (opts.agents ?? []).map((a) => findAgentSpec(a)),
    { boxName: syncCtx.boxName },
    log,
  );
  // A borrowed model login (`borrowCredentials`) is the same kind of thing as
  // a per-box channel token — a host file the agent asked for, landing 0600 at
  // a path it named — so it rides the same step. Validated by the caller.
  carryEntries.push(
    ...(await borrowedCredentialCarry(opts.borrowCredentials ?? [], log, undefined, opts.accounts)),
  );
  if (carryEntries.length > 0) {
    log(`carry: copying ${String(carryEntries.length)} host path(s) into the box`);
    const result = await sync.applyCarry(syncCtx, carryEntries);
    log(`carry: copied ${String(result.copied)}/${String(carryEntries.length)} entry/entries`);
    for (const err of result.errors) log(`carry: ${err}`);
    if (result.applied.length > 0) {
      carrySummary = { count: result.applied.length, entries: result.applied };
    }
    // An approved entry that failed to land fails the create. A missing OPTIONAL
    // source is not in here — that one is skipped by design — so everything that
    // reaches this point is a permission/write/mode failure the user has to know
    // about: the box would otherwise come up looking fine and missing the file
    // the whole `carry:` block exists to deliver.
    if (result.errors.length > 0) throw new CarryCopyError(result.errors);
  }

  // The owner's own box instructions, after the provider's facts and before
  // the supervisor starts (openclaw copies the file on its first boot). Run on
  // every create: an empty text strips a block a checkpoint image carried in.
  await applyOwnerBoxInstructions({
    exec: (argv) => execInBox(containerName, argv),
    ownerUserId: opts.ownerUserId ?? null,
    log,
  });

  step('bootstrap');
  // dockerd: always-on, mirrors launchVncDaemon. Launched (and awaited ready)
  // BEFORE the ctl supervisor: the supervisor starts agentbox.yaml services as
  // soon as it's up, so a `docker run`/`docker compose` service must not race a
  // not-yet-ready /var/run/docker.sock. launchDockerdDaemon blocks until the
  // socket is accept()-able. Best-effort — a slow start shouldn't fail box
  // creation; `agentbox start` will relaunch on restart (the daemon dies with
  // the container). The storage driver is selected at runtime by
  // agentbox-dockerd-start (overlay2, with a fuse-overlayfs fallback) — see
  // /var/log/agentbox/dockerd.log inside the box.
  const dockerd = await launchDockerdDaemon(containerName);
  if (dockerd.up) {
    log(`dockerd up (data root=${dockerVolume})`);
  } else {
    log(`dockerd did not become ready: ${dockerd.reason}`);
  }

  const ctl = await launchCtlDaemon(containerName, socketPath);
  if (ctl.up) log('agentbox-ctl daemon up');
  else log(`agentbox-ctl daemon did not become reachable: ${ctl.reason}`);

  if (opts.withPlaywright) {
    log('installing @playwright/cli@latest (--with-playwright)');
    const result = await execa(
      'docker',
      [
        'exec',
        '--user',
        'root',
        containerName,
        'bash',
        '-lc',
        'npm install -g @playwright/cli@latest 2>&1',
      ],
      { reject: false },
    );
    for (const line of (result.stdout ?? '').split('\n')) {
      if (line.trim().length > 0) log(`[playwright] ${line}`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `failed to install @playwright/cli (exit ${String(result.exitCode)}): ${(result.stderr ?? '').toString().slice(0, 400)}`,
      );
    }
    log('@playwright/cli installed');
  }

  // VNC daemon (Xvnc + websockify). Best-effort, like launchCtlDaemon. The
  // host port mapping was wired into runBox above (hostPort=0 → random); we
  // resolve the assigned port here for storage. If the daemon fails to come
  // up we still record vncEnabled so `agentbox start` will retry the launch.
  let vncHostPort: number | null = null;
  if (vncEnabled) {
    const vnc = await launchVncDaemon(containerName);
    if (vnc.up) log('vnc stack up (Xvnc + websockify + noVNC)');
    else log(`vnc stack did not become reachable: ${vnc.reason}`);
    if (vnc.pasteError) log(`could not set up paste in the web screen: ${vnc.pasteError}`);
    vncHostPort = await publishedHostPort(containerName, VNC_CONTAINER_PORT);
    if (vncHostPort) log(`vnc web on host 127.0.0.1:${String(vncHostPort)}`);
  }

  const webHostPort = await publishedHostPort(containerName, WEB_CONTAINER_PORT);
  if (webHostPort) {
    log(
      `web port reserved on host 127.0.0.1:${String(webHostPort)} ` +
        `(forwards to the web service once agentbox.yaml sets a service expose:)`,
    );
  }

  // sshd: mint the per-box key under the box dir's ssh/, install it into the
  // box's authorized_keys, launch sshd, resolve the loopback host port. The key
  // dir lives inside boxDir so `destroy` (which rm -rf's boxRunDirFor) wipes the
  // private key with it. Best-effort — a failed bring-up leaves the box usable
  // over `docker exec`, just without `agentbox open`/SSH.
  const ssh = await setUpBoxSshd(containerName, join(boxDir, 'ssh'), `agentbox-${name}-${id}`);
  if (ssh.up && ssh.sshHostPort) {
    log(`sshd up on host 127.0.0.1:${String(ssh.sshHostPort)} (loopback-only)`);
  } else {
    log(
      `sshd did not come up: ${ssh.reason ?? 'unknown'} (open/SSH unavailable; docker exec still works)`,
    );
  }

  // Portless: register `https://<box-name>.localhost -> 127.0.0.1:<webHostPort>`
  // and a parallel `https://vnc-<box-name>.localhost -> 127.0.0.1:<vncHostPort>`
  // for the noVNC viewer. Best-effort — Portless is user-installed and never
  // required; any failure here just leaves the box on its loopback URL.
  // Skipped on OrbStack (which already has <container>.orb.local).
  let portlessAliasName: string | undefined;
  let portlessUrl: string | undefined;
  let portlessVncAliasName: string | undefined;
  let portlessVncUrl: string | undefined;
  if (opts.portless === true && (webHostPort || (vncEnabled && vncHostPort))) {
    try {
      const engine = await detectEngine();
      if (engine === 'orbstack') {
        log('portless: skipped (OrbStack already provides <container>.orb.local)');
      } else {
        const portless = await detectPortless();
        if (!portless.installed) {
          log('portless not installed — run `npm install -g portless` for a <name>.localhost URL');
        } else {
          if (webHostPort && !skipWebProxyAlias(opts.agents, log)) {
            if (await portlessAlias(name, webHostPort)) {
              portlessAliasName = name;
              // Resolve the real URL from the proxy: scheme + port depend on how
              // the proxy was started (http://…:1355 no-TLS, or https://… on :443).
              portlessUrl = await portlessGetUrl(name);
              log(`portless alias ${portlessUrl} -> 127.0.0.1:${String(webHostPort)}`);
              // When the host proxy is TLS, the in-box VNC Chromium / Playwright
              // hit `https://<name>.localhost` (via host.docker.internal) and
              // reject the host's self-signed CA. Copy it in and trust it
              // in the box (system store + vscode NSS db) and point Node at it.
              // agent-browser already gets IGNORE_HTTPS_ERRORS via portlessEnv;
              // this covers everything else. http (no-TLS :1355) has no cert.
              if (portlessUrl.startsWith('https://')) {
                await trustInBoxPortlessCa(containerName, opts.portlessStateDir, log);
              }
            } else {
              log('portless alias failed (best-effort) — box still reachable on the loopback URL');
            }
          }
          if (vncEnabled && vncHostPort) {
            const vncAlias = `vnc-${name}`;
            if (await portlessAlias(vncAlias, vncHostPort)) {
              portlessVncAliasName = vncAlias;
              portlessVncUrl = await portlessGetUrl(vncAlias);
              log(`portless alias ${portlessVncUrl} -> 127.0.0.1:${String(vncHostPort)}`);
            } else {
              log(
                'portless vnc alias failed (best-effort) — VNC still reachable on the loopback URL',
              );
            }
          }
          if (!portless.proxyRunning && (portlessAliasName || portlessVncAliasName)) {
            log(`portless proxy not running — start it with \`${portlessStartHint()}\``);
          }
        }
      }
    } catch (err) {
      log(`portless: ${err instanceof Error ? err.message : String(err)} (best-effort, ignored)`);
    }
  }

  // Final record: the provisional base plus the fields only known after the
  // container was up (published host ports, portless aliases, applied carry).
  const record: BoxRecord = {
    ...baseRecord,
    carry: carrySummary,
    vncHostPort: vncHostPort ?? undefined,
    webHostPort: webHostPort ?? undefined,
    sshHostPort: ssh.sshHostPort ?? undefined,
    // Only advertise an ssh-config alias when sshd actually bound (`up`). Docker
    // publishes the -p 0:22 host port regardless, so gating on the port alone
    // would point `~/.ssh/config` at a dead loopback port when sshd failed to
    // start. A later `start`/`open` re-runs setUpBoxSshd and records it once up.
    ssh:
      ssh.up && ssh.sshHostPort
        ? {
            host: '127.0.0.1',
            user: 'vscode',
            identityFile: ssh.identityFile,
            port: ssh.sshHostPort,
          }
        : undefined,
    portlessAlias: portlessAliasName,
    portlessUrl,
    portlessVncAlias: portlessVncAliasName,
    portlessVncUrl,
  };
  await recordBox(record);
  // Regenerate `~/.agentbox/ssh/config` so `ssh <box>`, `agentbox open` (sshfs)
  // and the Codex launcher have a live alias. Reads state.json (just written) —
  // best-effort, never fail create over the ssh-config write.
  if (record.ssh) {
    try {
      await syncAgentboxSshConfig();
    } catch (err) {
      log(
        `ssh-config sync failed (best-effort): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { record, imageBuilt: built, resync: resyncResult };
}

/**
 * One repo's identity for its worktree record: its `origin` (credential-free)
 * and the repo key of it, computed here with this machine's ssh aliases. Empty
 * for a repo with no `origin`.
 */
async function repoIdentity(
  hostMainRepo: string,
): Promise<{ originUrl?: string; repoKey?: string }> {
  const r = await execa('git', ['-C', hostMainRepo, 'remote', 'get-url', 'origin'], {
    reject: false,
  }).catch(() => null);
  const raw = r && r.exitCode === 0 ? r.stdout.trim() : '';
  if (!raw) return {};
  const originUrl = stripRepoUrlCredentials(raw);
  const repoKey = await repoKeyAtEdge(raw).catch(() => undefined);
  return { originUrl, ...(repoKey ? { repoKey } : {}) };
}

/**
 * The host's resolved repo list as the scan's shape. The root (`path: ''`) is
 * the workspace itself; an extra may live anywhere on this machine (a checkout
 * from the registry), and its `.git` is bind-mounted from there.
 */
export function reposFromPlan(
  plan: readonly BoxRepoSource[],
  workspace: string,
): DetectedGitRepo[] {
  return plan.map((r) => {
    if (!r.folder) {
      throw new GitWorktreeError(
        `docker boxes need a local checkout of ${r.url ?? r.path}; clone it or use a cloud provider`,
      );
    }
    return r.path === ''
      ? { kind: 'root', hostMainRepo: workspace, relPathFromWorkspace: '' }
      : { kind: 'nested', hostMainRepo: r.folder, relPathFromWorkspace: r.path };
  });
}
