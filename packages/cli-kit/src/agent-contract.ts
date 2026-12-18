/**
 * The contract between `buildAgentCommand()` and one agent.
 *
 * `agentbox claude`, `agentbox codex` and `agentbox opencode` were three
 * hand-maintained clones: 4,866 lines, of which ~1,070 were byte-identical once
 * the agent's name was normalised out. Everything an agent genuinely needs to
 * say for itself is here, split three ways:
 *
 * - {@link AgentRuntime} — the docker-side bindings and the agent's own login
 *   code. It lives in `agents/<id>/runtime.ts`, so a path that only needs to
 *   restart a session (`agent-sessions.ts`) can load it without pulling a
 *   commander tree behind it.
 * - {@link AgentCommandText} — the strings that differ. Almost every option's
 *   help is identical modulo the agent name; only the ones that are genuinely
 *   different are slots here, and `test/_fixtures/agent-cli-surface.json` is
 *   what proves the rest really were the same.
 * - {@link AgentCommandHooks} — the five places an agent runs its OWN code
 *   inside the shared body. Deliberately a closed, small set: if an agent needs
 *   a sixth, the body is not actually shared and forking it is the honest answer.
 */
import type { AttachOpenIn, EffectiveConfig, UserConfig } from '@agentbox/config';
import type { AgentId, Provider, ResolvedCarryEntry } from '@agentbox/core';
import type {
  AccountIdentityReader,
  BoxRecord,
  CreateBoxOptions,
  DockerRun,
} from '@agentbox/sandbox-docker';
import type { Command } from 'commander';
import type { AgentLoginBinding } from './agent-login-bindings.js';
import type { ResolvedTeleport } from './teleport-types.js';
import type { AgentSyncSpec } from '@agentbox/sandbox-core';

/** Result of an agent's guided-or-passthrough sign-in. */
export interface SignInResult {
  ok: boolean;
  error?: string;
  cancelled?: boolean;
}

/** Extra wrapped-attach wiring only some agents have (claude's clipboard paste). */
/**
 * The two paste hooks an agent contributes to a wrapped attach.
 *
 * Declared here rather than `Pick`ed off `WrappedAttachOptions`: that type lives
 * in the CLI's PTY compositor, and this contract has to be importable by an
 * agent PACKAGE, which cannot import `apps/cli`. The compositor's options type
 * is structurally compatible, so the direction of the dependency is the only
 * thing that changed.
 */
export interface AttachExtras {
  onPasteImage?: () => Promise<'pasted' | 'no-image' | 'error'>;
  onPasteImageFile?: (hostPath: string) => Promise<string | null>;
}

/**
 * Where a cloud create runs. Mirrors `control-plane/route-create.ts`'s union —
 * two variants, and the contract only ever reads `where`.
 */
export type CreateRouting = { where: 'hub' } | { where: 'local'; fellBackReason?: string };

/**
 * An agent's verdict on its own host credentials, for the `-i` pre-flight.
 * `'expired'` is the present-but-unrenewable case; an agent with no such
 * concept simply never returns it.
 */
export type HostCredVerdict =
  | { status: 'ok' }
  | { status: 'missing' }
  | { status: 'expired'; message: string };

/**
 * How the box's recorded session is brought back — read by `agent-sessions.ts`
 * on restart/unpause, and by `<agent> attach` when a down box comes back up.
 * Absent for an agent whose registry row says `caps.resume: false`.
 */
export interface AgentResumeSupport {
  /**
   * Args that resume the box's recorded session, or null if there is none.
   * `exec` runs a read-only shell snippet in the box and returns its trimmed
   * stdout ('' on any failure) — the probe is a pointer file the in-box activity
   * hooks maintain.
   *
   * The result is always APPENDED to the user's args, never prepended: codex's
   * `resume` is a subcommand that must follow the global flags, and claude's
   * `--resume <id>` is order-insensitive, so one rule covers both.
   */
  resumeArgs(exec: (script: string) => Promise<string>): Promise<string[] | null>;
}

/** The docker-side bindings + login code for one agent. */
/**
 * What a login action needs from the app. Two leaf calls, injected rather than
 * imported: `syncAgentCredentialsIfChanged` reaches the control-plane module
 * (2,700 lines) and `handleLifecycleError` maps an error to an exit code — both
 * live in `apps/cli`, which an agent package cannot import.
 */
