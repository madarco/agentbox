/**
 * Internal worker the relay's queue loop spawns as a detached child to run a
 * queued `-i` job. Hidden from `--help`. Reads a queue manifest by id, then
 * runs the same create + session-start codepath the foreground claude / codex
 * / opencode commands run in non-`-i` mode, then exits when tmux is up.
 * **Never** attaches — the in-box session keeps running for the user to
 * re-attach later.
 *
 * Docker bakes the seeded prompt straight into `tmux new-session` at create
 * time (`runDockerJob`). Cloud providers (daytona/hetzner/vercel) create the
 * box, then pre-start a detached tmux session seeded with the same prompt via
 * `cloudAgentStartDetached` → `buildAttach({ detached: true })` (`runCloudJob`).
 */

import { recordQueuedSkipPermissions } from '../lib/box-skip-permissions.js';
import { assertDockerUnattendedStartReady } from '../lib/unattended-start.js';
import { Command } from 'commander';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  findProjectRoot,
  loadEffectiveConfig,
  resolveDefaultCheckpoint,
  type UserConfig,
  resolveBoxImage,
  agentSettings,
} from '@agentbox/config';
import {
  createBox,
  DEFAULT_BOX_IMAGE,
  detectEngine,
  ensureImage,
  execInBox,
  hostBackupHasCredentials,
  recordLastAgent,
  volumeClaudeCredentials,
} from '@agentbox/sandbox-docker';
import {
  rebuildPluginNativeDeps,
  SHARED_CLAUDE_VOLUME,
  startClaudeSession,
} from '@agentbox/agent-claude';
import { startOpencodeSession, ensureOpencodeInstalled } from '@agentbox/agent-opencode';
import { startPiSession, ensurePiInstalled } from '@agentbox/agent-pi';
import { startAntigravitySession, ensureAntigravityInstalled } from '@agentbox/agent-antigravity';
import { antigravityRuntime } from '@agentbox/agent-antigravity/cli';
import { startCodexSession, ensureCodexInstalled } from '@agentbox/agent-codex';
import {
  configureTimelineSinkFromConfig,
  openActivityLedger,
  readJob,
  takeQueueLoginCode,
  recordCreateJobTimeline,
  writeJob,
  type QueueAgentKind,
  type QueueJob,
  type QueueJobLogin,
} from '@agentbox/relay';
import { resolveClaudeAuth } from '@agentbox/agent-claude/cli';
import { claudeCredStatus } from '@agentbox/agent-claude/cli';
import { runClaudeLogin } from '@agentbox/agent-claude/cli';
import { cloudSizingProviderOptions } from '../lib/cloud-sizing.js';
import { resolveLimits } from '../limits.js';
import { openCommandLog } from '@agentbox/cli-kit';
import { buildPromptArgs } from '../lib/queue/build-prompt-args.js';
import { verifyDockerAgentSession } from '../lib/queue/verify-docker-session.js';
import { planJobAgent } from '../lib/queue/job-agent.js';
import { applyQueuedRestore, requireRestoreSpec } from '../lib/queue/apply-restore.js';
import { loadAgentModuleOrNull } from '../agents/index.js';
import { buildResyncWarning, prependResyncWarning } from '../lib/resync-warning.js';
import { claudeRuntime } from '@agentbox/agent-claude/cli';
import { codexRuntime } from '@agentbox/agent-codex/cli';
import { providerForCreate } from '../provider/registry.js';
import { parseProviderSpec, providerNameOf, resolveCreateProviderSpec } from '../provider/spec.js';
import { autoWriteSshConfig, recordBoxReady, runModelAuthIngest } from '@agentbox/sandbox-core';
import {
  classifyLifecycleError,
  createStepClock,
  ownerStampOf,
  UserFacingError,
  type LifecycleStep,
  type StepClock,
} from '@agentbox/core';
import { cloudAgentStartDetached } from './_cloud-attach.js';
import { spawnQueuedOpenTerminal } from '../terminal/queue-open.js';
import { resolvePortlessNonInteractive } from '../portless-prompt.js';
import { buildSetupInitialPrompt } from '../wizard.js';
import { failText } from './_fail-text.js';
import type { BoxRepoSource } from '@agentbox/core';
import { checkJobRepos, describeBoxRepos, resolveCreateRepos } from '../lib/box-repos.js';

/**
 * Seed the setup-wizard prompt when the hub requested it (`job.setupWizard`):
 * the box's first agent turn asks the agent to explore the workspace and
 * generate `agentbox.yaml`. Mirrors what the CLI wizard does for a fresh,
 * unconfigured project — but here it's decided on the host (the hub knew the
 * project had no `agentbox.yaml` + no default snapshot) and carried on the job.
 * A user-typed prompt still runs, after the setup guidance.
 */
async function applySetupWizardPrompt(
  job: QueueJob,
  workspace: string,
  basePrompt: string,
): Promise<string> {
  if (!job.setupWizard) return basePrompt;
  const hasYaml = await stat(join(workspace, 'agentbox.yaml'))
    .then(() => true)
    .catch(() => false);
  const setup = buildSetupInitialPrompt(workspace, hasYaml);
  const rest = basePrompt.trim();
  return rest ? `${setup}\n\nThen, once the setup is done: ${rest}` : setup;
}

/** Merge a login sub-state patch onto the on-disk manifest, preserving the rest. */
async function patchJobLogin(id: string, patch: Partial<QueueJobLogin>): Promise<void> {
  const j = await readJob(id);
  if (!j) return;
  const cur: QueueJobLogin = j.login ?? { required: true, phase: 'starting' };
  await writeJob({ ...j, login: { ...cur, ...patch } });
}

