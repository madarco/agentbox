/**
 * The shared body of `agentbox <agent>` — create a box and launch the agent.
 *
 * One copy of what used to be three: the queue/`-i` path, the carry and tools
 * gates, git-credential carry, branch selection, the hub route, the cloud
 * delegate and the docker create+attach. Everything genuinely per-agent reaches
 * this through {@link AgentCliSpec} — its runtime bindings for the docker calls,
 * and at most five hooks for the code an agent runs itself.
 */
import { assertDockerUnattendedStartReady } from '../../lib/unattended-start.js';
import { homedir } from 'node:os';
import type { LlmProxyRecord } from '@agentbox/core';
import { expandRemoteUrlAtEdge, resolveLlmProxyRecord } from '@agentbox/sandbox-core';
import { edgeLlmProxyMode, parseLlmProxyFlag } from '../../lib/llm-proxy-flag.js';
import {
  findProjectRoot,
  agentSettings,
  loadEffectiveConfig,
  recordProjectLastUsed,
  registerProject,
  resolveBoxImage,
  resolveDefaultCheckpoint,
  type EffectiveConfig,
  type UserConfig,
} from '@agentbox/config';
import type { ResolvedCarryEntry } from '@agentbox/core';
import { isDefaultAccount, persistentRefusal, resolveCreatePersistent } from '@agentbox/core';
import {
  createBox,
  DEFAULT_BOX_IMAGE,
  detectEngine,
  execInBox,
  recordLastAgent,
} from '@agentbox/sandbox-docker';
import { intro, log, outro } from '@agentbox/cli-kit';
import { reattachRef } from '../../box-ref.js';
import { warnCheckpointAgentMismatch } from '../../checkpoint-lookup.js';
import { assertAgentCredsAvailable, MissingAgentCredsError } from '../../lib/queue/assert-creds.js';
import { buildPromptArgs } from '../../lib/queue/build-prompt-args.js';
import {
  cloudSizingFlags,
  cloudSizingProviderOptions,
  locationIgnoredWarning,
} from '../../lib/cloud-sizing.js';
import { buildHubCreateOpts } from '../../lib/hub-create-opts.js';
import {
  assignTasksBestEffort,
  parseTaskIdsOrExit,
  preflightOrExit,
} from '../../lib/tasks-assign.js';
import { ownerRouteRefusal } from '../../lib/box-owner-flag.js';
import { withHubClient, withHubClientQuiet } from '../../control-plane/with-hub.js';
import { parseMaxOption } from '../../lib/queue/parse-max-option.js';
import { submitQueueJob } from '../../lib/queue/submit.js';
import { captureOpenTerminalContext } from '../../terminal/queue-open.js';
import { hostAwareOpenIn } from '../../terminal/host.js';
import { buildResyncWarning } from '../../lib/resync-warning.js';
import { resolveAttachInOption } from '../../commands/_attach-in.js';
import { cloudAgentAttach, cloudAgentStartDetached } from '../../commands/_cloud-attach.js';
import { recordCreateSkipPermissions } from '../../lib/box-skip-permissions.js';
import { cloudAgentCreate } from '../../commands/_cloud-agent-create.js';
import {
  createCloudBoxViaHubAndAdopt,
  enqueueAgentJobViaHub,
  withHubJobLine,
} from '../../commands/_cloud-agent-via-hub.js';
import { ensureProjectRepoOnControlPlane } from '../../control-plane/ensure-repo-installed.js';
import { resolveCreateRouting, type CreateRouting } from '../../control-plane/route-create.js';
import { localBuildNotice, remoteHubConfigured } from '../../control-plane/remote-hub.js';
import { runCarryGate, runQueuedCarryGate } from '../../lib/carry-gate.js';
import {
  agentSourceIds,
  parseAccountFlags,
  resolveBoxAccounts,
  runModelAuthIngest,
} from '@agentbox/sandbox-core';
import { resolveModelAuth } from '../../lib/model-auth-gate.js';
import { runToolsGate } from '../../lib/tools-gate.js';
import { directGitModeRefusal, resolveGitCredsCarry } from '../../lib/git-creds-gate.js';
import { FromBranchError, UseBranchError, resolveBranchSelection } from '../../lib/from-branch.js';
import { providerForBox, providerForCreate } from '../../provider/registry.js';
import { providerSpecFor, resolveProviderChoice } from '../../provider/spec.js';
import {
  prepareTeleport,
  TeleportError,
  uploadTeleport,
  type ResumeMode,
} from '../../session-teleport/index.js';
import { clampSpinnerLine } from '@agentbox/cli-kit';
import { makeProgressReporter } from '@agentbox/cli-kit';
import { printLaunchRecap } from '../../lib/launch-recap.js';
import { openCommandLog } from '@agentbox/cli-kit';
import { resolveLimits } from '../../limits.js';
import { maybePromptPortless } from '../../portless-prompt.js';
import { handleLifecycleError } from '../../commands/_errors.js';
import { isolateOptionKey, type AgentCreateOptions } from './options.js';
import { RESUME_SEED } from '@agentbox/cli-kit';
import type { AgentCliSpec, AgentCreateContext, AgentPreflight } from '@agentbox/cli-kit';
import { makeHostServices } from './host-services.js';
import { detectHostSession, registerHostManager } from '../../lib/host-session.js';
import { workspaceHub } from '../../lib/workspace-ref.js';
import { readGitOriginUrl } from '@agentbox/sandbox-cloud';
import { reportCheckoutInBackground } from '../../lib/checkouts-report.js';
import { resolveReposOrExit } from '../../lib/box-repos-cli.js';
import { hubRepoRefusal } from '../../control-plane/hub-repos.js';
import type { BoxRepoSource } from '@agentbox/core';
import { skillSelectionFromFlags } from '../../lib/skills/selection.js';
import { autoSeedSkills } from '../../lib/skills/auto-seed.js';
import { autoSeedMcp } from '../../lib/mcp/auto-seed.js';
import { runMcpRequestsGate } from '../../lib/mcp/requests-gate.js';
import { mcpSelectionFromFlags } from '../../lib/mcp/selection.js';
import { checkSkillsDrift, printSkillsNotice } from '../../lib/skills/drift.js';

/** Config overrides the create flags produce; the per-agent keys are delegated. */
function buildCliOverrides(a: AgentCliSpec, opts: AgentCreateOptions): Partial<UserConfig> {
  const box: NonNullable<UserConfig['box']> = {};
  if (opts.hostSnapshot !== undefined) box.hostSnapshot = opts.hostSnapshot;
  if (opts.image !== undefined) box.image = opts.image;
  if (opts.withPlaywright === true) box.withPlaywright = true;
  if (opts.withEnv === true) box.withEnv = true;
  if (opts.vnc === false) box.vnc = false;
  if (opts.persistent !== undefined) box.persistent = opts.persistent;
  if (opts.sharedDockerCache === true) box.dockerCacheShared = true;
  // `<agent>.sessionName`, `<agent>.dangerouslySkipPermissions` and
  // `box.isolate<Agent>Config` — typed accessors, since config is a leaf that
  // cannot generate per-agent keys from the registry.
  const out: Partial<UserConfig> = a.runtime.cliOverrides({
    sessionName: opts.sessionName,
    skipPermissions: opts.dangerouslySkipPermissions,
    isolate: opts[isolateOptionKey(a.id)] === true ? true : undefined,
    agentOptions: opts as Record<string, unknown>,
  });
  const mergedBox = { ...box, ...(out.box ?? {}) };
  if (Object.keys(mergedBox).length > 0) out.box = mergedBox;
  if (opts.portless !== undefined) out.portless = { enabled: opts.portless };
  if (opts.dangerouslyWithCredentials) out.git = { pushMode: 'direct' };
  const attachIn = resolveAttachInOption(opts);
  if (attachIn !== undefined) out.attach = { openIn: attachIn };
  return out;
}