export interface AgentLoginHost {
  /** Push a refreshed credential to the control box. Best-effort, never throws. */
  syncCredentialsIfChanged(): Promise<void>;
  /** Map a lifecycle error to a message + exit code. Never returns. */
  fail(err: unknown): never;
  /**
   * After a NAMED account's login succeeded against `volume`: store it in the
   * host account store and report the outcome. Throws when nothing usable was
   * captured.
   */
  captureAccountLogin(o: { account: { id: string }; volume: string; image: string }): Promise<void>;
  /**
   * After a NAMED account's login did NOT complete: remove `volume` when the
   * store has no row for the account (a first login), so no orphan volume is
   * left. Best-effort, never throws. Optional for older hosts.
   */
  dropOrphanAccountVolume?(o: { account: { id: string }; volume: string }): Promise<void>;
}

export interface AgentRuntime {
  /** Shared docker config volume — the one a throwaway login container writes. */
  sharedVolume: string;
  /** Thrown when the in-box tmux session cannot be started; caught by name. */
  SessionError: new (...args: never[]) => Error;

  startSession(o: {
    container: string;
    args: string[];
    sessionName: string;
    boxName: string;
    workspacePath: string;
  }): Promise<void>;
  sessionInfo(container: string, sessionName: string): Promise<{ running: boolean }>;
  ensureInstalled(container: string, o: { onProgress: (line: string) => void }): Promise<unknown>;
  /**
   * Seed the box volume from the host config. A result carrying
   * `loopbackEndpoints` (host-loopback model endpoints rewritten to
   * `host.docker.internal`, #403) is reported by `<agent> start`.
   */
  ensureVolume(
    target: { volume: string },
    o: {
      syncFromHost: boolean;
      image: string;
      hostWorkspace?: string;
      /**
       * A NAMED LLM account's volume: seed the host's config but never the
       * host's identity — not its credential file (the owner's real login; a
       * copy is one more holder for a refresh to revoke) and not any cached
       * account profile (claude's `oauthAccount`), which would mislabel it.
       */
      account?: string;
    },
  ): Promise<unknown>;
  buildAttachArgv(container: string, sessionName: string | undefined): string[];

  /**
   * The volume `<agent> start` rsyncs the host config into, or undefined to skip
   * the sync entirely. Not the same question for every agent: claude falls back
   * to the shared volume (its config always syncs), while codex and opencode
   * skip when the box has no volume of theirs mounted — a box created by a plain
   * `agentbox create` on a host with no such config.
   */
  resolveConfigVolume(box: BoxRecord): string | undefined;
  /** The `createBox` per-agent config option (`{ codexConfig: { isolate } }`). */
  createBoxConfig(isolate: boolean): Partial<CreateBoxOptions>;

  /** `<agent>.sessionName` — a typed accessor, because `@agentbox/config` is a
   *  zero-dependency leaf and cannot read the agent registry to generate keys. */
  sessionNameOf(cfg: EffectiveConfig): string;
  /** `box.isolate<Agent>Config`. */
  isolateOf(cfg: EffectiveConfig): boolean;
  /**
   * Per-invocation config overrides this agent's own flags produce:
   * `--session-name`, `--dangerously-skip-permissions` and
   * `--isolate-<id>-config`. Returned as a `UserConfig` fragment because the
   * keys live under per-agent blocks (`codex.sessionName`,
   * `box.isolateCodexConfig`) that `@agentbox/config` cannot generate — it is a
   * zero-dependency leaf with no access to the agent registry.
   */
  cliOverrides(o: {
    sessionName?: string;
    skipPermissions?: boolean;
    isolate?: boolean;
    /**
     * The command's parsed options, for an agent whose `extendCommand` added
     * flags of its own (antigravity's `--remote-control`): it maps them into its
     * own config block. Other agents ignore it.
     */
    agentOptions?: Readonly<Record<string, unknown>>;
  }): Partial<UserConfig>;

  /**
   * Launch flags this agent adds from its own settings (antigravity's
   * `--remote-control`), already folded into `skipPermissions.apply`. A queued
   * `-i` run sends its argv raw and the worker rebuilds config from the job, so
   * the submitter prepends these to the job's argv: a setting given as a flag
   * on this command must not stay behind.
   */
  settingLaunchArgs?(cfg: EffectiveConfig): string[];

