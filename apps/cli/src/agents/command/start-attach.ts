/**
 * The shared body of `agentbox <agent> start` and `agentbox <agent> attach`.
 *
 * Both subcommands funnel into {@link startOrAttach}: if a session is already
 * running, just attach; otherwise auto-unpause/start the box, optionally resync
 * the agent's config into its volume, launch the agent, then attach. Cloud boxes
 * short-circuit to the SDK attach path before any of that.
 */
import { applyRelaunchSkipPermissions } from '@agentbox/cli-kit';
import { assertDockerUnattendedStartReady } from '../../lib/unattended-start.js';
import { loadEffectiveConfig, type EffectiveConfig, type UserConfig } from '@agentbox/config';
import { isDefaultAccount, parseProviderWarning, type LoopbackEndpoint } from '@agentbox/core';
import {
  agentSyncModule,
  inspectBox,
  execInBox,
  loopbackEndpointNotes,
  recordLastAgent,
  openAgentConfigTarget,
  seedAgentDeclaredFiles,
  startBox,
  unpauseBox,
  type BoxRecord,
} from '@agentbox/sandbox-docker';
import { boxAccount, ensureAgentInstalled, runModelAuthIngest } from '@agentbox/sandbox-core';
import type { Command } from 'commander';
import { intro, log, outro, spinner } from '@agentbox/cli-kit';
import { reattachRef, resolveBoxOrExit, resolveBoxOrShift } from '../../box-ref.js';
import { agentResumeArgs } from '../../agent-sessions.js';
import { buildPromptArgs } from '../../lib/queue/build-prompt-args.js';
import { hostAwareOpenIn } from '../../terminal/host.js';
import { maybeResyncWorkspace } from '../../lib/resync-start.js';
import { resolveAttachInOption } from '../../commands/_attach-in.js';
import { cloudAgentAttach, cloudAgentStartDetached } from '../../commands/_cloud-attach.js';
import { handleLifecycleError } from '../../commands/_errors.js';
import { providerForBox } from '../../provider/registry.js';
import {
  prepareTeleport,
  TeleportError,
  uploadTeleport,
  type ResolvedTeleport,
  type ResumeMode,
} from '../../session-teleport/index.js';
import { clampSpinnerLine } from '@agentbox/cli-kit';
import type { AgentStartOptions } from './options.js';
import type { AgentCliSpec, HookOutput } from '@agentbox/cli-kit';
import { assertMayAttach } from '../../lib/attach-gate.js';

/** `--remote-control` / `--no-remote-control` on this command, for an agent that adds them. */
function explicitRemoteControl(opts: object): boolean | undefined {
  const v = (opts as { remoteControl?: unknown }).remoteControl;
  return typeof v === 'boolean' ? v : undefined;
}

/**
 * The tmux session `<agent> attach` / `<agent> start` should target: the
 * explicit `--session-name`, else the CONFIGURED name.
 *
 * The cloud branches used to fall back to the registry default instead of the
 * config — three copies of `opts.sessionName ?? 'codex'` — while the docker
 * branch read `<agent>.sessionName`. With a custom session name that meant
 * create started one session and a later cloud attach targeted another, silently
 * creating a second one. Pre-existing in all three hand-written commands; fixing
 * it is one line now that there is one.
 */
export function resolveSessionName(
  a: AgentCliSpec,
  opts: AgentStartOptions,
  cfg: EffectiveConfig,
): string {
  return opts.sessionName ?? a.runtime.sessionNameOf(cfg);
}

/**
 * Shared by `<agent> start` and `<agent> attach`. `resumePrepared` is a host
 * session already resolved by the caller (teleport); it is uploaded once the box
 * is up and its flags ride ahead of the user's args.
 */