/** `agentArgs` with the agent's setting-driven launch flags ahead, once each. */
export function withSettingLaunchArgs(
  a: Pick<AgentCliSpec, 'runtime'>,
  agentArgs: string[],
  cfg: EffectiveConfig,
): string[] {
  const add = (a.runtime.settingLaunchArgs?.(cfg) ?? []).filter((f) => !agentArgs.includes(f));
  return add.length > 0 ? [...add, ...agentArgs] : agentArgs;
}

/** `--remote-control` / `--no-remote-control` given on this create, for an agent that adds them. */
function explicitRemoteControl(opts: object): boolean | undefined {
  const v = (opts as { remoteControl?: unknown }).remoteControl;
  return typeof v === 'boolean' ? v : undefined;
}

/** The subset of the create flags the background-queue worker replays. */
export function pickQueueCreateOpts(
  a: AgentCliSpec,
  opts: AgentCreateOptions,
): import('@agentbox/relay').QueueJobCreateOpts {
  return {
    workspace: opts.workspace,
    name: opts.name,
    hostSnapshot: opts.hostSnapshot,
    snapshot: opts.snapshot,
    image: opts.image,
    withPlaywright: opts.withPlaywright,
    withEnv: opts.withEnv,
    vnc: opts.vnc,
    resync: opts.resync,
    sharedDockerCache: opts.sharedDockerCache,
    portless: opts.portless,
    sessionName: opts.sessionName,
    ...(a.runtime.skipPermissions
      ? { dangerouslySkipPermissions: opts.dangerouslySkipPermissions }
      : {}),
    ...(explicitRemoteControl(opts) === true ? { remoteControl: true } : {}),
    memory: opts.memory,
    cpus: opts.cpus,
    pidsLimit: opts.pidsLimit,
    disk: opts.disk,
    ...cloudSizingFlags(opts),
    ...(cloudSizingFlags(opts).location ? { locationPinned: true } : {}),
  };
}

/**
 * `-c` / `--resume`: teleport a host session into the new box.
 *
 * Shared, not per-agent, and that is load-bearing. When this lived in each
 * agent's own preflight hook, opencode — which has no teleport and therefore no
 * hook — silently IGNORED `-c` and went on to build a box, instead of refusing
 * the way it always had. `prepareTeleport` already refuses on
 * `caps.teleport: 'stub'` with the reason the registry row carries, so routing
 * every agent through here is both the fix and the reason no agent needs a hook
 * for the common case.
 */
export async function resolveResumeSeed(
  a: AgentCliSpec,
  ctx: AgentCreateContext,
  opts: AgentCreateOptions,
): Promise<AgentPreflight> {
  const wantsResume = opts.continue === true || Boolean(opts.resume);
  if (!wantsResume) return { seeds: [] };

  // An agent without teleport is refused first, before the flag-combination
  // checks below: "not supported for this agent" is the useful answer, and
  // telling someone their two unsupported flags conflict is not.
  const stub = a.spec.caps.teleport === 'stub';
  let mode: ResumeMode;
  if (stub) {
    mode = { kind: 'continue' };
  } else {
    if (opts.continue === true && opts.resume) {
      ctx.fail('only one of -c / --continue / --resume can be passed');
    }
    if (opts.initialPrompt && opts.initialPrompt.length > 0) {
      ctx.fail(a.text.resumeWithPromptError);
    }
    mode = opts.continue === true ? { kind: 'continue' } : { kind: 'resume', id: opts.resume! };
  }

  try {
    const resolved = await prepareTeleport({
      agent: a.id,
      hostCwd: ctx.workspace,
      mode,
      log: ctx.writeLog,
    });
    return {
      seeds: [
        {
          label: `uploading ${a.id} session into box`,
          tag: RESUME_SEED,
          resolved,
          forwardArgs: resolved.forwardArgs,
          ownsFirstTurn: true,
        },
      ],
      hubIncompatible: true,
    };
  } catch (err) {
    if (err instanceof TeleportError) ctx.fail(err.message);
    throw err;
  }
}