  /**
   * The agent's Remote Control flag (antigravity's `--remote-control`), when it
   * has one. A box launched with it at create records that
   * (`BoxRecord.remoteControl`), and every relaunch adds it again. The command's
   * `--[no-]remote-control` maps to `agentOptions.remoteControl`.
   */
  remoteControlFlag?: string;

  /**
   * The agent's "never prompt me" flag, or null when it has none (opencode).
   * Non-null is also what makes the command grow
   * `--dangerously-skip-permissions` / `--no-…`.
   */
  skipPermissions: {
    /** The flag as the agent spells it — quoted in this option's help. */
    flag: string;
    /** What the flag does, in the user's words: `auto-accept tool use`. */
    effect: string;
    /** Prepend the flag unless the user already governed that surface. */
    apply(args: string[], cfg: EffectiveConfig): string[];
  } | null;

  /** First-run sign-in offer before a DOCKER box is built. Silent no-op when
   *  already authenticated / non-TTY / `--yes`. */
  offerDockerLogin(o: { image: string; yes: boolean; hostWorkspace: string }): Promise<void>;
  /** Same offer before a CLOUD box: cloud has no shared volume, so the login has
   *  to land in the host backup for the per-box push to seed. */
  offerCloudLogin(o: { image: string; yes: boolean; hostWorkspace: string }): Promise<void>;
  /**
   * One line per piece of host config the box will NOT receive, printed before
   * the box is built so a missing setup does not look like data loss — Pi's MCP
   * servers defined outside `~/.pi/agent` are the case. Names files only, never
   * their contents. Absent = nothing to say.
   */
  hostConfigNotices?(): Promise<string[]>;
  /** The `<agent> login` subcommand's sign-in: guided under a pty, or the
   *  agent's own TUI when forced / unavailable. */
  signIn(
    image: string,
    extraArgs: string[],
    o: {
      passthrough?: boolean;
      /**
       * Sign in against this volume instead of `sharedVolume` — a named LLM
       * account's. The login must then leave the shared volume, the legacy
       * host backup and custody alone: the caller captures the result into
       * the account store.
       */
      volume?: string;
      /**
       * The agent's native browser login, its localhost callback carried in
       * from this computer, instead of the default flow. Only when
       * {@link AgentRuntime.browserLogin} is set; never falls back.
       */
      browser?: boolean;
    },
  ): Promise<SignInResult>;
  /**
   * True when `signIn({ browser: true })` runs the agent's native browser
   * login (a listener on the container's localhost, the callback carried in
   * from this computer): `agentbox <agent> login --browser`, and
   * `credentials add|renew … --browser`.
   */
  browserLogin?: boolean;
  /**
   * How to read a display identity (email, org, plan) off a captured login.
   * Absent = the account list shows none. Display only, never a decision.
   */
  accountIdentity?: AccountIdentityReader;
  /**
   * True when this runtime honours `ensureVolume({ account })` and
   * `signIn({ volume })`, so a named login lands in the account's own volume.
   * `agentbox credentials add <agent> <name> --login` refuses a `login` account without it.
   */
  supportsAccountLogin?: boolean;
  /**
   * Seed a sign-in volume on an engine this machine's config does not reach
   * (a control box's, where the hub signs in): only the first-run state the
   * agent's login and its warm-up need (claude's pre-onboarded
   * `_claude.json`, where it then writes who signed in). Absent = nothing.
   */
  seedLoginVolume?(volume: string, image: string, docker: DockerRun): Promise<void>;
  /** Guided-login binding — used by `agentbox <agent> login` machinery. */
  loginBinding(o: {
    image: string;
    extraArgs?: string[];
    /** Sign in against this volume (a named account's) instead of `sharedVolume`. */
    volume?: string;
    writeLog?: (line: string) => void;
    /**
     * Where the binding's own docker checks (verify, warm-up) run: a control
     * box's engine for a hub sign-in there. Default: this machine's docker.
     */
    docker?: DockerRun;
  }): AgentLoginBinding;
  /**
   * Before a named account's volume is signed in again: drop what the previous
   * login left there that the new one must not inherit (claude's cached
   * profile). Absent = nothing to drop.
   */
  resetAccountVolume?(
    volume: string,
    image: string,
    o?: {
      /**
       * Only the cached profile (claude's `oauthAccount`): for a volume every
       * default box mounts live, whose API-key answers must stay.
       */
      profileOnly?: boolean;
    },
  ): Promise<void>;
  /**
   * Whether `<agent> login` needs a terminal. `always` for a flow that prompts
   * (opencode's provider picker); `interactive-only` when the guided flow needs
   * no keystroke at all (codex's device code) and only the `--interactive`
   * passthrough does.
   */
  loginNeedsTty: 'always' | 'interactive-only';
  /**
   * Whether a non-TTY run must already have usable credentials. True for claude:
   * without a terminal there is no way to complete an in-box login, so booting a
   * box whose agent then sits on its login screen wastes the user's time. Absent
   * means "don't check".
   */
  requireCredsWhenNonTty?(): Promise<boolean>;
  /**
   * This agent's verdict on its own host credentials, for the `-i` pre-flight.
   *
   * Required, not optional: the shared helper used to dispatch with
   * `agent === 'codex' ? … : opencode`, so an agent nobody had wired got
   * OpenCode's check and a wrong answer. Making it part of the contract turns
   * that into a compile error.
   */
  hostCredStatus(o: {
    image: string;
    env: NodeJS.ProcessEnv;
    isCloud: boolean;
  }): Promise<HostCredVerdict>;
  /** An agent whose login is a protocol of its own replaces the default
   *  subcommand body here — see `command/login.ts`. */
  loginCommand?: {
    /** Extra flags, declared BEFORE `--interactive`. */
    options?(cmd: Command): void;
    /**
     * Replaces the whole action.
     *
     * `host` carries the two app-level calls a login needs and an agent package
     * cannot import: pushing a refreshed credential to a control box, and the
     * CLI's error-to-exit-code mapping. Both are leaf calls — plain data in,
     * nothing back — so injecting them is what lets this action live in the
     * agent's own package instead of the app.
     */
    run(args: string[], opts: Record<string, unknown>, host: AgentLoginHost): Promise<void>;
  };
  /**
   * Whether `agentbox <agent>` probes for the binary on a freshly created box.
   * False for claude, which never has: its create always derives an image with
   * the agent baked in. Turning it on would be a behavior change on the daily
   * driver's hot path, so it stays declared rather than silently unified.
   */
  ensureInstalledOnCreate: boolean;