export async function startOrAttach(
  a: AgentCliSpec,
  box: BoxRecord,
  agentArgs: string[],
  opts: AgentStartOptions,
  resumePrepared?: ResolvedTeleport | null,
): Promise<void> {
  const attachIn = resolveAttachInOption(opts);
  const cliOverrides: Partial<UserConfig> = a.runtime.cliOverrides({
    sessionName: opts.sessionName,
    skipPermissions: opts.dangerouslySkipPermissions,
    agentOptions: opts as unknown as Record<string, unknown>,
  });
  if (attachIn !== undefined) cliOverrides.attach = { openIn: attachIn };
  if (opts.resync !== undefined)
    cliOverrides.box = { ...cliOverrides.box, resyncOnStart: opts.resync };
  const cfgLoaded = await loadEffectiveConfig(box.workspacePath, { cliOverrides });
  const cfg = cfgLoaded.effective;
  const sessionName = a.runtime.sessionNameOf(cfg);
  const openIn = hostAwareOpenIn(cfgLoaded);
  const wantAttach = opts.attach !== false;

  // Auto-unpause/start. Mirrors `agentbox shell` / `agentbox code`. `startBox`
  // relaunches ctl/vnc/dockerd, because those processes die with the container.
  const insp = await inspectBox(box.id);
  if (insp.state === 'missing') {
    throw new Error(`box ${box.name} has no container; was it destroyed?`);
  }
  // Record this attach/launch so `agentbox recover` knows which agent to bring
  // back. Best-effort — never block the launch.
  await recordLastAgent(box.id, a.id).catch(() => {});

  // If a tmux session already exists, just attach — no resync, ignore any
  // post-`--` args (they only apply to a fresh launch).
  const existing = await a.runtime.sessionInfo(box.container, sessionName);
  if (existing.running) {
    if (resumePrepared) throw new Error(a.text.resumeIntoRunningError(box.name));
    if (!wantAttach) {
      outro(
        `session "${sessionName}" already running — attach with: agentbox ${a.id} attach ${reattachRef(box)}`,
      );
      return;
    }
    outro(`session "${sessionName}" already running — attaching (Control+a d to detach)`);
    await a.attachWrapped(box, sessionName, reattachRef(box), undefined, openIn);
    return;
  }

  // First-run sign-in offer — before any box prep. Not for a box on a named
  // account: the offer signs in the default login.
  if (isDefaultAccount(boxAccount(box, a.id))) {
    await a.runtime.offerDockerLogin({
      image: box.image,
      yes: false,
      hostWorkspace: box.workspacePath,
    });
  }

  // One spinner for the whole prepare→attach sequence: every phase overwrites
  // the single line instead of leaving a scroll of `●`/`◇` rows.
  const s = spinner();
  s.start('preparing box');

  const wasDown = insp.state === 'paused' || insp.state === 'stopped';
  if (insp.state === 'paused') {
    s.message('unpausing box');
    await unpauseBox(box.id);
  } else if (insp.state === 'stopped') {
    s.message('starting box');
    await startBox(box.id);
  }

  // Resync the workspace with the host (merge host's current branch + overlay
  // its uncommitted/untracked changes, box wins on conflict). Gated to docker
  // and to the down→up transition: a box that was already running may have a
  // live agent session whose files we must not mutate underneath it. We're past
  // the `existing.running` early-return, so this agent isn't live.
  const resyncWarning = await maybeResyncWorkspace({
    box,
    enabled: cfg.box.resyncOnStart && wasDown,
    projectRoot: cfgLoaded.projectRoot,
    spinner: s,
  });

  // Re-sync the host's config into the box volume so host-side changes (new MCP
  // servers, refreshed auth state, …) reach the in-box agent. Runs for
  // `<agent> start` (opt out with --no-sync-config), never for `<agent> attach`
  // — a plain reattach must not clobber the in-box state with the host copy.
  //
  // A box created for another agent has no volume of this agent's mounted (and
  // docker cannot add one), so the target may be a staging volume that `flush`
  // copies into the container's config dir — see `openAgentConfigTarget`.
  const syncConfig = opts.syncConfig !== false;
  const target = await openAgentConfigTarget({
    agent: a.id,
    container: box.container,
    boxId: box.id,
    image: box.image,
    recordVolume: a.runtime.resolveConfigVolume(box),
    // attach and --no-sync-config never stage: they leave a box with no mounted
    // volume of this agent's untouched, as they always have.
    stage: syncConfig,
  });
  const message = (line: string): void => s.message(clampSpinnerLine(line));
  let seeded: HookOutput | void = undefined;
  let configured: HookOutput | void = undefined;
  let endpointWarnings: string[] = [];
  if (target) {
    try {
      const volume = target.volume;
      if (syncConfig) {
        s.message(`syncing ${a.text.syncConfigLabel} into box volume`);
        // A named account's volume gets the host's config but never the host's
        // login (llm-accounts Phase 3) — the same seed create ran.
        const account = boxAccount(box, a.id);
        const synced = await a.runtime.ensureVolume(
          { volume },
          {
            syncFromHost: true,
            image: box.image,
            hostWorkspace: box.workspacePath,
            ...(isDefaultAccount(account) ? {} : { account }),
          },
        );
        // Shown after the spinner: a host-loopback endpoint was rewritten, or the
        // gateway behind it will refuse the box (#403).
        endpointWarnings = (await loopbackEndpointNotes(a.id, loopbackEndpointsOf(synced))).map(
          (n) => parseProviderWarning(n) ?? n,
        );
      }
      // Box-only, image-versioned seeding. The DECLARED files (`spec.seeds`:
      // codex's activity hooks, opencode's state plugin, claude's setup skill)
      // are placed for every agent from one call; the hook is only for the rest
      // (claude's credential mirror + plugin native deps). Runs even with
      // --no-sync-config so an image upgrade still propagates.
      await seedAgentDeclaredFiles(a.id, volume, box.image);
      // The create-time post-sync step (codex's AGENTS.override.md box facts). A
      // mounted volume got it when the box was created; a staged one is the
      // first time this agent's config reaches the box.
      if (!target.mounted) await agentSyncModule(a.id)?.afterVolumeSync?.(volume, box.image);
      seeded = await a.hooks?.afterVolumeSync?.(box, { volume, message });
      // One mirror, after everything that writes the volume (no-op when mounted).
      await target.flush();
    } finally {
      await target.release();
    }
    configured = await a.hooks?.afterConfigSync?.(box, {
      ...(target.mounted ? { volume: target.volume } : {}),
      message,
    });
  }

  // Install the agent if this box's image lacks it — a box created for another
  // agent, or from a checkpoint predating the agent selection. No-op otherwise.
  s.message(`checking ${a.id}`);
  await a.runtime.ensureInstalled(box.container, {
    onProgress: (line) => s.message(clampSpinnerLine(line)),
  });

  // Re-run the model-auth ingest before the session comes up. Hash-gated, so
  // this is a no-op unless the fan-out has pushed a refreshed login since the
  // last start — which is the ONLY way a seeded box's auth is renewed, because
  // the consumer cannot refresh a borrowed token itself.
  if ((box.borrowedCredentials ?? []).length > 0) {
    await runModelAuthIngest(
      a.spec,
      async (argv) => {
        const r = await execInBox(box.container, argv);
        return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
      },
      { onLog: (line) => s.message(clampSpinnerLine(line)) },
    );
  }

  // The box's create-time choice, unless this command's own flag says otherwise.
  let effectiveArgs = applyRelaunchSkipPermissions(
    a.runtime,
    agentArgs,
    cfg,
    box,
    a.id,
    opts.dangerouslySkipPermissions,
    explicitRemoteControl(opts),
  );
  // Attach path on a box that just came back up: resume the box's recorded
  // session rather than starting fresh. Only when the user gave no args of their
  // own, isn't teleporting a host session, and the box actually has one.
  let attachResumed = false;
  if (opts.attachResume && agentArgs.length === 0 && !resumePrepared && a.spec.caps.resume) {
    const provider = await providerForBox(box);
    const resume = await agentResumeArgs(provider, box, a.id);
    if (resume) {
      // Appended, not prepended: codex's `resume` is a SUBCOMMAND and has to
      // follow the global flags in `effectiveArgs`.
      effectiveArgs = [...effectiveArgs, ...resume];
      attachResumed = true;
    }
  }
  if (resumePrepared) {
    s.message(`uploading ${a.id} session into box`);
    try {
      const provider = await providerForBox(box);
      await uploadTeleport({
        box,
        provider,
        resolved: resumePrepared,
        log: (line) => s.message(clampSpinnerLine(line)),
      });
      effectiveArgs = [...resumePrepared.forwardArgs, ...effectiveArgs];
    } catch (err) {
      if (err instanceof TeleportError) {
        s.stop('teleport failed');
        log.error(err.message);
        process.exit(2);
      }
      throw err;
    }
  }

  // Inject the resync conflict warning as the agent's opening turn. A resumed
  // session (teleport, or an attach-resume into the in-box session) rides resume
  // flags with no clean first user turn, so surface it on stderr after the
  // spinner stops instead — a seed prompt would collide.
  const ownsFirstTurn = !a.acceptsSeedPrompt || Boolean(resumePrepared) || attachResumed;
  if (resyncWarning && !ownsFirstTurn) {
    effectiveArgs = buildPromptArgs(a.spec.wireId ?? a.id, resyncWarning, effectiveArgs);
  }

  if (!wantAttach) await assertDockerUnattendedStartReady(a.id, box.container, box.name);
  s.message(`starting ${a.id} session`);
  await a.runtime.startSession({
    container: box.container,
    args: effectiveArgs,
    sessionName,
    boxName: box.name,
    workspacePath: box.workspacePath,
  });

  s.stop(`box ${box.container} ready`);
  if (resyncWarning && ownsFirstTurn) log.warn(resyncWarning);
  for (const w of endpointWarnings) log.warn(w);
  for (const emit of seeded?.deferred ?? []) emit();
  for (const emit of configured?.deferred ?? []) emit();

  if (!wantAttach) {
    outro(
      `session "${sessionName}" started — attach with: agentbox ${a.id} attach ${reattachRef(box)}`,
    );
    return;
  }
  outro(`attaching — Control+a d to detach, leaves ${a.id} running`);
  await a.attachWrapped(box, sessionName, reattachRef(box), undefined, openIn);
}