/**
 * True when the box needs a fresh Claude browser login before it can be created.
 * A forwarded host-env token short-circuits (it's mounted straight in). Cloud
 * rides the host backup (login when missing or the cloud-only expiry fires);
 * docker boots from the shared volume and self-refreshes a present token in-box,
 * so it only needs login when neither the volume nor the host backup holds a
 * usable refresh token.
 */
async function needsClaudeLogin(image: string, isCloud: boolean): Promise<boolean> {
  const resolved = await resolveClaudeAuth(process.env);
  if (resolved.source !== 'none') return false;
  if (isCloud) return (await claudeCredStatus(process.env, true)) !== 'ok';
  const vol = await volumeClaudeCredentials(SHARED_CLAUDE_VOLUME, image);
  if (vol.hasRefreshToken) return false;
  return !(await hostBackupHasCredentials());
}

/**
 * Before creating a claude box, detect an expired/dead Claude login and, if so,
 * drive a browser re-login in a throwaway docker container. Surfaces the state
 * (phase/url/error) + verbatim transcript on the job manifest / create log so the
 * hub UI can show the flow and POST back the pasted code. Blocks (the job stays
 * `running`) until login completes; throws on failure so the job fails with the
 * reason. The login always writes the shared volume + host backup, which then
 * seeds/refreshes both docker (volume) and cloud (backup push) creates.
 */