  resume?: AgentResumeSupport;

  /**
   * Before the hub restarts this agent in a box onto a pasted token account (an
   * account switch, the subscription move of a reassign): make the box's own
   * config take that token. For an agent that asks before using a key it has
   * not seen: claude's "Do you want to use this API key?" defaults to No, and a
   * detached session would sit on it. Throws when it could not. Any provider;
   * absent = nothing to do.
   */
  prepareTokenAccount?(o: { provider: Provider; box: BoxRecord; account: string }): Promise<void>;
}

/** Per-agent help strings that are genuinely different, not just re-spelled. */
export interface AgentCommandText {
  /** Parent command description. */
  description: string;
  /** `--isolate-<id>-config`: the volume as the user thinks of it (`~/.codex`). */
  isolateVolumeLabel: string;
  /** `start --no-sync-config`: what gets rsynced (`~/.codex`, `OpenCode config`). */
  syncConfigLabel: string;
  /** Example args after `--`, e.g. `-m gpt-5.4`. */
  argsExample: string;
  /** Appended to `-v, --verbose`'s description. */
  verboseExtra?: string;
  /** Appended to `-i, --initial-prompt`'s description. */
  initialPromptExtra?: string;
  /** How this agent names a session handle: `id` or `uuid`. */
  resumeIdWord: string;
  /** Refusal for `-i` alongside `-c` / `--resume`. */
  resumeWithPromptError: string;
  /** Warning when `--via-hub` is overruled because host state is teleported at
   *  create time and the hub worker cannot reproduce it. */
  hubIncompatibleReason: string;
  /** `-c` / `--resume` help. Replaced wholesale when `caps.teleport` is a stub. */
  continueHelp: string;
  resumeHelp: string;
  /** Same two, on the `start` subcommand (shorter — no "and resume from it"). */
  startContinueHelp: string;
  startResumeHelp: string;
  attachDescription: string;
  startDescription: string;
  /** Refusal when `--resume`/`-c` targets a box whose session is already live. */
  resumeIntoRunningError(boxName: string): string;
  loginDescription: string;
  loginArgsHelp: string;
  loginInteractiveHelp: string;
}