/** `agentbox <agent> attach [box]`. */
export function wireAttachAction(a: AgentCliSpec, cmd: Command): Command {
  return cmd.action(async function (this: Command, idOrName: string | undefined) {
    // optsWithGlobals merges parent + own options — the parent command also
    // defines `--session-name`.
    const opts = this.optsWithGlobals() as AgentStartOptions;
    intro(`Attaching to ${a.shortName} session...`);
    try {
      const attachIn = resolveAttachInOption(opts);
      const box = await resolveBoxOrExit(idOrName);
      await assertMayAttach(box);
      if ((box.provider ?? 'docker') !== 'docker') {
        const cfg = await loadEffectiveConfig(box.workspacePath, {
          cliOverrides: {
            ...(attachIn ? { attach: { openIn: attachIn } } : {}),
            // An agent's own flags (`--remote-control`) for a session this
            // attach recreates.
            ...a.runtime.cliOverrides({
              skipPermissions: opts.dangerouslySkipPermissions,
              agentOptions: opts as unknown as Record<string, unknown>,
            }),
          },
        });
        await cloudAgentAttach({
          box,
          binary: a.spec.id,
          sessionName: resolveSessionName(a, opts, cfg.effective),
          mode: a.id,
          openIn: hostAwareOpenIn(cfg),
          // A session this attach recreates follows the box's recorded choice.
          launchArgs: (args) =>
            applyRelaunchSkipPermissions(
              a.runtime,
              args,
              cfg.effective,
              box,
              a.id,
              opts.dangerouslySkipPermissions,
              explicitRemoteControl(opts),
            ),
        });
        return;
      }
      // A plain reattach must never touch host config. Force syncConfig off so
      // the no-session path starts a fresh session without the host→volume
      // rsync (which would overwrite the in-box state).
      await startOrAttach(a, box, [], { ...opts, syncConfig: false, attachResume: true });
    } catch (err) {
      if (err instanceof a.runtime.SessionError) {
        log.error((err as Error).message);
        process.exit(1);
      }
      handleLifecycleError(err);
    }
  });
}