async function ensureClaudeLoginFresh(args: {
  id: string;
  log: ReturnType<typeof openCommandLog>;
  image: string;
  isCloud: boolean;
  /** A browser re-login is starting (the step clock times it apart). */
  onRelogin?: () => void;
}): Promise<void> {
  const { id, log, image, isCloud } = args;
  if (!(await needsClaudeLogin(image, isCloud))) return;
  args.onRelogin?.();

  log.write('claude login is expired or missing — starting browser re-login');
  await patchJobLogin(id, { required: true, phase: 'starting' });
  // `runClaudeLogin` RUNS claude in a throwaway container, so it needs the
  // claude layer — the base image is agentless.
  const { ref: loginImage } = await ensureImage(image, {
    agents: ['claude'],
    onProgress: (line) => log.write(line),
  });

  // Serialize ALL of our manifest writes through one chain so read-modify-write
  // patches (phase/url/error AND the code-clear below) can't interleave and lose
  // each other's updates. Log failures rather than swallow them.
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (patch: Partial<QueueJobLogin>): void => {
    chain = chain
      .then(() => patchJobLogin(id, patch))
      .catch((err) =>
        log.write(
          `login manifest write failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  };

  // Bridge the hub's login-code file (UI → worker) to the synchronous getCode the
  // login core polls: read+consume it off disk and hand it over once. This is a
  // separate channel from the manifest `login` (worker → UI), so the hub and the
  // worker never write the same object.
  // Poll the hub's code file; the newest paste always wins. We don't gate on a
  // buffered `pendingCode`, so a corrected paste supersedes an earlier one instead
  // of queueing behind it (takeQueueLoginCode deletes the file, so an empty read is
  // a cheap no-op).
  let pendingCode: string | null = null;
  const codeWatcher = setInterval(() => {
    void (async () => {
      const c = await takeQueueLoginCode(id);
      if (c) pendingCode = c;
    })();
  }, 500);

  // Abort the in-flight login promptly if the queue worker is stopped, instead of
  // leaving the login container running until the URL/code timeout.
  const abort = new AbortController();
  const onSignal = (): void => abort.abort();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, onSignal);

  try {
    const result = await runClaudeLogin({
      image: loginImage,
      signal: abort.signal,
      writeRaw: (chunk) => log.raw(chunk),
      writeLog: (line) => log.write(line),
      onPhase: (phase, u) => {
        const patch: Partial<QueueJobLogin> = { phase };
        if (u?.url) patch.url = u.url;
        if (u?.error !== undefined) patch.error = u.error;
        if (u?.lastError !== undefined) patch.lastError = u.lastError;
        enqueue(patch);
      },
      getCode: () => {
        const c = pendingCode;
        pendingCode = null;
        return c;
      },
    });
    await chain;
    if (!result.ok) throw new Error(result.error ?? 'claude login failed');
    log.write('claude login refreshed');
  } finally {
    clearInterval(codeWatcher);
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.removeListener(sig, onSignal);
  }
}

/** End a cancelled worker that has nothing to tear down (a local docker create). */
async function exitCancelled(id: string, log: ReturnType<typeof openCommandLog>): Promise<void> {
  log.write('cancel requested: stopping the create');
  const cur = await readJob(id).catch(() => null);
  if (cur) {
    await writeJob({
      ...cur,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      reason: 'cancelled by user',
    }).catch(() => {});
  }
  log.close();
  process.exit(130);
}

export const runQueuedJobCommand = new Command('_run-queued-job')
  .description('internal: run a queued background agent job (do not invoke directly)')
  .argument('<id>', 'queue job id (from ~/.agentbox/queue/<id>.json)')
  .action(async (id: string) => {
    const log = openCommandLog(`queue-${id}`);
    log.write(`worker pid=${String(process.pid)} starting for job ${id}`);
    // This process writes its own timeline rows (`box.ready` / `box.failed`), so
    // it must pick the same sink the hub does: with a control box configured the
    // store is there, and a row written to this disk has no workspace to land in.
    const sink = await configureTimelineSinkFromConfig({ warn: (line) => log.write(line) });
    if (sink.kind === 'remote') log.write('timeline events forward to the control box');
    // The hub's activity ledger takes the same rows for every box, workspace or not.
    // The same env as the hub, so the same store; a ledger that will not open costs
    // only those rows.
    await openActivityLedger().catch((e: unknown) =>
      log.write(`activity ledger unavailable: ${e instanceof Error ? e.message : String(e)}`),
    );
    let job: QueueJob | null = null;
    // `POST /jobs/{id}/cancel` sends SIGTERM (relay `cancelQueueJob`).
    const cancel = new AbortController();
    // Step timing for the job (docs/sandbox-benchmark-plan.md, Phase 1): the
    // provider marks its phases through `onStep`, this worker its own.
    const clock = createStepClock({ onLog: (line) => log.write(line) });
    try {
      job = await readJob(id);
      if (!job) {
        log.write(`FATAL: no manifest at id=${id}`);
        log.close();
        process.exit(64);
      }
      // The relay loop already flipped status to `running` and stamped its
      // pid; we don't double-stamp. If a future caller invokes this command
      // manually we still run, but the relay's accounting will be off — that
      // is the user's problem (and exactly why this command is hidden).

      // Run the create + session path, routed by provider. The worker records
      // boxId on the outer `job` the instant the box is created (via
      // onBoxCreated), so the catch block below preserves the box attribution
      // even if the session start throws afterwards.
      const onBoxCreated = (boxId: string): void => {
        if (job) job = { ...job, boxId };
      };
      // Route by the EFFECTIVE provider spec, which folds in `createOpts.remoteHost`
      // (`--remote-host`): a bare `docker` job with a remote host is a remote-docker
      // box and must take the provider path (runCloudJob → the remote engine), not
      // the local `createBox` in runDockerJob.
      const providerSpec = resolveCreateProviderSpec(job.providerName, job.createOpts.remoteHost);
      // `on`, not `once`: execa's signal-exit hook re-raises SIGTERM when it
      // finds no other listener, and a spent `once` listener counts as none,
      // so the worker died mid-teardown and leaked the sandbox.
      if (providerNameOf(providerSpec) === 'docker') {
        // A local docker create has no teardown path of its own: a cancel ends
        // the worker, and `destroy` reaps the container it may have left.
        process.on('SIGTERM', () => {
          if (cancel.signal.aborted) return;
          cancel.abort();
          void exitCancelled(id, log);
        });
        await runDockerJob(job, log, onBoxCreated, clock);
      } else {
        process.on('SIGTERM', () => {
          if (cancel.signal.aborted) return;
          log.write('cancel requested: tearing down what the create provisioned');
          cancel.abort();
        });
        await runCloudJob(job, log, onBoxCreated, clock, cancel.signal);
      }
      if (cancel.signal.aborted) throw new UserFacingError('create cancelled');
      clock.end(true);
      const readyAt = new Date().toISOString();
      if (job.boxId) await recordBoxReady(job.boxId, readyAt).catch(() => {});

      // Re-read to preserve any `login` sub-state a re-login wrote (the in-memory
      // `job` predates it); a bare replace would drop the terminal login phase.
      const persisted = await readJob(id);
      const done: QueueJob = {
        ...job,
        status: 'done',
        finishedAt: readyAt,
        exitCode: 0,
        login: persisted?.login,
        steps: clock.steps(),
      };
      await writeJob(done);
      await recordCreateJobTimeline(done);
      log.write(`done`);
      log.close();
      process.exit(0);
    } catch (err) {
      // A throw with no step open (bookkeeping after the last one, or before the
      // first) still ends the job's steps on a failure.
      if (!clock.current()) clock.begin(clock.steps().length > 0 ? 'finalize' : 'preflight');
      const failedStep = clock.current();
      clock.end(false);
      const errorCategory = classifyLifecycleError(err, failedStep ? { step: failedStep } : {});
      log.write(`FAIL: ${failText(err)}`);
      log.write(`error category: ${errorCategory}${failedStep ? ` (step ${failedStep})` : ''}`);
      if (job) {
        try {
          const persisted = await readJob(id);
          const failed: QueueJob = {
            ...job,
            status: cancel.signal.aborted ? 'cancelled' : 'failed',
            finishedAt: new Date().toISOString(),
            reason: cancel.signal.aborted
              ? 'cancelled by user'
              : err instanceof Error
                ? err.message
                : String(err),
            errorCategory,
            exitCode: 1,
            login: persisted?.login,
            steps: clock.steps(),
          };
          await writeJob(failed);
          await recordCreateJobTimeline(failed);
        } catch {
          /* best-effort */
        }
      }
      log.close();
      process.exit(1);
    }
  });

async function runDockerJob(
  job: QueueJob,
  log: ReturnType<typeof openCommandLog>,
  onBoxCreated: (boxId: string) => void,
  clock: StepClock,
): Promise<void> {
  const step = (s: LifecycleStep): void => clock.begin(s);
  const opts = job.createOpts;
  // Resolved ONCE, off the registry (see `planJobAgent`): what the box is built
  // for, and whether there is a session to start afterwards.
  const plan = planJobAgent(job);
  const cfg = await loadEffectiveConfig(opts.workspace, {
    cliOverrides: buildOverridesFromJob(job),
  });
  const projectRoot = (await findProjectRoot(opts.workspace)).root;
  const { name: providerName } = parseProviderSpec(
    job.providerName || cfg.effective.box.provider || 'docker',
  );
  const providerDefault = resolveDefaultCheckpoint(cfg.effective, providerName);
  const checkpointRef =
    opts.snapshot && opts.snapshot.length > 0
      ? opts.snapshot
      : providerDefault.length > 0
        ? providerDefault
        : undefined;

  const useSnapshot =
    opts.hostSnapshot === false
      ? false
      : opts.hostSnapshot === true
        ? true
        : (cfg.effective.box.hostSnapshot ?? false);

  // Auth resolution mirrors the foreground claude path; codex/opencode don't
  // need a host-env probe (they ride the in-box volume that login seeded). A
  // no-agent box ("just create") needs no agent auth or config at all.
  const resolved =
    !job.noAgent && job.agent === 'claude-code' ? await resolveClaudeAuth(process.env) : null;

  // browser.default = 'playwright' | 'both' implies installing playwright
  // even if box.withPlaywright wasn't explicitly set.
  const withPlaywright =
    cfg.effective.box.withPlaywright || cfg.effective.browser.default !== 'agent-browser';

  // Re-login in a browser if the box's Claude credentials are dead (surfaced on
  // the job so the hub UI can drive it), before we create the box on them.
  if (!job.noAgent && job.agent === 'claude-code') {
    step('agent-login');
    await ensureClaudeLoginFresh({
      id: job.id,
      log,
      image: cfg.effective.box.image,
      isCloud: false,
      onRelogin: () => step('agent-relogin'),
    });
    // What runs before the provider's first step is not the login: it is the
    // create's preflight, which the provider's own `preflight` continues.
    step('preflight');
  }

  // Background jobs (incl. hub / tray-app created boxes) can't negotiate
  // Portless interactively. An explicit --portless/--no-portless on the job
  // wins; otherwise resolve non-interactively — honoring a persisted config
  // opt-in, and, on Docker Desktop, adopting an already-running proxy so the
  // very first box started from the tray app gets its <name>.localhost alias
  // (previously it only worked after opting in once from a real terminal).
  const portlessEnabled =
    opts.portless ??
    (await resolvePortlessNonInteractive({
      engine: await detectEngine(),
      enabled: cfg.effective.portless.enabled,
      cwd: opts.workspace,
    }));

  const agentModule = plan.spec ? await loadAgentModuleOrNull(plan.spec.id) : null;

  // A docker checkpoint restore brings its own repos (the image's worktrees).
  const repos = checkpointRef ? undefined : await jobRepos(opts, true, log);
  log.write(`creating box for agent=${plan.spec?.id ?? 'none'}`);
  const result = await createBox({
    workspacePath: opts.workspace,
    ...(repos ? { repos } : {}),
    name: opts.name && opts.name.length > 0 ? opts.name : undefined,
    // Base ref the box's per-box branch forks from (hub `--from-branch`); absent → HEAD.
    fromBranch: opts.fromBranch,
    // `-b`/`--use-branch`: reuse an existing branch instead of forking agentbox/<name>.
    useBranch: opts.useBranch,
    useSnapshot,
    checkpointRef,
    image: resolveBoxImage(cfg.effective, providerName),
    // `--build` forces a local base build (allowPull:false); `imageRegistry` is
    // the GHCR ref the base is pulled from. The foreground `create` conversion
    // routes through this worker, so both must ride the job or a `create --build`
    // would silently pull instead.
    allowPull: opts.build ? false : undefined,
    imageRegistry: opts.imageRegistry ?? cfg.effective.box.imageRegistry,
    credentialSync: opts.credentialSync ?? cfg.effective.box.credentialSync,
    // The job names exactly one agent, so the box is built for that one only —
    // no other agent's volume, credentials or home dir. `noAgent` (a plain
    // `create`) selects none; an agent can still be added on demand later.
    agents: plan.agents,
    ...(opts.borrowCredentials?.length ? { borrowCredentials: [...opts.borrowCredentials] } : {}),
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    ...ownerStampOf(opts),
    ...(opts.accounts && Object.keys(opts.accounts).length > 0
      ? { accounts: { ...opts.accounts } }
      : {}),
    // The hub egress proxy, resolved at enqueue (llm-accounts Phase 7).
    ...(opts.llmProxy ? { llmProxy: opts.llmProxy } : {}),
    // Committer identity resolved at enqueue (the requester's, else the hub default).
    ...(opts.gitIdentity ? { gitIdentity: opts.gitIdentity } : {}),
    // The agent's own `box.isolate<Agent>Config` accessor, through its CLI
    // module — the same one `create-action` uses — instead of a switch over
    // three named options. An agent this build has no module for (a service
    // agent, a plugin agent) passes nothing, and `createBox` derives the
    // default from its registry row.
    ...(agentModule?.runtime.createBoxConfig(agentModule.runtime.isolateOf(cfg.effective)) ?? {}),
    claudeEnv: resolved?.env,
    withPlaywright,
    withEnv: cfg.effective.box.withEnv,
    // `--with-env` / wizard env picks (gitignore-bypassing). The `-i` worker used
    // to omit these; a foreground `create --with-env` routes through here, so the
    // picked files must travel or a gitignored .env would silently not arrive.
    envFilesToImport: opts.envFiles,
    vnc: { enabled: cfg.effective.box.vnc },
    persistent: cfg.effective.box.persistent,
    docker: { sharedCache: cfg.effective.box.dockerCacheShared },
    portless: portlessEnabled,
    portlessStateDir: cfg.effective.portless.stateDir || undefined,
    resyncOnStart: opts.resync,
    limits: resolveLimits(cfg.effective.box, opts),
    // carry: entries the submitter resolved + approved on the host; applied here
    // at box-create time (the worker runs on the host, so it can read the files).
    carry: opts.carry,
    projectRoot,
    onLog: (line) => log.write(line),
    onStep: step,
  });
  log.write(`box created: ${result.record.container}`);

  // Record the box id on the manifest (and propagate it to the caller) so the
  // relay's working-agent counter can join this running job to its live box
  // status, and stop counting the in-flight startup slot once the box has
  // registered. Written before the session starts so a crash mid-launch is
  // still attributable to a box.
  onBoxCreated(result.record.id);
  if (plan.spec) {
    await recordLastAgent(result.record.id, plan.spec.id).catch(() => {});
    await recordQueuedSkipPermissions(
      result.record.id,
      plan.spec.id,
      job.agentArgs,
      cfg.effective,
      job.createOpts.remoteControl,
    );
  }
  // Preserve any `login` sub-state a re-login wrote to the manifest: the in-memory
  // `job` predates it, so a bare replace would wipe it mid-stream and the hub could
  // lose the OAuth phase/url or leave the create modal stuck on "Login required".
  const persisted = await readJob(job.id);
  await writeJob({ ...job, boxId: result.record.id, login: persisted?.login });

  // On-create resync conflicts (checkpoint-restore path). Logged FIRST — before
  // the no-agent early return — so a plain `agentbox create` (noAgent) still
  // surfaces the warning in its streamed create log, matching the old inline path.
  const resyncWarning = result.resync ? buildResyncWarning(result.resync) : null;
  if (resyncWarning) log.write(resyncWarning);

  // "Just create the box" (like `agentbox create`): the box is up with its ctl
  // supervisor running; skip the agent session entirely. The user attaches later
  // (agentbox shell / claude attach). No prompt, no terminal open.
  if (job.noAgent) {
    log.write('no-agent box created; skipping agent session');
    return;
  }

  // A SERVICE agent has no session to start: it is a daemon the box's ctl
  // supervisor runs, whose units ctl synthesizes in-box from the `agents.list`
  // payload. The box IS the deliverable, so the job is done here — unlike
  // `noAgent`, the box was still built FOR this agent and its record says so.
  if (!plan.spec || !plan.startsSession) {
    log.write(`${plan.spec?.id ?? 'agent'} runs as a box service; no session to start`);
    // ...unless the job is a restore, in which case the box is only half of the
    // deliverable: it is up with a FRESH identity, and the bot's own is still
    // sitting in the bundle.
    if (opts.restore) {
      step('restore');
      await applyQueuedRestore({
        box: result.record,
        spec: requireRestoreSpec(plan, opts.restore),
        restore: opts.restore,
        log: (line) => log.write(line),
      });
    }
    return;
  }

  step('agent-start');
  // Prepend the resync warning to the queued prompt so the background agent
  // opens on it.
  const seeded = await applySetupWizardPrompt(job, opts.workspace, job.prompt);
  const prompt = prependResyncWarning(resyncWarning, seeded);
  const promptedArgs = buildPromptArgs(job.agent, prompt, job.agentArgs);

  // Install, then ingest, then start — the same three-step sequence the
  // foreground path runs (`create-action.ts`). Split into two dispatches rather
  // than one so the ingest sits between them ONCE: it used to be missing here
  // entirely, because this block is a second hand-written copy of that sequence
  // and only the copy in `create-action.ts` was updated.
  if (job.agent === 'claude-code') {
    log.write(`checking plugin native deps`);
    await rebuildPluginNativeDeps(result.record.container, {
      volume: result.record.claudeConfigVolume ?? SHARED_CLAUDE_VOLUME,
      onProgress: (line) => log.write(line),
    });
  } else if (job.agent === 'codex') {
    log.write(`checking codex`);
    await ensureCodexInstalled(result.record.container, {
      onProgress: (line) => log.write(line),
    });
  } else if (job.agent === 'opencode') {
    log.write(`checking opencode`);
    await ensureOpencodeInstalled(result.record.container, {
      onProgress: (line) => log.write(line),
    });
  } else if (job.agent === 'pi') {
    log.write(`checking pi`);
    await ensurePiInstalled(result.record.container, {
      onProgress: (line) => log.write(line),
    });
  } else if (job.agent === 'antigravity') {
    log.write(`checking agy`);
    await ensureAntigravityInstalled(result.record.container, {
      onProgress: (line) => log.write(line),
    });
  } else {
    throw new Error(`unknown agent kind: ${String(job.agent satisfies QueueAgentKind)}`);
  }

  // Turn a seeded login into this agent's own auth store, after the binary
  // exists and before the session opens on it. No-op for an agent with no
  // grant, and for a service agent, whose ingest is a ctl task in its own DAG.
  if ((opts.borrowCredentials ?? []).length > 0) {
    await runModelAuthIngest(
      plan.spec,
      async (argv) => {
        const r = await execInBox(result.record.container, argv);
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
      { onLog: (line) => log.write(line) },
    );
  }

  // A queued run has nobody attached: fail on a screen only a person answers.
  await assertDockerUnattendedStartReady(plan.spec.id, result.record.container, result.record.name);

  let sessionName: string;
  if (job.agent === 'claude-code') {
    log.write(`starting claude session`);
    sessionName = cfg.effective.claude.sessionName;
    await startClaudeSession({
      container: result.record.container,
      claudeArgs: claudeRuntime.skipPermissions!.apply(promptedArgs, cfg.effective),
      sessionName,
      boxName: result.record.name,
      agentSettings: agentSettings(cfg.effective, 'claude'),
    });
  } else if (job.agent === 'codex') {
    log.write(`starting codex session`);
    sessionName = cfg.effective.codex.sessionName;
    await startCodexSession({
      container: result.record.container,
      codexArgs: codexRuntime.skipPermissions!.apply(promptedArgs, cfg.effective),
      sessionName,
    });
  } else if (job.agent === 'opencode') {
    log.write(`starting opencode session`);
    sessionName = cfg.effective.opencode.sessionName;
    await startOpencodeSession({
      container: result.record.container,
      opencodeArgs: promptedArgs,
      sessionName,
    });
  } else if (job.agent === 'antigravity') {
    log.write(`starting antigravity session`);
    sessionName = cfg.effective.antigravity.sessionName;
    await startAntigravitySession({
      container: result.record.container,
      agyArgs: antigravityRuntime.skipPermissions!.apply(promptedArgs, cfg.effective),
      sessionName,
    });
  } else {
    log.write(`starting pi session`);
    sessionName = cfg.effective.pi.sessionName;
    await startPiSession({
      container: result.record.container,
      // No `skipPermissions.apply`: Pi has no bypass flag because it has no
      // permission prompts, so `piRuntime.skipPermissions` is null and the
      // prompted args go through untouched.
      piArgs: promptedArgs,
      sessionName,
    });
  }

  // Without this an agent that dies at launch left a `done` job and a box with
  // no session.
  await verifyDockerAgentSession({
    container: result.record.container,
    boxName: result.record.name,
    sessionName,
    binary: plan.spec.id,
  });

  await maybeOpenQueuedTerminal(job, plan.spec.id, result.record.name, log);
}

/**
 * `queue.openIn`: open a fresh host terminal attached to the just-ready box.
 * Best-effort — a failure here never fails the job (the box is up and the user
 * can still attach manually). The targeting context was captured on the
 * submitting host at submit time; we re-invoke the CLI's own `attach` inline in
 * the new pane.
 */
async function maybeOpenQueuedTerminal(
  job: QueueJob,
  agentId: string,
  boxName: string,
  log: ReturnType<typeof openCommandLog>,
): Promise<void> {
  const ctx = job.openTerminal;
  if (!ctx) return;
  const cliEntry = process.env['AGENTBOX_CLI_ENTRY'];
  if (!cliEntry) {
    log.write('queue.openIn: AGENTBOX_CLI_ENTRY unset; cannot open terminal');
    return;
  }
  const argv = [
    process.execPath,
    cliEntry,
    // The CANONICAL id — the subcommand's own spelling — not the job's wire
    // spelling (`claude-code`), which no command answers to.
    agentId,
    'attach',
    boxName,
    '--attach-in',
    'same',
  ];
  try {
    const r = await spawnQueuedOpenTerminal(ctx, argv, boxName);
    log.write(
      r.launched ? `queue.openIn: ${r.note}` : `queue.openIn: open failed: ${r.error ?? ''}`,
    );
  } catch (err) {
    log.write(`queue.openIn: open threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Cloud (daytona/hetzner/vercel) variant of the queue worker. Mirrors the
 * foreground cloud-create path (`cloudAgentCreate`): `provider.create` does the
 * credential-volume seed, git-bundle workspace seed, and ctl daemon. We then
 * pre-start a detached agent tmux session seeded with the same prompt+args the
 * docker path bakes into `tmux new-session`. carry: rides the job (resolved +
 * approved on the host at submit) and is applied here; `fromBranch` is honored
 * (clone `--branch`), env-file import is still omitted (the docker `-i` worker
 * omits it too).
 */
async function runCloudJob(
  job: QueueJob,
  log: ReturnType<typeof openCommandLog>,
  onBoxCreated: (boxId: string) => void,
  clock: StepClock,
  signal: AbortSignal,
): Promise<void> {
  const step = (s: LifecycleStep): void => clock.begin(s);
  const opts = job.createOpts;
  // Same registry resolution the docker runner does, once (see `planJobAgent`).
  const plan = planJobAgent(job);
  const cfg = await loadEffectiveConfig(opts.workspace, {
    cliOverrides: buildOverridesFromJob(job),
  });
  const projectRoot = (await findProjectRoot(opts.workspace)).root;
  // A queued job records the raw `--provider` spec, which may be host-qualified
  // (`docker:buildbox`); split it so the name keys config and the host reaches
  // the backend. `resolveCreateProviderSpec` also folds in `createOpts.remoteHost`
  // (`--remote-host`), so a bare `docker` job with a remote host resolves the
  // REMOTE engine here rather than falling back to the local one.
  const providerSpec = resolveCreateProviderSpec(
    job.providerName || cfg.effective.box.provider,
    opts.remoteHost,
  );
  const { name: providerName, remoteHost } = parseProviderSpec(providerSpec);
  const provider = await providerForCreate({ flag: providerSpec, config: cfg.effective });

  const providerDefault = resolveDefaultCheckpoint(cfg.effective, providerName);
  const checkpointRef =
    opts.snapshot && opts.snapshot.length > 0
      ? opts.snapshot
      : providerDefault.length > 0
        ? providerDefault
        : undefined;

  // browser.default = 'playwright' | 'both' implies installing playwright even
  // if box.withPlaywright wasn't explicitly set (mirrors the foreground path).
  const withPlaywright =
    cfg.effective.box.withPlaywright || cfg.effective.browser.default !== 'agent-browser';

  // Re-login in a browser if the host's Claude credentials are expired (surfaced
  // on the job so the hub UI can drive it), before we push them to the cloud box.
  // Cloud's box.image may be a non-docker snapshot id, so the login container
  // (host docker) uses the default box image.
  if (!job.noAgent && job.agent === 'claude-code') {
    step('agent-login');
    await ensureClaudeLoginFresh({
      id: job.id,
      log,
      image: DEFAULT_BOX_IMAGE,
      isCloud: true,
      onRelogin: () => step('agent-relogin'),
    });
    step('preflight');
  }

  const repos = await jobRepos(opts, false, log);
  log.write(`creating cloud box (${providerName}) for agent=${plan.spec?.id ?? 'none'}`);
  const result = await provider.create({
    workspacePath: opts.workspace,
    ...(repos ? { repos } : {}),
    name: opts.name && opts.name.length > 0 ? opts.name : undefined,
    // Base ref to seed the box's branch from (hub `--from-branch`). Cloud clone
    // `--branch` accepts branch/tag names but not SHAs; absent → HEAD.
    fromBranch: opts.fromBranch,
    // `-b`/`--use-branch`: reuse an existing branch instead of forking agentbox/<name>.
    useBranch: opts.useBranch,
    checkpointRef,
    image: resolveBoxImage(cfg.effective, providerName),
    // Same authoritative selection the docker branch above applies: the job
    // names exactly one agent, so the box carries only that one's credentials.
    agents: plan.agents,
    ...(opts.borrowCredentials?.length ? { borrowCredentials: [...opts.borrowCredentials] } : {}),
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(opts.mcp ? { mcp: opts.mcp } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
    ...ownerStampOf(opts),
    ...(opts.accounts && Object.keys(opts.accounts).length > 0
      ? { accounts: { ...opts.accounts } }
      : {}),
    // The hub egress proxy, resolved at enqueue (llm-accounts Phase 7).
    ...(opts.llmProxy ? { llmProxy: opts.llmProxy } : {}),
    // Committer identity resolved at enqueue (the requester's, else the hub default).
    ...(opts.gitIdentity ? { gitIdentity: opts.gitIdentity } : {}),
    // `--build` (allowPull:false) + registry, credential-sync, bundle depth, and
    // the push mode: the foreground `create` conversion routes cloud creates
    // through this worker, so each must ride the job to match the old inline path.
    // gitPushMode carries `--dangerously-with-credentials` (→ 'direct'); docker
    // rejects direct, cloud honors it. Config is the fallback for the `-i` path
    // (which sends none of these).
    allowPull: opts.build ? false : undefined,
    imageRegistry: opts.imageRegistry ?? cfg.effective.box.imageRegistry,
    credentialSync: opts.credentialSync ?? cfg.effective.box.credentialSync,
    bundleDepth: opts.bundleDepth ?? cfg.effective.box.bundleDepth,
    controlPlaneUrl: cfg.effective.relay.controlPlaneUrl,
    gitPushMode: opts.gitPushMode ?? cfg.effective.git.pushMode,
    hubGitAuth: cfg.effective.hub.gitAuth,
    withPlaywright,
    withEnv: cfg.effective.box.withEnv,
    envFilesToImport: opts.envFiles,
    vnc: { enabled: cfg.effective.box.vnc },
    persistent: cfg.effective.box.persistent,
    limits: resolveLimits(cfg.effective.box, opts),
    // carry: entries the submitter resolved + approved on the host; the cloud
    // worker runs on the host too, so it reads the files and uploads them.
    carry: opts.carry,
    projectRoot,
    onLog: (line) => log.write(line),
    onStep: step,
    signal,
    // Size / location / inbound: prefer the values the foreground `create`
    // resolved (createOpts) over config, so a `create --size/--location/--inbound`
    // routed through the queue isn't silently re-sized from config.
    providerOptions: {
      ...cloudSizingProviderOptions(providerName, cfg.effective, {
        size: opts.size,
        location: opts.location,
        // Explicit, never derived from `location`: a clone's or a web create's
        // location is not a pin.
        locationPinned: opts.locationPinned === true,
        inbound: opts.inbound,
        remoteHost: opts.remoteHost ?? remoteHost,
      }),
      // The host alias for a loopback-forward cloud: on unless the user said no
      // (--no-portless, or "no" at install). The provider defaults it to on, so
      // without this a "no" never reached a box created through the hub.
      portless: opts.portless ?? cfg.effective.portless.enabled !== false,
    },
  });
  log.write(`box created: ${result.record.id}`);
  // Cancelled as the create finished: record the box (the cancel route destroys
  // it by id) and start no session in it.
  if (signal.aborted) {
    onBoxCreated(result.record.id);
    throw new UserFacingError('create cancelled');
  }

  // Record boxId before the session starts so a crash mid-launch is still
  // attributable to a box and the working-agent gate can join it to its box.
  onBoxCreated(result.record.id);
  if (plan.spec) {
    await recordLastAgent(result.record.id, plan.spec.id).catch(() => {});
    await recordQueuedSkipPermissions(
      result.record.id,
      plan.spec.id,
      job.agentArgs,
      cfg.effective,
      job.createOpts.remoteControl,
    );
  }
  // Preserve any `login` sub-state a re-login wrote to the manifest: the in-memory
  // `job` predates it, so a bare replace would wipe it mid-stream and the hub could
  // lose the OAuth phase/url or leave the create modal stuck on "Login required".
  const persisted = await readJob(job.id);
  await writeJob({ ...job, boxId: result.record.id, login: persisted?.login });

  // Default-on: write the `~/.agentbox/ssh/config` entry for SSH-capable cloud
  // boxes. The hub's create path lands here (not the CLI `create` command), so
  // this is what makes hub-created Hetzner boxes get their `ssh <box>` alias.
  await autoWriteSshConfig(result.record, provider, cfg.effective.ssh.autoConfig, (m) =>
    log.write(m),
  );

  // On-create resync conflicts (checkpoint-restore) — logged before the no-agent
  // return so a plain cloud `agentbox create` surfaces it in its streamed log too.
  const resyncWarning = result.resync ? buildResyncWarning(result.resync) : null;
  if (resyncWarning) log.write(resyncWarning);

  // "Just create the box": skip the detached agent session (see runDockerJob).
  if (job.noAgent) {
    log.write('no-agent box created; skipping agent session');
    return;
  }

  // A SERVICE agent's daemon is ctl's job, not a detached tmux session — same
  // reason as the docker runner, gated on the same registry capability.
  if (!plan.spec || !plan.startsSession) {
    log.write(`${plan.spec?.id ?? 'agent'} runs as a box service; no session to start`);
    if (opts.restore) {
      step('restore');
      await applyQueuedRestore({
        box: result.record,
        spec: requireRestoreSpec(plan, opts.restore),
        restore: opts.restore,
        log: (line) => log.write(line),
      });
    }
    return;
  }

  step('agent-start');
  const seeded = prependResyncWarning(
    resyncWarning,
    await applySetupWizardPrompt(job, opts.workspace, job.prompt),
  );
  const promptedArgs = buildPromptArgs(job.agent, seeded, job.agentArgs);

  let binary: string;
  let sessionName: string;
  let extraArgs: string[];
  if (job.agent === 'claude-code') {
    binary = 'claude';
    sessionName = cfg.effective.claude.sessionName;
    extraArgs = claudeRuntime.skipPermissions!.apply(promptedArgs, cfg.effective);
  } else if (job.agent === 'codex') {
    binary = 'codex';
    sessionName = cfg.effective.codex.sessionName;
    extraArgs = codexRuntime.skipPermissions!.apply(promptedArgs, cfg.effective);
  } else if (job.agent === 'opencode') {
    binary = 'opencode';
    sessionName = cfg.effective.opencode.sessionName;
    extraArgs = promptedArgs;
  } else if (job.agent === 'pi') {
    binary = 'pi';
    sessionName = cfg.effective.pi.sessionName;
    // No `skipPermissions.apply`: Pi has no bypass flag (see the docker branch).
    extraArgs = promptedArgs;
  } else if (job.agent === 'antigravity') {
    // The agent id: the launcher execs the registry's binary (`agy`), and the
    // resume/account/status lookups downstream are keyed by id.
    binary = 'antigravity';
    sessionName = cfg.effective.antigravity.sessionName;
    extraArgs = antigravityRuntime.skipPermissions!.apply(promptedArgs, cfg.effective);
  } else {
    throw new Error(`unknown agent kind: ${String(job.agent satisfies QueueAgentKind)}`);
  }

  log.write(`starting detached ${job.agent} session`);
  await cloudAgentStartDetached({
    box: result.record,
    binary,
    sessionName,
    extraArgs,
  });

  await maybeOpenQueuedTerminal(job, plan.spec.id, result.record.name, log);
}

function buildOverridesFromJob(job: QueueJob): Partial<UserConfig> {
  const opts = job.createOpts;
  const box: NonNullable<UserConfig['box']> = {};
  if (opts.hostSnapshot !== undefined) box.hostSnapshot = opts.hostSnapshot;
  if (opts.image !== undefined) box.image = opts.image;
  if (opts.withPlaywright === true) box.withPlaywright = true;
  if (opts.withEnv === true) box.withEnv = true;
  if (opts.vnc === false) box.vnc = false;
  if (opts.persistent !== undefined) box.persistent = opts.persistent;
  if (opts.sharedDockerCache === true) box.dockerCacheShared = true;
  const out: Partial<UserConfig> = {};
  if (Object.keys(box).length > 0) out.box = box;
  if (opts.portless !== undefined) out.portless = { enabled: opts.portless };
  if (opts.sessionName !== undefined) {
    if (job.agent === 'claude-code') out.claude = { sessionName: opts.sessionName };
    else if (job.agent === 'codex') out.codex = { sessionName: opts.sessionName };
    else if (job.agent === 'opencode') out.opencode = { sessionName: opts.sessionName };
    else if (job.agent === 'antigravity') out.antigravity = { sessionName: opts.sessionName };
  }
  // Per-box `--no-dangerously-skip-permissions` must survive the queue round-trip
  // so the worker honors the user's safety opt-out instead of the built-in `true`.
  if (opts.dangerouslySkipPermissions !== undefined) {
    if (job.agent === 'claude-code') {
      out.claude = { ...out.claude, dangerouslySkipPermissions: opts.dangerouslySkipPermissions };
    } else if (job.agent === 'codex') {
      out.codex = { ...out.codex, dangerouslySkipPermissions: opts.dangerouslySkipPermissions };
    } else if (job.agent === 'antigravity') {
      out.antigravity = {
        ...out.antigravity,
        dangerouslySkipPermissions: opts.dangerouslySkipPermissions,
      };
    }
  }
  return out;
}

/**
 * The box's repos for a job: the list the submitting CLI resolved, else the
 * workspace's own `repos:` (a web or tray create), else undefined (the
 * provider scans the folder). Logged, so the job shows where each comes from.
 */
async function jobRepos(
  opts: QueueJob['createOpts'],
  isDocker: boolean,
  log: ReturnType<typeof openCommandLog>,
): Promise<BoxRepoSource[] | undefined> {
  let repos: BoxRepoSource[] | undefined;
  if (opts.localRepos) {
    await checkJobRepos(opts.localRepos, isDocker);
    repos = opts.localRepos;
  } else {
    repos = await resolveCreateRepos({
      workspace: opts.workspace,
      flags: undefined,
      cwd: opts.workspace,
      isDocker,
      onWarn: (m) => log.write(`warning: ${m}`),
    });
  }
  if (repos) for (const line of describeBoxRepos(repos)) log.write(`repo ${line}`);
  return repos;
}