/** What the create body has already resolved when a hook runs. */
/**
 * App capabilities an agent's hooks can ask for.
 *
 * These are things the CLI *application* owns — the setup wizard, base-image
 * freshness and re-bake, host clipboard capture, plan-file staging. An agent
 * package cannot import them: it sits BELOW `apps/cli` in the graph, so
 * reaching for them directly would make `apps/cli -> agent package -> apps/cli`.
 *
 * So they are passed in. That is the whole reason this interface exists, and it
 * is what let claude's command descriptor move into `@agentbox/agent-claude`
 * alongside the other three. Nothing here is claude-specific: any agent that
 * wants a setup wizard or image paste gets the same seam.
 */
export interface AgentHostServices {
  /**
   * Run the first-run setup wizard, and act on its answer.
   *
   * Deliberately one call rather than three. The caller used to resolve the
   * create route, decide whether this machine's base was even relevant, grade
   * its freshness, run the wizard, and re-bake on `rebuildBase` — five steps of
   * pure app policy that had nothing to do with the agent asking for them. All
   * of it is on this side of the seam now; the agent passes the one thing only
   * it knows and reads plain data back.
   */
  setupWizard(req: AgentSetupWizardRequest): Promise<AgentSetupWizardOutcome>;
  /**
   * Stage a host file for upload into the box as an agent "plan" — resolved on
   * the host so a bad path fails before the user pays for a box. Throws on a
   * missing file; the message is already user-facing.
   */
  resolvePlanFile(req: AgentPlanFileRequest): Promise<ResolvedTeleport>;
  /** Host clipboard / image upload, for an agent whose TUI accepts pasted images. */
  clipboard: AgentClipboardServices;
  /** One-time nudge to install the host skill. Safe to call unconditionally. */
  showInstallHint(): void;
}

export interface AgentSetupWizardRequest {
  /**
   * False when the user named a checkpoint explicitly (`--snapshot`). A default
   * that turned out to be stale or dead may be discarded; an explicit one never is.
   */
  checkpointFromDefault: boolean;
}

/**
 * The wizard's answer, as an agent sees it. A subset of the app's own outcome:
 * `rebuildBase` is absent on purpose — the re-bake already happened behind
 * {@link AgentHostServices.setupWizard}.
 */
export interface AgentSetupWizardOutcome {
  action: 'proceed' | 'switch-to-claude' | 'launch-with-prompt';
  /** The opening turn the user typed, when `action` is `launch-with-prompt`. */
  initialPrompt?: string;
  /** Host files picked in the env-import multiselect, relative to the workspace. */
  envFilesToImport?: string[];
  /** The resolved default checkpoint must not be used — stale, or its artifact is gone. */
  discardCheckpoint?: boolean;
}

export interface AgentPlanFileRequest {
  /** Host path, `~` allowed. */
  path: string;
  hostCwd: string;
  log: (line: string) => void;
  /**
   * In-box directory to upload the plan into — the asking agent's own
   * (`/home/vscode/.claude/plans` for claude). Passed rather than looked up so
   * the staging helper stays agent-neutral.
   */
  boxParentDir: string;
}

export interface AgentClipboardServices {
  /**
   * Whether this host can capture a clipboard image at all (macOS, or a Linux
   * desktop with xclip/wl-paste). When false the agent should leave Ctrl+V
   * alone rather than intercept it for a guaranteed-empty paste.
   */
  available(): Promise<boolean>;
  /** Paste the host clipboard image into the box. */
  pasteImage(box: BoxRecord): Promise<'pasted' | 'no-image' | 'error'>;
  /** Upload a host image file into the box; resolves to the in-box path, or null. */
  pasteImageFile(box: BoxRecord, hostPath: string): Promise<string | null>;
}