/** `agentbox <agent> start [box] [-- args...]`. */
export function wireStartAction(a: AgentCliSpec, cmd: Command): Command {
  return cmd.action(async function (
    this: Command,
    idOrName: string | undefined,
    agentArgs: string[],
  ) {
    const opts = this.optsWithGlobals() as AgentStartOptions;
    intro(`Starting ${a.shortName} in a box...`);
    try {
      const attachIn = resolveAttachInOption(opts);
      // Two positionals (`[box] [<agent>-args...]`) make commander bind the
      // first post-`--` token to `[box]`. resolveBoxOrShift detects that,
      // auto-picks the project's single box, and tells us to treat the bound
      // `idOrName` as the first agent-args token instead.
      const { box, shifted } = await resolveBoxOrShift(idOrName);
      await assertMayAttach(box);
      let effectiveArgs = shifted && idOrName ? [idOrName, ...agentArgs] : agentArgs;
      let resumeMode: ResumeMode | null = null;
      if (opts.continue === true && opts.resume) {
        log.error('only one of -c / --continue / --resume can be passed');
        process.exit(2);
      }
      if (opts.continue === true) resumeMode = { kind: 'continue' };
      else if (opts.resume) resumeMode = { kind: 'resume', id: opts.resume };
      let resumePrepared: ResolvedTeleport | null = null;
      if (resumeMode) {
        try {
          // Refuses on `caps.teleport: 'stub'` with the reason the registry row
          // carries, so an agent without teleport needs no branch here.
          resumePrepared = await prepareTeleport({
            agent: a.id,
            hostCwd: box.workspacePath,
            mode: resumeMode,
          });
        } catch (err) {
          if (err instanceof TeleportError) {
            log.error(err.message);
            process.exit(2);
          }
          throw err;
        }
      }
      if ((box.provider ?? 'docker') !== 'docker') {
        await installMissingCloudAgent(a, box);
        const cfg = await loadEffectiveConfig(box.workspacePath, {
          cliOverrides: {
            ...(attachIn ? { attach: { openIn: attachIn } } : {}),
            ...a.runtime.cliOverrides({
              skipPermissions: opts.dangerouslySkipPermissions,
              agentOptions: opts as unknown as Record<string, unknown>,
            }),
          },
        });
        effectiveArgs = applyRelaunchSkipPermissions(
          a.runtime,
          effectiveArgs,
          cfg.effective,
          box,
          a.id,
          opts.dangerouslySkipPermissions,
          explicitRemoteControl(opts),
        );
        if (resumePrepared) {
          try {
            const provider = await providerForBox(box);
            await uploadTeleport({ box, provider, resolved: resumePrepared });
            effectiveArgs = [...resumePrepared.forwardArgs, ...effectiveArgs];
          } catch (err) {
            if (err instanceof TeleportError) {
              log.error(err.message);
              process.exit(2);
            }
            throw err;
          }
        }
        const sessionName = resolveSessionName(a, opts, cfg.effective);
        if (opts.attach === false) {
          // Background mode: start the detached session (matches docker) instead
          // of deferring the agent until the next attach.
          await cloudAgentStartDetached({
            box,
            binary: a.spec.id,
            sessionName,
            extraArgs: effectiveArgs,
          });
          outro(
            `--no-attach: ${a.id} started in background. Attach: agentbox ${a.id} attach ${reattachRef(box)}`,
          );
          return;
        }
        await cloudAgentAttach({
          box,
          binary: a.spec.id,
          sessionName,
          mode: a.id,
          extraArgs: effectiveArgs,
          openIn: hostAwareOpenIn(cfg),
        });
        return;
      }
      await startOrAttach(a, box, effectiveArgs, opts, resumePrepared);
    } catch (err) {
      if (err instanceof a.runtime.SessionError) {
        log.error((err as Error).message);
        process.exit(1);
      }
      handleLifecycleError(err);
    }
  });
}

/** The `loopbackEndpoints` an agent runtime's `ensureVolume` reported, if any. */
function loopbackEndpointsOf(result: unknown): LoopbackEndpoint[] {
  if (typeof result !== 'object' || result === null) return [];
  const list = (result as { loopbackEndpoints?: unknown }).loopbackEndpoints;
  return Array.isArray(list) ? (list as LoopbackEndpoint[]) : [];
}

/**
 * A cloud-shaped box made without this agent (`agentbox create`, or a snapshot
 * that predates it) has no binary, and its session died at once with a bare
 * tmux error. Install it, with its login, as the docker start path does.
 */
async function installMissingCloudAgent(a: AgentCliSpec, box: BoxRecord): Promise<void> {
  const provider = await providerForBox(box);
  const transport = provider.syncTransport?.(box);
  if (!transport) return;
  const s = spinner();
  let started = false;
  const r = await ensureAgentInstalled(transport, a.id, {
    account: box.accounts?.[a.id],
    onProgress: (line) => {
      if (!started) {
        s.start(line);
        started = true;
      } else s.message(clampSpinnerLine(line));
    },
  });
  if (started) s.stop(r.installed ? `${a.id} installed into ${box.name}` : `${a.id} checked`);
}