export async function runAgentCreate(
  a: AgentCliSpec,
  agentArgs: string[],
  opts: AgentCreateOptions,
): Promise<void> {
  const cmdLog = openCommandLog(a.id);
  intro(`Starting ${a.shortName} in a box...`);

  const fail = (message: string, code = 2): never => {
    log.error(message);
    cmdLog.close();
    process.exit(code);
  };

  const cfgLoaded = await loadEffectiveConfig(opts.workspace, {
    cliOverrides: buildCliOverrides(a, opts),
  });
  const cfg = cfgLoaded.effective;
  // `--llm-proxy` (llm-accounts Phase 7). A hub-bound create sends the MODE and
  // the hub resolves its own upstream; a create that runs on this machine
  // resolves the record here. Validated up front so a typo costs no box.
  const llmProxyMode = edgeLlmProxyMode(opts.llmProxy, cfg);
  // Port and URL are this machine's (global config), the mode the project's.
  // Memoized: resolved once, before the first prompt of a local branch.
  let localLlmProxyP: Promise<{ llmProxy?: LlmProxyRecord }> | undefined;
  const localLlmProxy = (): Promise<{ llmProxy?: LlmProxyRecord }> =>
    (localLlmProxyP ??= loadEffectiveConfig(homedir()).then((g) => {
      const rec = resolveLlmProxyRecord(
        providerName,
        g.effective.llm,
        parseLlmProxyFlag(opts.llmProxy) ?? cfg.llm.proxy,
      );
      return rec ? { llmProxy: rec } : {};
    }));
  const projectRoot = (await findProjectRoot(opts.workspace)).root;
  // `--tasks`: validated against the hub BEFORE any box work, so a typo costs
  // nothing. `assignTasks` is called with whichever handle the chosen create
  // path ends up holding — a job id (queued/hub create) or a box id (inline).
  const taskIds = opts.tasks ? parseTaskIdsOrExit(opts.tasks) : [];
  let taskWorkspaceId: string | null = null;
  if (taskIds.length > 0) {
    taskWorkspaceId =
      (await withHubClient(workspaceHub(), (client) =>
        preflightOrExit(client, projectRoot, taskIds, opts.owner?.trim() || undefined),
      )) ?? null;
    if (!taskWorkspaceId) process.exit(process.exitCode || 1);
  }
  // Inside a claude/codex session, whatever this create produces groups under
  // that session. Detected once, up front: the env it reads does not change.
  const sessionHint = detectHostSession();
  // `--skills` / `--skip-skills` / `--no-skills`: recorded on the box, resolved
  // by the hub's relay each time the box asks for its skills.
  const skillSelection = skillSelectionFromFlags(opts);
  // `--mcp` / `--skip-mcp` / `--no-mcp`, recorded and resolved the same way.
  const mcpSelection = mcpSelectionFromFlags(opts);
  /**
   * Record what the create produced: under the current session's manager, then
   * against `--tasks` (in that order, so the tasks inherit the manager). Never
   * fails the create.
   */
  const recordCreate = async (target: { boxId: string } | { boxJobId: string }): Promise<void> => {
    // Every relaunch of the box follows this create's skip-permissions choice.
    if ('boxId' in target) {
      await recordCreateSkipPermissions(
        target.boxId,
        a.id,
        applySkip(agentArgs),
        explicitRemoteControl(opts),
      );
    }
    if (sessionHint) {
      // Quiet: a docker create never needed the hub, so an unreachable one must
      // not print an error, set a failing exit code, or get auto-started here.
      // The SAME hub the create went to (`workspaceHub()`), so a hub-routed
      // create that already registered this session here only attaches its box
      // to that record instead of minting a second manager on another hub.
      const registered = await withHubClientQuiet(workspaceHub(), (client) =>
        registerHostManager(client, sessionHint, target),
      );
      if (!registered.ok) {
        log.warn(
          `could not register this ${sessionHint.agent} session as a manager: ${registered.error}`,
        );
      }
    }
    if (!taskWorkspaceId) return;
    await withHubClient(workspaceHub(), (client) =>
      assignTasksBestEffort(client, taskWorkspaceId!, taskIds, target),
    );
  };
  // Resolve provider. The cloud path skips docker-only steps (login offer,
  // Portless, createBox) and delegates to cloudAgentCreate.
  const { providerName, remoteHost } = resolveProviderChoice(cfg, { provider: opts.provider });
  const isCloud = providerName !== 'docker';

  /**
   * Memoised: claude's setup wizard needs the routing decision BEFORE it can
   * decide whether this machine's stale base even matters, while codex and
   * opencode only ask inside the cloud branch. Resolving lazily keeps both — a
   * docker run that never asks still never pays the control-box round trip.
   */
  let routingPromise: Promise<CreateRouting> | undefined;
  const routing = (): Promise<CreateRouting> =>
    (routingPromise ??= resolveCreateRouting({
      providerName,
      remoteHost,
      effective: cfg,
      projectRoot,
      forceHub: opts.viaHub,
      forceLocal: opts.local,
      urlFlag: opts.url,
      containerFolders: { ...(opts.repo ? { repoFlags: opts.repo } : {}) },
    }));

  // The box's repos (`--repo`, else `repos:`), resolved once on the first local
  // route that builds a box. A control-box route sends a folder of clones'
  // repos and lets the hub read (and approve) a repo's committed `repos:`.
  let reposPromise: Promise<BoxRepoSource[] | undefined> | undefined;
  const boxRepos = (): Promise<BoxRepoSource[] | undefined> =>
    (reposPromise ??= resolveReposOrExit({
      workspace: opts.workspace,
      flags: opts.repo,
      isDocker: !isCloud,
      ...(opts.carryYes ? { carryYes: true } : {}),
      onClose: () => cmdLog.close(),
    }));
  const refuseReposOnHub = async (): Promise<void> => {
    const refusal = await hubRepoRefusal(projectRoot, opts.repo);
    if (refusal) fail(refusal, 1);
  };

  // Read through getters, not values: the body resolves both AFTER this bag is
  // built (`checkpointRef` below, `preflight` on the next line), and a hook only
  // ever calls into it later — from `beforeCreate`, by which point both are set.
  const late: { checkpointRef?: string; preflight?: AgentPreflight } = {};
  const host = makeHostServices({
    workspace: opts.workspace,
    providerName,
    cfg,
    yes: !!opts.yes,
    routing,
    checkpointRef: () => late.checkpointRef,
    hubIncompatible: () => Boolean(late.preflight?.hubIncompatible),
  });

  const ctx: AgentCreateContext = {
    opts: opts as unknown as Record<string, unknown>,
    workspace: opts.workspace,
    cfg,
    projectRoot,
    providerName,
    writeLog: (line) => cmdLog.write(line),
    fail,
    routing,
    host,
  };

  // Host state resolved BEFORE any box work, so a missing session id or a bad
  // --plan path fails fast and the user doesn't pay for a doomed box.
  const base = await resolveResumeSeed(a, ctx, opts);
  const preflight: AgentPreflight = a.hooks?.preflight ? await a.hooks.preflight(ctx, base) : base;
  late.preflight = preflight;
  // `--owner`: only a hub with users stamps one, so refuse a create built here
  // before anything is spent on it.
  if (opts.owner?.trim()) {
    const refusal = ownerRouteRefusal(
      opts.owner,
      await routing(),
      Boolean(preflight.hubIncompatible),
    );
    if (refusal) fail(refusal, 1);
  }

  const locationWarning = locationIgnoredWarning(providerName, opts.location);
  if (locationWarning) log.warn(locationWarning);

  // Always-on box. `undefined` means "no opinion" and leaves the call to the
  // config layers — passing `false` there would turn a silent default into an
  // opt-out of the user's own `box.persistent`. Resolved here so every branch
  // below (docker, cloud, hub, the -i queue) sends the same value, and refused
  // BEFORE routing so a hub or cloud create cannot slip past a provider whose
  // platform session cap the host can only extend, never remove.
  const persistent = resolveCreatePersistent({ spec: a.spec, flag: opts.persistent });
  if (persistent ?? cfg.box.persistent) {
    const refusal = persistentRefusal(providerName);
    if (refusal) fail(refusal, 1);
  }

  if (cfg.git.pushMode === 'direct' && !isCloud) {
    fail(
      'git.pushMode=direct / --dangerously-with-credentials is not applicable to docker boxes (they run on your host and bind-mount the host .git). Use a cloud provider (e.g. --provider hetzner|e2b|vercel|daytona).',
      1,
    );
  }

  // Refuse copying a git credential into the box when a control box is in play —
  // token leasing does the same laptop-off push without the copy. Checked before
  // routing / the -i path so it can't slip into the hub create.
  const directRefusal = directGitModeRefusal({
    pushMode: cfg.git.pushMode,
    hubInPlay: remoteHubConfigured(cfg) || Boolean(opts.viaHub),
  });
  if (directRefusal) fail(directRefusal, 1);

  // When a control plane is configured, make sure this project's repo is
  // authorized on its GitHub App so the box can lease push tokens.
  await ensureProjectRepoOnControlPlane({
    controlPlaneUrl: cfg.relay.controlPlaneUrl,
    gitPushMode: cfg.git.pushMode,
    hubGitAuth: cfg.hub.gitAuth,
    projectRoot,
    yes: !!opts.yes,
  });

  // Remember what this create picked, for the hub/tray create pickers. Placed
  // after every hard refusal above (so a refused create records nothing) and
  // above ALL the branches below — `-i` local, `-i` via hub, cloud via hub,
  // cloud local, docker inline — so no path is missed. `registerProject` runs
  // first because the record is update-only: this command never registered the
  // project, so the first `agentbox <agent>` in a fresh folder would otherwise
  // have nothing to write to.
  try {
    await registerProject(projectRoot);
    await recordProjectLastUsed(projectRoot, {
      provider: providerSpecFor(providerName, remoteHost),
      agent: a.id,
    });
  } catch {
    /* best-effort UI memory */
  }
  // The checkouts registry, from the same place for the same reason: every
  // branch below is a create from this folder on this machine.
  reportCheckoutInBackground(projectRoot);
  // The first create against a never-seeded skills library uploads this PC's
  // skills; after that a local memo makes it return without a network call.
  const seedScan = await autoSeedSkills({
    announce: (line) => {
      log.info(line);
      cmdLog.write(`skills seed: ${line}`);
    },
    debug: (line) => cmdLog.write(line),
  });
  await autoSeedMcp({
    skip: opts.mcp === false,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !opts.yes,
    announce: (line) => {
      log.info(line);
      cmdLog.write(`mcp seed: ${line}`);
    },
    debug: (line) => cmdLog.write(line),
  });
  // The project's own MCP requests, answered against the hub that will own the box.
  await runMcpRequestsGate({
    projectRoot,
    url: opts.url,
    skip: opts.mcp === false,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !opts.yes,
    announce: (line) => {
      log.info(line);
      cmdLog.write(`mcp requests: ${line}`);
    },
    debug: (line) => cmdLog.write(line),
  });

  const providerDefault = resolveDefaultCheckpoint(cfg, providerName);
  const checkpointRef =
    opts.snapshot && opts.snapshot.length > 0
      ? opts.snapshot
      : providerDefault.length > 0
        ? providerDefault
        : undefined;
  // A `box.defaultCheckpoint<Provider>` captured from another agent's box
  // applies here with no user signal at all — say so. Advisory: it still boots.
  await warnCheckpointAgentMismatch(providerName, projectRoot, checkpointRef, [a.id], (m: string) =>
    log.warn(m),
  );

  const applySkip = (args: string[]): string[] =>
    a.runtime.skipPermissions ? a.runtime.skipPermissions.apply(args, cfg) : args;

  /**
   * Model-auth gate: which of the host's model-provider logins this box gets.
   *
   * Memoised rather than hoisted. The `-i` branch below returns before the
   * foreground gates ever run, which is how `--model-auth` was silently dropped
   * from every background run; calling this from both branches fixes that
   * without reordering the questions the foreground path asks (sign-in, carry,
   * then this). Decided at the host boundary, before anything is created — a
   * refused value must not cost a box, and a prompt must not appear under a
   * spinner.
   */
  let modelAuthPromise: Promise<string[]> | undefined;
  const modelAuth = (): Promise<string[]> =>
    (modelAuthPromise ??= (async () => {
      try {
        const ids = await resolveModelAuth({
          spec: a.spec,
          ...(opts.modelAuth !== undefined ? { flags: opts.modelAuth } : {}),
          settings: agentSettings(cfg, a.spec.id),
          sources: cfgLoaded.sources,
          yes: !!opts.yes,
        });
        for (const id of ids) cmdLog.write(`model auth: granting ${id}`);
        return ids;
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err), 1);
      }
    })());

  // Both account resolutions below can warn about the same config line: each
  // distinct warning prints once.
  const accountWarningsShown = new Set<string>();
  const warnAccounts = (warnings: readonly string[]): void => {
    for (const w of warnings) {
      if (accountWarningsShown.has(w)) continue;
      accountWarningsShown.add(w);
      log.warn(w);
    }
  };
  /**
   * The named LLM account per agent (llm-accounts Phase 3): this agent's, plus
   * each borrowed lender's. Memoised for the same reason as `modelAuth` — both
   * the `-i` and the foreground branch need it, decided before any box exists.
   */
  let accountsPromise: Promise<Record<string, string>> | undefined;
  const boxAccounts = (): Promise<Record<string, string>> =>
    (accountsPromise ??= (async () => {
      try {
        const lenders = agentSourceIds(await modelAuth());
        const r = await resolveBoxAccounts({
          agents: [a.spec.id, ...lenders],
          flags: parseAccountFlags(opts.account, a.spec.id),
          config: cfgLoaded,
          loginOnly: lenders,
        });
        warnAccounts(r.warnings);
        for (const [agent, id] of Object.entries(r.accounts)) {
          cmdLog.write(`account: ${agent} runs on '${id}'`);
        }
        return r.accounts;
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err), 1);
      }
    })());

  /**
   * The account NAMES for a create a remote hub runs (llm-accounts Phase 9):
   * the hub resolves them against its own accounts, which this PC may not
   * hold, so this PC's store is not checked here.
   */
  let hubAccountsPromise: Promise<Record<string, string>> | undefined;
  const hubAccountNames = (): Promise<Record<string, string>> =>
    (hubAccountsPromise ??= (async () => {
      try {
        const lenders = agentSourceIds(await modelAuth());
        const r = await resolveBoxAccounts({
          agents: [a.spec.id, ...lenders],
          flags: parseAccountFlags(opts.account, a.spec.id),
          config: cfgLoaded,
          loginOnly: lenders,
          verify: false,
        });
        warnAccounts(r.warnings);
        return r.accounts;
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err), 1);
      }
    })());

  /** The box runs this agent on a named account, not the host's default login. */
  const namesAccount = async (): Promise<boolean> => {
    const named = (await hubAccountNames())[a.spec.id];
    return Boolean(named) && !isDefaultAccount(named!);
  };

  if (opts.initialPrompt && opts.initialPrompt.length > 0) {
    // Captured as a const so the narrowing survives into the status-line
    // callback below (TS drops property narrowing inside a closure).
    const seedPrompt = opts.initialPrompt;
    // Started before the enqueue so its round trip overlaps it; printed with the
    // "queued" line, which is what an orchestrating session reads.
    const skillsDrift = checkSkillsDrift({
      url: opts.url,
      ...(seedScan ? { local: seedScan } : {}),
      cwd: opts.workspace,
      debug: (line) => cmdLog.write(line),
    });
    // --dangerously-with-credentials is foreground-only (the queue worker doesn't
    // thread git.pushMode=direct, and copying a credential needs a human).
    if (cfg.git.pushMode === 'direct') {
      fail(
        '--dangerously-with-credentials is not supported with -i / background runs — run it in the foreground so you can confirm the credential copy interactively.',
        1,
      );
    }
    // Before the routing round trip, so the question is answered at a bare
    // terminal on either branch — and so a refused source costs no box.
    const borrowCredentials = await modelAuth();
    // Route the background run to the control box when configured — the worker
    // creates the box AND starts the agent with the prompt (laptop off). Local
    // creds aren't needed for the hub path (custody seeds them).
    const iRouting = await routing();
    if (iRouting.where === 'hub') {
      await refuseReposOnHub();
      const accounts = await hubAccountNames();
      const hubOpts = buildHubCreateOpts({
        providerName,
        projectRoot,
        ...(remoteHost ? { remoteHost } : {}),
        cfg,
        flags: {
          ...(typeof opts.image === 'string' ? { image: opts.image } : {}),
          ...(typeof opts.snapshot === 'string' ? { snapshot: opts.snapshot } : {}),
          ...(typeof opts.useBranch === 'string' ? { useBranch: opts.useBranch } : {}),
          ...(opts.dangerouslySkipPermissions !== undefined
            ? { dangerouslySkipPermissions: opts.dangerouslySkipPermissions }
            : {}),
          ...(explicitRemoteControl(opts) === true ? { remoteControl: true } : {}),
          ...(opts.withPlaywright !== undefined
            ? { withPlaywright: opts.withPlaywright === true }
            : {}),
          ...(opts.withEnv !== undefined ? { withEnv: opts.withEnv === true } : {}),
          ...(opts.vnc !== undefined ? { vnc: opts.vnc === true } : {}),
          ...(typeof opts.memory === 'string' ? { memory: opts.memory } : {}),
          ...(typeof opts.cpus === 'string' ? { cpus: opts.cpus } : {}),
          ...(typeof opts.pidsLimit === 'string' ? { pidsLimit: opts.pidsLimit } : {}),
          ...(typeof opts.disk === 'string' ? { disk: opts.disk } : {}),
          ...(opts.sharedDockerCache !== undefined
            ? { sharedDockerCache: opts.sharedDockerCache === true }
            : {}),
          ...(opts.hostSnapshot !== undefined ? { hostSnapshot: opts.hostSnapshot === true } : {}),
          ...(opts.portless !== undefined ? { portless: opts.portless === true } : {}),
          ...cloudSizingFlags(opts),
        },
        resolved: {
          ...(persistent !== undefined ? { persistent } : {}),
          ...(borrowCredentials.length > 0 ? { borrowCredentials } : {}),
          ...(skillSelection ? { skills: skillSelection } : {}),
          ...(mcpSelection ? { mcp: mcpSelection } : {}),
          ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
          ...(llmProxyMode ? { llmProxy: llmProxyMode } : {}),
        },
      });
      for (const w of hubOpts.warnings) log.warn(w);

      // Resolve + approve `carry:` BEFORE enqueuing: the hub worker builds the
      // box from a clone plus custody, so anything the user wants copied has to
      // ride the seed. Skipping this is how an approved file silently failed to
      // reach a hub-created box.
      const carryForHub = await runQueuedCarryGate({
        projectRoot,
        opts,
        onLog: (line) => cmdLog.write(line),
        onClose: () => cmdLog.close(),
      });
      const res = await withHubJobLine(
        (onStatus, ask) =>
          enqueueAgentJobViaHub({
            ...(taskWorkspaceId ? { tasks: { workspaceId: taskWorkspaceId, ids: taskIds } } : {}),
            ...(opts.owner?.trim() ? { owner: opts.owner.trim() } : {}),
            ...(opts.repo ? { repoFlags: opts.repo } : {}),
            ...(opts.carryYes ? { carryYes: true } : {}),
            ask,
            providerName,
            remoteHost,
            projectRoot,
            agent: a.id,
            carry: carryForHub,
            name: opts.name,
            fromBranch: opts.fromBranch,
            persistent,
            ...(borrowCredentials.length > 0 ? { borrowCredentials } : {}),
            ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
            // Resolved here, because the control box has no per-project config:
            // anything not sent is the provider's default, not the project's.
            opts: hubOpts.opts,
            urlFlag: opts.url,
            prompt: seedPrompt,
            agentArgs: applySkip(agentArgs),
            onStatus,
            onLog: (line) => cmdLog.write(line),
          }),
        (r) => (r ? 'run started on the remote hub' : 'remote hub unavailable'),
        { verbose: opts.verbose === true },
      );
      if (res) {
        if (res.error) {
          fail(
            `control plane run failed: ${res.error}` +
              (res.boxId
                ? ` (box ${res.boxId} was created — attach with \`agentbox ${a.id} attach ${res.boxId}\`)`
                : ''),
            1,
          );
        }
        if (res.boxId) await recordCreate({ boxId: res.boxId });
        printSkillsNotice(await skillsDrift);
        outro(`${a.id} is running on the control plane: box ${res.boxId ?? '(id pending)'}`);
        cmdLog.close();
        return;
      }
    }
    const iOwnerRefusal = ownerRouteRefusal(opts.owner, {
      where: 'local',
      fellBackReason: 'the control box is not set up for it',
    });
    if (iOwnerRefusal) fail(iOwnerRefusal, 1);
    if (iRouting.where === 'local' && iRouting.fellBackReason) {
      log.warn(
        `control box configured but ${iRouting.fellBackReason}; running this -i job locally.`,
      );
    }
    const iBuiltHere = await localBuildNotice(cfg, providerName);
    if (iBuiltHere) log.info(iBuiltHere);
    // Same selection as the foreground path; the worker only forwards it.
    let branches: { fromBranch?: string; useBranch?: string };
    try {
      branches = await resolveBranchSelection({
        useBranch: opts.useBranch,
        fromBranch: opts.fromBranch,
        repo: opts.workspace,
        providerName,
        cloudUseCurrentBranch: cfg.cloud.useCurrentBranch,
        log: (m) => cmdLog.write(m),
      });
    } catch (err) {
      if (err instanceof FromBranchError || err instanceof UseBranchError) fail(err.message);
      throw err;
    }
    try {
      // A named account carries its own credential; only the default login is
      // this PC's to check.
      if (!(await namesAccount())) {
        await assertAgentCredsAvailable({
          agent: a.spec.wireId ?? a.id,
          image: cfg.box.image,
          providerName,
          // The agent's own check, not a chain in the shared helper.
          hostCredStatus: (o) => a.runtime.hostCredStatus(o),
        });
      }
    } catch (err) {
      if (err instanceof MissingAgentCredsError) fail(err.message);
      throw err;
    }
    const accounts = await boxAccounts();
    const maxRunningOverride = parseMaxOption('--max-running', opts.maxRunning);
    const maxWorkingOverride = parseMaxOption('--max-working', opts.maxWorking);
    // Carry gate runs here on the host (same gate as the foreground path); the
    // approved entries ride the queue job and the worker applies them.
    // A missing llm.proxyUrl fails here, before the carry prompts.
    await localLlmProxy();
    const carryForQueue = await runQueuedCarryGate({
      projectRoot,
      opts,
      onLog: (line) => cmdLog.write(line),
      onClose: () => cmdLog.close(),
    });
    // The repo the job belongs to: the only workspace key that still joins when
    // the job's folder is not one the recording hub knows.
    // Expanded like the workspace scan, or an aliased origin would not match.
    const originForQueue = await readGitOriginUrl(projectRoot).catch(() => undefined);
    const queueRepoUrl = originForQueue ? await expandRemoteUrlAtEdge(originForQueue) : undefined;
    const result = await submitQueueJob({
      agent: a.spec.wireId ?? a.id,
      boxName: opts.name ?? '',
      providerName,
      prompt: opts.initialPrompt,
      // The agent's setting-driven flags (`--remote-control`): the worker
      // rebuilds config from the job, where they are not.
      agentArgs: withSettingLaunchArgs(a, agentArgs, cfg),
      // `persistent` rides RESOLVED, not raw: the worker replays flags, and the
      // agent-surface default is not one of them.
      createOpts: {
        ...pickQueueCreateOpts(a, opts),
        ...branches,
        // `providerName` is the bare name (`remote-docker`), so the engine host
        // from `docker:<host>` has to ride alongside it or the worker has none.
        ...(remoteHost ? { remoteHost } : {}),
        persistent,
        ...(borrowCredentials.length > 0 ? { borrowCredentials } : {}),
        ...(skillSelection ? { skills: skillSelection } : {}),
        ...(mcpSelection ? { mcp: mcpSelection } : {}),
        ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
        ...(await localLlmProxy()),
        ...(await localLlmProxy()),
        carry: carryForQueue,
        ...(queueRepoUrl ? { repoUrl: queueRepoUrl } : {}),
        // Same rule as the foreground path and the worker: a docker checkpoint
        // restore brings its own repos (the image's worktrees).
        ...(!isCloud && checkpointRef
          ? {}
          : await boxRepos().then((r) => (r ? { localRepos: r } : {}))),
      },
      maxRunningOverride,
      maxWorkingOverride,
      openTerminal: captureOpenTerminalContext(cfg.queue.openIn),
    });
    await recordCreate({ boxJobId: result.job.id });
    printSkillsNotice(await skillsDrift);
    outro(
      `job ${result.job.id} queued (${String(result.runningCount)}/${String(result.maxConcurrent)} running); log: ${result.job.logPath}`,
    );
    cmdLog.close();
    return;
  }

  /**
   * The first-run sign-in offer and the Portless opt-in, which two agents place
   * differently and both for a reason.
   *
   * claude asks BEFORE the gates, so the user has signed in before its setup
   * wizard can spend minutes re-baking a stale base. codex and opencode ask just
   * before the box is built, which on the cloud path is AFTER the hub-routing
   * decision — so a box the control box is going to build never prompts for a
   * local login it will not use. Unifying either way would lose one of those.
   */
  let portlessEnabled: boolean | undefined;
  const offerSignIn = async (): Promise<void> => {
    // A box on a named account signs in nothing here: the offer is for the
    // default login, and accepting it would change that, not the account's.
    if (await namesAccount()) return;
    // The cloud login runs in a throwaway DOCKER container to capture the token
    // to ~/.agentbox, so it needs a docker image — `box.image` on the cloud path
    // can be a snapshot ref that `docker build` rejects.
    if (isCloud) {
      await a.runtime.offerCloudLogin({
        image: DEFAULT_BOX_IMAGE,
        yes: !!opts.yes,
        hostWorkspace: opts.workspace,
      });
    } else {
      await a.runtime.offerDockerLogin({
        image: cfg.box.image,
        yes: !!opts.yes,
        hostWorkspace: opts.workspace,
      });
    }
    // Host config this box will NOT receive (Pi's MCP definitions outside
    // ~/.pi/agent). Here because it runs once per create on both paths, right
    // before the box is built — and best-effort: a scan must never cost a box.
    const notices = await a.runtime.hostConfigNotices?.().catch(() => []);
    for (const n of notices ?? []) log.info(n);
  };
  // Portless is Docker Desktop-only — skip on cloud.
  const offerPortless = async (): Promise<void> => {
    if (isCloud) return;
    portlessEnabled = await maybePromptPortless({
      engine: await detectEngine(),
      enabled: cfg.portless.enabled,
      yes: !!opts.yes,
      cwd: opts.workspace,
    });
  };

  // A create the control box builds runs on the hub's subscriptions (the
  // person's own, or `--account`), never this PC's login: no host check and no
  // sign-in offer for it. The hub fails the create itself when it has none.
  const builtOnHub = async (): Promise<boolean> =>
    isCloud && !preflight.hubIncompatible && (await routing()).where === 'hub';
  // Set when the offer was left to the hub: a hub route that falls back to a
  // build here makes it before building.
  const signInLeftToHub = a.signInOfferTiming === 'before-gates' && (await builtOnHub());
  // Non-interactive (orchestrator pipe, CI): no TTY to attach or complete an
  // in-box /login, so fail fast with the same actionable message the prompt
  // would give instead of booting a box whose agent then silently sits on its
  // login screen. `-y` in a real TTY is exempt — that's the documented "boot
  // and log in inside the box" escape hatch (the user is present).
  const assertHostLoginWhenNonTty = async (): Promise<void> => {
    if (process.stdin.isTTY || !(await a.runtime.requireCredsWhenNonTty?.())) return;
    // A named account (`--account`, `<agent>.account`) brings its own login or
    // token: this PC's default login is not what the box runs on.
    if (await namesAccount()) return;
    try {
      await assertAgentCredsAvailable({
        agent: a.spec.wireId ?? a.id,
        image: cfg.box.image,
        providerName,
        hostCredStatus: (o) => a.runtime.hostCredStatus(o),
      });
    } catch (err) {
      if (err instanceof MissingAgentCredsError) fail(err.message);
      throw err;
    }
  };
  if (a.signInOfferTiming === 'before-gates' && !signInLeftToHub) {
    await assertHostLoginWhenNonTty();
    await offerSignIn();
    await offerPortless();
  }

  // Carry gate (agentbox.yaml's `carry:` block): resolve + ask before any
  // box work. Cancel aborts; skip proceeds with no carry payload.
  let carryEntries: ResolvedCarryEntry[] = [];
  try {
    const gate = await runCarryGate({
      projectRoot,
      yes: !!opts.yes,
      carryYesFlag: opts.carryYes ? true : undefined,
      carryMode: opts.carry,
      onLog: (line) => cmdLog.write(line),
    });
    if (gate.decision === 'cancel') {
      log.warn('carry: cancelled — not creating the box');
      cmdLog.close();
      process.exit(0);
    }
    if (gate.decision === 'approve') carryEntries = gate.entries;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err), 1);
  }

  const modelAuthSources = await modelAuth();
  // Names only for now: a create the remote hub runs resolves them against the
  // hub's accounts; one built here checks this PC's store (`boxAccounts`).
  await hubAccountNames();

  // Host-tool gate (agentbox.yaml's `tools:` block): a committed yaml can
  // only REQUEST host CLIs; the grant is the host's decision. Never blocks.
  try {
    await runToolsGate({ projectRoot, yes: !!opts.yes, onLog: (line) => cmdLog.write(line) });
  } catch (err) {
    log.warn(`tools: ${err instanceof Error ? err.message : String(err)}`);
  }

  carryEntries = await resolveGitCredsCarry({
    pushMode: cfg.git.pushMode,
    projectRoot,
    existing: carryEntries,
    onLog: (line) => cmdLog.write(line),
    onClose: () => cmdLog.close(),
  });

  // Whatever the agent wants to do between "config resolved" and "box built" —
  // claude's setup wizard, which can re-bake a stale base, discard a dead
  // checkpoint, and seed the first turn.
  late.checkpointRef = checkpointRef;
  const adjust = (await a.hooks?.beforeCreate?.({ ...ctx, checkpointRef, preflight })) ?? {};
  if (adjust.done) {
    cmdLog.close();
    return;
  }
  const effectiveCheckpointRef = 'checkpointRef' in adjust ? adjust.checkpointRef : checkpointRef;

  let effectiveArgs = agentArgs;
  if (adjust.argsTransform) effectiveArgs = adjust.argsTransform(effectiveArgs);
  effectiveArgs = applySkip(effectiveArgs);

  let fromBranch: string | undefined;
  let useBranch: string | undefined;
  try {
    ({ fromBranch, useBranch } = await resolveBranchSelection({
      useBranch: opts.useBranch,
      fromBranch: opts.fromBranch,
      repo: opts.workspace,
      providerName,
      cloudUseCurrentBranch: cfg.cloud.useCurrentBranch,
      log: (m) => cmdLog.write(m),
    }));
  } catch (err) {
    if (err instanceof FromBranchError || err instanceof UseBranchError) fail(err.message);
    throw err;
  }

  const sessionName = a.runtime.sessionNameOf(cfg);
  const seeds = preflight.seeds;
  /** True when something already owns the agent's opening turn. */
  const seedOwnsFirstTurn =
    !a.acceptsSeedPrompt || seeds.some((s) => s.ownsFirstTurn) || Boolean(adjust.seedsFirstTurn);

  if (isCloud) {
    // Route the create to the control box when one is configured, then adopt +
    // attach here so the agent starts. Foreground only (we already returned for
    // -i above). Teleported host state is resolved at create time, which the
    // worker path can't reproduce, so those runs stay local.
    const route = await routing();
    if (route.where === 'hub' && preflight.hubIncompatible) {
      if (opts.viaHub) log.warn(a.text.hubIncompatibleReason);
    } else if (route.where === 'hub') {
      await refuseReposOnHub();
      const accounts = await hubAccountNames();
      const hubOpts = buildHubCreateOpts({
        providerName,
        projectRoot,
        ...(remoteHost ? { remoteHost } : {}),
        cfg,
        flags: {
          ...(typeof opts.image === 'string' ? { image: opts.image } : {}),
          ...(typeof opts.snapshot === 'string' ? { snapshot: opts.snapshot } : {}),
          ...(typeof opts.useBranch === 'string' ? { useBranch: opts.useBranch } : {}),
          ...(opts.dangerouslySkipPermissions !== undefined
            ? { dangerouslySkipPermissions: opts.dangerouslySkipPermissions }
            : {}),
          ...(explicitRemoteControl(opts) === true ? { remoteControl: true } : {}),
          ...(opts.withPlaywright !== undefined
            ? { withPlaywright: opts.withPlaywright === true }
            : {}),
          ...(opts.withEnv !== undefined ? { withEnv: opts.withEnv === true } : {}),
          ...(opts.vnc !== undefined ? { vnc: opts.vnc === true } : {}),
          ...(typeof opts.memory === 'string' ? { memory: opts.memory } : {}),
          ...(typeof opts.cpus === 'string' ? { cpus: opts.cpus } : {}),
          ...(typeof opts.pidsLimit === 'string' ? { pidsLimit: opts.pidsLimit } : {}),
          ...(typeof opts.disk === 'string' ? { disk: opts.disk } : {}),
          ...(opts.sharedDockerCache !== undefined
            ? { sharedDockerCache: opts.sharedDockerCache === true }
            : {}),
          ...(opts.hostSnapshot !== undefined ? { hostSnapshot: opts.hostSnapshot === true } : {}),
          ...(opts.portless !== undefined ? { portless: opts.portless === true } : {}),
          ...cloudSizingFlags(opts),
        },
        resolved: {
          ...(persistent !== undefined ? { persistent } : {}),
          ...(modelAuthSources.length > 0 ? { borrowCredentials: modelAuthSources } : {}),
          ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
          ...(llmProxyMode ? { llmProxy: llmProxyMode } : {}),
          ...(sessionName ? { sessionName } : {}),
          ...(skillSelection ? { skills: skillSelection } : {}),
          ...(mcpSelection ? { mcp: mcpSelection } : {}),
        },
      });
      for (const w of hubOpts.warnings) log.warn(w);
      const adopted = await withHubJobLine(
        (onStatus, ask) =>
          createCloudBoxViaHubAndAdopt({
            ...(taskWorkspaceId ? { tasks: { workspaceId: taskWorkspaceId, ids: taskIds } } : {}),
            ...(opts.owner?.trim() ? { owner: opts.owner.trim() } : {}),
            ...(opts.repo ? { repoFlags: opts.repo } : {}),
            ...(opts.carryYes ? { carryYes: true } : {}),
            ask,
            providerName,
            remoteHost,
            projectRoot,
            agent: a.id,
            // The gate above already resolved + approved these; the hub path
            // used to discard them, so a hub-built box came up without files
            // the user had explicitly said yes to.
            carry: carryEntries,
            name: opts.name,
            fromBranch,
            persistent,
            ...(modelAuthSources.length > 0 ? { borrowCredentials: modelAuthSources } : {}),
            ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
            opts: hubOpts.opts,
            urlFlag: opts.url,
            onStatus,
            onLog: (line) => cmdLog.write(line),
          }),
        (r) => (r ? 'box ready on the remote hub' : 'remote hub unavailable — building locally'),
        { verbose: opts.verbose === true },
      );
      // Same as the create path: a providerWarning from the control box's worker
      // reached the log and was never shown.
      for (const w of cmdLog.warnings()) log.warn(w);
      if (adopted && 'forOther' in adopted) {
        // Theirs to attach: a box runs in its owner's context.
        await recordCreate({ boxId: adopted.id });
        outro(
          `box ${adopted.name} is ready for ${adopted.owner}; they start ${a.shortName} with \`agentbox ${a.id} attach ${adopted.name}\``,
        );
        cmdLog.close();
        return;
      }
      if (adopted) {
        await recordCreate({ boxId: adopted.id });
        // Asked for the LLM proxy but the box came back without it (a control
        // box that predates it dropped the option): starting the agent now would
        // run it direct, the one outcome `forward` promises never happens.
        if (llmProxyMode === 'forward' && !adopted.llmProxy) {
          cmdLog.close();
          throw new Error(
            `box ${adopted.name} was created without the LLM proxy (the control box did not apply --llm-proxy forward; upgrade it), so the agent was not started. Destroy it with \`agentbox destroy ${adopted.name}\`, or attach anyway with \`agentbox ${a.id} attach ${adopted.name}\` to run it direct.`,
          );
        }
        if (opts.attach === false) {
          // `-d`: the session starts detached and the command ends, as on the
          // local cloud path. Never an attach: with no terminal it fails after
          // a box that was created fine.
          await cloudAgentStartDetached({
            box: adopted,
            binary: a.spec.id,
            sessionName,
            extraArgs: effectiveArgs,
          });
          outro(
            `box ${adopted.name} is ready; ${a.shortName} runs detached. Attach with \`agentbox ${a.id} attach ${adopted.name}\``,
          );
          cmdLog.close();
          return;
        }
        await cloudAgentAttach({
          box: adopted,
          binary: a.spec.id,
          sessionName,
          mode: a.id,
          extraArgs: effectiveArgs,
          openIn: hostAwareOpenIn(cfgLoaded),
        });
        cmdLog.close();
        return;
      }
      // adopted === null → control box not fully configured for it; fall to local.
      const ownerRefusal = ownerRouteRefusal(opts.owner, {
        where: 'local',
        fellBackReason: 'the control box is not set up for it',
      });
      if (ownerRefusal) fail(ownerRefusal, 1);
    } else if (route.fellBackReason) {
      log.warn(
        `control box configured but ${route.fellBackReason}; building ${providerName} box locally.`,
      );
    }
    const builtHere = await localBuildNotice(cfg, providerName);
    if (builtHere) log.info(builtHere);

    // Resolved only for a build here: it runs the provider's credential setup,
    // which a create the control box builds does not need (a teammate's PC has
    // no cloud token at all).
    const provider = await providerForCreate({ flag: opts.provider, config: cfg });
    // Cloud sign-in offer: capture a host login to ~/.agentbox so the per-box
    // push seeds it (the docker offer only seeds via the shared volume). Placed
    // after the hub route on purpose — see `offerSignIn`.
    // Built here: the account must be one this PC holds.
    const accounts = await boxAccounts();
    // A missing llm.proxyUrl fails before the sign-in offer.
    await localLlmProxy();
    if (signInLeftToHub) await assertHostLoginWhenNonTty();
    if (a.signInOfferTiming === 'before-create' || signInLeftToHub) await offerSignIn();
    // The rest of the before-gates block the hub route skipped.
    if (signInLeftToHub) await offerPortless();
    // browser.default = 'playwright' | 'both' implies installing playwright even
    // if box.withPlaywright wasn't explicitly set.
    const withPlaywright = cfg.box.withPlaywright || cfg.browser.default !== 'agent-browser';
    const cloudRepos = await boxRepos();
    await cloudAgentCreate({
      provider,
      request: {
        workspacePath: opts.workspace,
        ...(cloudRepos ? { repos: cloudRepos } : {}),
        name: opts.name,
        checkpointRef: effectiveCheckpointRef,
        // `resolveBoxImage`, not the bare `box.image`: `agentbox prepare` pins
        // its baked base into the PER-PROVIDER key (`box.imageDaytona`, …), and
        // only this resolver reads it.
        image: resolveBoxImage(cfg, providerName),
        withPlaywright,
        withEnv: cfg.box.withEnv,
        ...(adjust.envFilesToImport ? { envFilesToImport: adjust.envFilesToImport } : {}),
        carry: carryEntries,
        ...(modelAuthSources.length > 0 ? { borrowCredentials: modelAuthSources } : {}),
        ...(skillSelection ? { skills: skillSelection } : {}),
        ...(mcpSelection ? { mcp: mcpSelection } : {}),
        ...(Object.keys(accounts).length > 0 ? { accounts } : {}),
        vnc: { enabled: cfg.box.vnc },
        ...(persistent !== undefined ? { persistent } : {}),
        limits: resolveLimits(cfg.box, opts),
        fromBranch,
        useBranch,
        resyncOnStart: opts.resync,
        projectRoot,
        // Control-plane topology + git push routing — mirror `agentbox create`
        // so cloud boxes from the agent commands honor the same config.
        controlPlaneUrl: cfg.relay.controlPlaneUrl,
        gitPushMode: cfg.git.pushMode,
        hubGitAuth: cfg.hub.gitAuth,
        // Per-provider session-lifetime (e2b/vercel timeout); mirrors create.
        providerOptions: cloudSizingProviderOptions(provider.name, cfg, {
          ...cloudSizingFlags(opts),
          remoteHost,
        }),
      },
      binary: a.spec.id,
      sessionName,
      mode: a.id,
      onCreated: (box) => recordCreate({ boxId: box.id }),
      hasSeedPrompt: seedOwnsFirstTurn,
      extraArgs: effectiveArgs,
      verbose: opts.verbose === true,
      openIn: hostAwareOpenIn(cfgLoaded),
      attach: opts.attach !== false,
      beforeStart:
        seeds.length > 0
          ? async (box) => {
              try {
                for (const seed of seeds) {
                  await uploadTeleport({
                    box,
                    provider,
                    resolved: seed.resolved,
                    log: (line) => cmdLog.write(line),
                  });
                }
                return { agentArgsPrefix: seeds.flatMap((s) => s.forwardArgs) };
              } catch (err) {
                if (err instanceof TeleportError) fail(err.message);
                throw err;
              }
            }
          : undefined,
    });
    return;
  }

  if (a.signInOfferTiming === 'before-create') {
    // First-run sign-in offer, then the Portless opt-in — both before any box
    // work, so the user answers everything up front.
    await offerSignIn();
    await offerPortless();
  }

  const dockerAccounts = await boxAccounts();
  // host-snapshot default off: explicit flag/config wins.
  const useSnapshot =
    opts.hostSnapshot === false
      ? false
      : opts.hostSnapshot === true
        ? true
        : (cfg.box.hostSnapshot ?? false);

  // A docker checkpoint restore brings its own repos (the image's worktrees).
  const dockerRepos = effectiveCheckpointRef ? undefined : await boxRepos();
  const s = makeProgressReporter(opts.verbose === true);
  s.start('creating box');
  let containerName = '';
  try {
    const withPlaywright = cfg.box.withPlaywright || cfg.browser.default !== 'agent-browser';
    const result = await createBox({
      workspacePath: opts.workspace,
      ...(dockerRepos ? { repos: dockerRepos } : {}),
      name: opts.name,
      useSnapshot,
      checkpointRef: effectiveCheckpointRef,
      fromBranch,
      useBranch,
      resyncOnStart: opts.resync,
      image: resolveBoxImage(cfg, providerName),
      // This box is FOR one agent: only its config volume, credentials and home
      // dir are wired in. Another agent can still be added on demand.
      agents: [a.id],
      ...a.runtime.createBoxConfig(a.runtime.isolateOf(cfg)),
      withPlaywright,
      withEnv: cfg.box.withEnv,
      ...(adjust.envFilesToImport ? { envFilesToImport: adjust.envFilesToImport } : {}),
      carry: carryEntries,
      ...(modelAuthSources.length > 0 ? { borrowCredentials: modelAuthSources } : {}),
      ...(skillSelection ? { skills: skillSelection } : {}),
      ...(mcpSelection ? { mcp: mcpSelection } : {}),
      ...(Object.keys(dockerAccounts).length > 0 ? { accounts: dockerAccounts } : {}),
      ...(await localLlmProxy()),
      vnc: { enabled: cfg.box.vnc },
      ...(persistent !== undefined ? { persistent } : {}),
      docker: { sharedCache: cfg.box.dockerCacheShared },
      portless: portlessEnabled,
      portlessStateDir: cfg.portless.stateDir || undefined,
      limits: resolveLimits(cfg.box, opts),
      projectRoot,
      onLog: (line) => {
        s.message(line);
        cmdLog.write(line);
      },
    });
    containerName = result.record.container;
    await recordCreate({ boxId: result.record.id });

    // The agent is baked into the current base image, but a box built from a
    // checkpoint captured before that agent's support won't have it — install it
    // into the box's writable layer in that case (fast no-op otherwise). Claude
    // has never done this on create; see `ensureInstalledOnCreate`.
    if (a.runtime.ensureInstalledOnCreate) {
      s.message(`checking ${a.id}`);
      cmdLog.write(`checking ${a.id}`);
      await a.runtime.ensureInstalled(result.record.container, {
        onProgress: (line) => {
          s.message(line);
          cmdLog.write(line);
        },
      });
    }

    // Turn a seeded login into this agent's own auth store. HERE, not in the
    // provider's create: the binary has to exist first (ensureInstalled above),
    // and the session must not start before its auth is in place. A service
    // agent's ingest is a ctl task in its own DAG instead, so this is a no-op
    // for it.
    if (modelAuthSources.length > 0) {
      await runModelAuthIngest(
        a.spec,
        async (argv) => {
          const r = await execInBox(result.record.container, argv);
          return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
        },
        {
          onLog: (line) => {
            s.message(line);
            cmdLog.write(line);
          },
        },
      );
    }

    const afterCreate = await a.hooks?.afterCreate?.(result.record, {
      ...ctx,
      message: (line) => {
        s.message(line);
        cmdLog.write(line);
      },
    });

    for (const seed of seeds) {
      s.message(seed.label);
      cmdLog.write(seed.label);
      try {
        const provider = await providerForBox(result.record);
        await uploadTeleport({
          box: result.record,
          provider,
          resolved: seed.resolved,
          log: (line) => {
            s.message(clampSpinnerLine(line));
            cmdLog.write(line);
          },
        });
        effectiveArgs = [...seed.forwardArgs, ...effectiveArgs];
      } catch (err) {
        if (err instanceof TeleportError) {
          s.stop('teleport failed');
          log.error(err.message);
          log.info(
            `The box ${result.record.container} is up but unused. Destroy it with: agentbox destroy ${result.record.container} -y`,
          );
          cmdLog.close();
          process.exit(2);
        }
        throw err;
      }
    }

    // On-create resync conflicts (checkpoint-restore path): inject as the
    // agent's opening turn, unless something already owns the first turn — then
    // it goes to stderr after the spinner stops, so it can't collide.
    const createResyncWarning = result.resync ? buildResyncWarning(result.resync) : null;
    if (createResyncWarning && !seedOwnsFirstTurn) {
      effectiveArgs = buildPromptArgs(a.spec.wireId ?? a.id, createResyncWarning, effectiveArgs);
    }

    if (opts.attach === false) {
      await assertDockerUnattendedStartReady(a.id, result.record.container, result.record.name);
    }
    s.message(`starting ${a.id} session`);
    await a.runtime.startSession({
      container: result.record.container,
      args: effectiveArgs,
      sessionName,
      boxName: result.record.name,
      workspacePath: result.record.workspacePath,
    });
    // Remember which agent this box was launched as, for `agentbox recover`.
    await recordLastAgent(result.record.id, a.id).catch(() => {});

    const nSuffix =
      typeof result.record.projectIndex === 'number'
        ? `  ·  n ${String(result.record.projectIndex)}`
        : '';
    s.stop(`box ready${nSuffix}`);
    // Same as the hub path above: a providerWarning (e.g. a host-loopback model
    // endpoint the volume sync rewrote) only flashed past inside the spinner.
    for (const w of cmdLog.warnings()) log.warn(w);
    if (createResyncWarning && seedOwnsFirstTurn) log.warn(createResyncWarning);
    // Anything a hook wanted to print: deferred until now, because a `log.*`
    // while the spinner is live fights it for the same line.
    for (const emit of afterCreate?.deferred ?? []) emit();

    await printLaunchRecap({
      record: result.record,
      mode: a.id,
      reattach: reattachRef(result.record),
      workspacePath: opts.workspace,
      fromBranch,
      useBranch,
      checkpointRef: effectiveCheckpointRef,
      attaching: opts.attach !== false,
    });
    if (opts.attach === false) {
      const lines = await a.hooks
        ?.afterDetachedStart?.(result.record, {
          sessionName,
          args: effectiveArgs,
          progress: (line) => log.info(line),
        })
        .catch(() => undefined);
      for (const line of lines ?? []) log.info(line);
      return;
    }
    await a.attachWrapped(
      result.record,
      sessionName,
      reattachRef(result.record),
      (m) => cmdLog.write(m),
      hostAwareOpenIn(cfgLoaded),
    );
  } catch (err) {
    s.stop('failed');
    cmdLog.write(`FAIL: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    if (err instanceof a.runtime.SessionError) {
      log.error((err as Error).message);
      if (containerName) {
        log.info(`The box ${containerName} is still running. Destroy it with:`);
        log.info(`  agentbox destroy ${containerName} -y`);
      }
      cmdLog.close();
      process.exit(1);
    }
    handleLifecycleError(err);
  } finally {
    cmdLog.close();
  }
}