export interface AgentCreateContext {
  opts: Record<string, unknown>;
  /**
   * Whether this create runs on the control box or here — resolved lazily and
   * memoised. Claude's setup wizard has to know before it can decide whether
   * this machine's stale base is even going to be used; the other agents only
   * ask inside the cloud branch, and a docker run that never asks never pays
   * the control-box round trip.
   */
  routing(): Promise<CreateRouting>;
  /** Host workspace (`-w`). */
  workspace: string;
  cfg: EffectiveConfig;
  projectRoot: string;
  providerName: string;
  /** Append a line to `~/.agentbox/logs/<agent>.log`. */
  writeLog(line: string): void;
  /** Close the command log and exit — hooks that refuse must not leak the fd. */
  fail(message: string, code?: number): never;
  /** App capabilities a hook may need; see {@link AgentHostServices}. */
  host: AgentHostServices;
}

/**
 * A host-side payload prepared BEFORE any box work, uploaded once the box
 * exists. Session teleport and claude's `--plan` are the same shape: resolve on
 * the host so a bad session id fails before the user pays for a box, upload
 * after create, then optionally prefix the agent's argv.
 */
export interface PreparedSeed {
  /** Progress label, e.g. `uploading claude session into box`. */
  label: string;
  /** Free-form marker so a later hook can find the seed it produced. */
  tag?: string;
  resolved: ResolvedTeleport;
  /** Args prefixed onto the agent's argv once the upload succeeds. */
  forwardArgs: string[];
  /** True when this seed owns the agent's opening turn, so a resync conflict
   *  warning goes to stderr instead of being injected as a prompt. */
  ownsFirstTurn: boolean;
}

export interface AgentPreflight {
  seeds: PreparedSeed[];
  /**
   * Forces a local build even when a control box is configured — host state
   * teleported at create time cannot be reproduced by the hub worker.
   *
   * There is deliberately no companion `reason` field: the wording lives once,
   * on `text.hubIncompatibleReason`. When a hook could supply it, claude's
   * `--plan`-only path forgot to, and `--via-hub` printed a blank warning line.
   */
  hubIncompatible?: boolean;
}

/** Adjustments a `beforeCreate` hook can make (claude's setup wizard). */
export interface AgentCreateAdjust {
  /**
   * Replace the resolved checkpoint. Present-but-undefined means "drop it" (the
   * wizard discarding a stale or dead default), which is why the body tests for
   * the KEY rather than for a truthy value.
   */
  checkpointRef?: string | undefined;
  /** Rewrite the agent's argv before skip-permissions is layered on. */
  argsTransform?: (args: string[]) => string[];
  /** True when `argsTransform` seeded the agent's opening turn, so a resync
   *  conflict warning must go to stderr instead of becoming a second prompt. */
  seedsFirstTurn?: boolean;
  /** Host files to copy into `/workspace` at create time (the wizard's
   *  env-import multiselect). */
  envFilesToImport?: string[];
  /** Stop here — the hook already did the work (or the user cancelled). */
  done?: boolean;
}

/** What `beforeCreate` additionally knows: the body has resolved both by then. */
export interface AgentBeforeCreateContext extends AgentCreateContext {
  /** The checkpoint the box would boot from, before any hook adjusts it. */
  checkpointRef: string | undefined;
  preflight: AgentPreflight;
}

export interface AgentCommandHooks {
  /**
   * Resolve any ADDITIONAL host state before box work — claude's `--plan`.
   * Session teleport is not here: it is shared, and `base` is what the body
   * already resolved from `-c` / `--resume`, to be extended rather than redone.
   */
  preflight?(ctx: AgentCreateContext, base: AgentPreflight): Promise<AgentPreflight>;
  /** Runs after the gates and before the box is created. */
  beforeCreate?(ctx: AgentBeforeCreateContext): Promise<AgentCreateAdjust>;
  /**
   * Runs on a freshly created docker box, before the agent session starts.
   * Returns lines to log AFTER the spinner stops (claude's plugin-cache prune),
   * so they don't get overwritten by the next spinner message.
   */
  afterCreate?(
    box: BoxRecord,
    ctx: AgentCreateContext & { message: (line: string) => void },
  ): Promise<HookOutput | void>;
  /**
   * Runs on `<agent> start` / `<agent> attach` after the config volume is
   * synced, before the agent is launched. `o.volume` may be a staging volume
   * that is mirrored into the container afterwards (a box created for another
   * agent), so this hook writes through the volume only and must not touch the
   * container's config dir: the mirror would undo it.
   */
  afterVolumeSync?(
    box: BoxRecord,
    o: { volume: string; message: (line: string) => void },
  ): Promise<HookOutput | void>;
  /**
   * Runs after {@link afterVolumeSync}, once the config is live in the
   * container — for work done inside the box (claude's plugin native-deps
   * rebuild). `volume` is set only when the container really mounts it.
   */
  afterConfigSync?(
    box: BoxRecord,
    o: { volume?: string; message: (line: string) => void },
  ): Promise<HookOutput | void>;
  /**
   * Extra wrapped-attach wiring (claude's clipboard paste handlers).
   *
   * Takes the clipboard services alone, not the full {@link AgentHostServices}:
   * attach runs outside a create, so there is no route, checkpoint or wizard to
   * hand it. Passing a bag whose other members would throw would be a lie about
   * what is available here.
   */
  attachExtras?(box: BoxRecord, clipboard: AgentClipboardServices): Promise<AttachExtras>;
  /** Last word on the built command — extra options, extra subcommands. */
  extendCommand?(cmd: Command, subcommands: AgentSubcommands): void;
  /**
   * Runs once a detached (`-d`) docker create has started the session, with
   * the argv it was launched with. Returns lines printed after the recap
   * (antigravity's Remote Control takeover URL).
   */
  afterDetachedStart?(
    box: BoxRecord,
    o: { sessionName: string; args: readonly string[]; progress: (line: string) => void },
  ): Promise<string[] | void>;
}

/**
 * What a hook that runs UNDER the spinner hands back. Anything it wants the user
 * to read has to wait for `spinner.stop()` — a `log.warn` while the spinner is
 * live fights it for the line — so the hook returns callbacks instead of
 * printing.
 */
export interface HookOutput {
  deferred?: (() => void)[];
}

/** The subcommands the factory built, handed to `extendCommand`. */
export interface AgentSubcommands {
  attach: Command;
  start: Command;
  login: Command;
}

export interface AgentCliSpec {
  id: AgentId;
  /** The registry row, by reference. */
  spec: AgentSyncSpec;
  /** Product name in prose: `Claude Code`, `OpenAI Codex`, `OpenCode`. */
  productName: string;
  /** Short name for intro/outro lines: `Claude`, `Codex`, `OpenCode`. */
  shortName: string;
  runtime: AgentRuntime;
  text: AgentCommandText;
  hooks?: AgentCommandHooks;
  /**
   * Whether this agent's launch can carry an opening turn. False for OpenCode,
   * whose interactive launch takes no seed prompt at all — so a resync-conflict
   * warning is always surfaced on stderr rather than injected.
   */
  acceptsSeedPrompt: boolean;
  /**
   * When the first-run sign-in offer and the Portless opt-in are asked.
   *
   * `before-gates` (claude) puts them ahead of the carry gate and the setup
   * wizard, so the user has signed in before the wizard can spend minutes
   * re-baking a stale base. `before-create` (codex, opencode) puts them right
   * before the box is built, which on the cloud path is AFTER the hub-routing
   * decision — so a box the control box is going to build never prompts for a
   * local login it will not use. Both orders are deliberate; unifying them would
   * lose one of the two properties.
   */
  signInOfferTiming: 'before-gates' | 'before-create';
  /** Attach to this agent's tmux session through the wrapped-pty footer. Built
   *  by the factory from the runtime bindings; set here so the create body can
   *  finish by attaching. */
  attachWrapped: AttachWrapped;
}

/** Attach entry point: never returns (ends in `process.exit`). */
export type AttachWrapped = (
  box: BoxRecord,
  sessionName: string | undefined,
  reattach: string,
  onError?: (msg: string) => void,
  openIn?: AttachOpenIn,
) => Promise<never>;

/** {@link PreparedSeed.tag} for the shared `-c` / `--resume` teleport. */
export const RESUME_SEED = 'resume';

/** Carry entries resolved by the create body's gates. */
export type CarryEntries = ResolvedCarryEntry[];
