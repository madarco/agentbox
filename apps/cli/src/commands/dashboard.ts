import { agentConfigVolume, LEGACY_AGENT_STATUS_KEYS } from '@agentbox/core';
import { applyRelaunchSkipPermissions } from '@agentbox/cli-kit';
import { recordCreateSkipPermissions } from '../lib/box-skip-permissions.js';
import { spawn } from 'node:child_process';
import { log } from '@clack/prompts';
import { Command } from 'commander';
import {
  findProjectRoot,
  loadEffectiveConfig,
  resolveBoxImage,
  resolveDefaultCheckpoint,
  agentSettings,
  projectBaseName,
} from '@agentbox/config';
import {
  buildShellSessionAttachArgv,
  createBox,
  destroyBox,
  ensureBoxBrowser,
  listBoxes,
  relayPort,
  pauseBox,
  execInBox,
  seedAgentDeclaredFiles,
  shellSessionInfo,
  startBox,
  startShellSession,
  stopBox,
  unpauseBox,
  type ListedBox,
} from '@agentbox/sandbox-docker';
import {
  buildDashboardAttachArgv,
  claudeSessionInfo,
  rebuildPluginNativeDeps,
  SHARED_CLAUDE_VOLUME,
  startClaudeSession,
  waitForTmuxPaneContent,
  ensureClaudeInstalled,
} from '@agentbox/agent-claude';
import {
  DEFAULT_OPENCODE_SESSION,
  ensureOpencodeInstalled,
  startOpencodeSession,
} from '@agentbox/agent-opencode';
import { DEFAULT_PI_SESSION, ensurePiInstalled, startPiSession } from '@agentbox/agent-pi';
import {
  DEFAULT_ANTIGRAVITY_SESSION,
  ensureAntigravityInstalled,
  startAntigravitySession,
} from '@agentbox/agent-antigravity';
import { antigravityRuntime } from '@agentbox/agent-antigravity/cli';
import {
  DEFAULT_CODEX_SESSION,
  ensureCodexInstalled,
  startCodexSession,
} from '@agentbox/agent-codex';
import {
  agentIds,
  getHubStatus,
  hostOpenCommand,
  readState,
  removeBoxRecord,
  resolveAgentSpec,
  runModelAuthIngest,
  withServiceSignIn,
} from '@agentbox/sandbox-core';
import { resolveBoxPromptSource } from '../control-plane/box-plane.js';
import { resolveHubApiTarget } from './control-plane.js';
import { listDashboardBoxes, type DashboardBox } from '../dashboard/box-list.js';
import { tryAutoAdopt } from '../control-plane/auto-adopt.js';
import { withOwningHub } from '../control-plane/with-hub.js';
import type { AgentId, AgentMode, BoxRecord } from '@agentbox/core';
import { resolveBoxOrExit } from '../box-ref.js';
import { resolveClaudeAuth } from '@agentbox/agent-claude/cli';
import { resolveLimits } from '../limits.js';
import { Compositor, type RightTarget } from '../dashboard/compositor.js';
import { loadPtyBackend, type PtySpawn, type TerminalCtor } from '@agentbox/cli-kit';
import { restoreAgentSessions } from '../agent-sessions.js';
import { providerForBox } from '../provider/registry.js';
import {
  dashboardKeysHelp,
  NEW_BOX_ID,
  NEW_BOX_LABEL,
  type SidebarBox,
} from '../dashboard/sidebar.js';
import { boxLlmProxyPreamble, buildCloudAttachInnerCommand } from './_cloud-attach.js';
import { handleLifecycleError } from './_errors.js';
import { claudeRuntime, syncBoxClaudeCredentials } from '@agentbox/agent-claude/cli';
import { codexRuntime } from '@agentbox/agent-codex/cli';

interface DashboardOptions {
  project?: boolean;
}

/**
 * Whether the dashboard should keep a box's attach session alive (pooled)
 * across box switches rather than re-spawning it each time. Worth it only for
 * providers with no persistent connection where reconnecting is expensive and
 * the attach has no per-call cleanup to defer — currently Vercel (no SSH; each
 * `sbx exec` pays a credential refresh + SDK handshake + remote tmux attach).
 * Docker (local exec) and hetzner (SSH ControlMaster) reconnect cheaply;
 * daytona mints+revokes a per-call SSH token, so pooling it would change token
 * lifetime semantics. Add future no-SSH providers here.
 */
/**
 * Run a box's model-auth ingest before its agent session starts.
 *
 * The dashboard launches agents itself rather than going through
 * `agent-sessions.ts`, so it is its own launch seam and needs this explicitly —
 * `model-auth-launch-seams.test.ts` is what says so. Hash-gated, so a warm open
 * is a no-op.
 */
async function ingestModelAuth(box: BoxRecord, kind: AgentId): Promise<void> {
  if ((box.borrowedCredentials ?? []).length === 0) return;
  await runModelAuthIngest(resolveAgentSpec(kind), async (argv) => {
    const r = await execInBox(box.container, argv);
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  });
}

function providerSupportsKeepAlive(provider: BoxRecord['provider']): boolean {
  return provider === 'vercel' || provider === 'e2b';
}

/** What the sidebar groups a box under. */
function projectGroup(b: DashboardBox): string | undefined {
  return b.projectKey ?? b.projectRoot;
}

/**
 * Sidebar / switch order: group by project (so the global view doesn't
 * interleave per-project indices), then projectIndex, then name.
 */
function sortBoxes(boxes: DashboardBox[]): DashboardBox[] {
  return [...boxes].sort((a, b) => {
    const an = a.projectName ?? a.projectRoot ?? '';
    const bn = b.projectName ?? b.projectRoot ?? '';
    if (an !== bn) return an.localeCompare(bn);
    const ap = projectGroup(a) ?? '';
    const bp = projectGroup(b) ?? '';
    if (ap !== bp) return ap.localeCompare(bp);
    const ai = a.projectIndex ?? Number.POSITIVE_INFINITY;
    const bi = b.projectIndex ?? Number.POSITIVE_INFINITY;
    if (ai !== bi) return ai - bi;
    return a.name.localeCompare(b.name);
  });
}

function scoped(all: boolean, projectRoot: string, boxes: DashboardBox[]): DashboardBox[] {
  return sortBoxes(all ? boxes : boxes.filter((b) => b.projectRoot === projectRoot));
}

/**
 * Pick the box's primary agent and return its activity + session title for the
 * sidebar. A box runs one agent in practice; the built-ins keep their historical
 * claude > codex > opencode precedence and anything else follows. `unknown`
 * activity with no session is not positive evidence (the supervisor seeds that
 * default), so it never pins claude over a running codex/opencode.
 *
 * The live tmux probes stay in the evidence: they are fresher than the persisted
 * snapshot for a running box, and a box whose agent is up but has not reported
 * yet would otherwise look empty.
 */
function resolveAgent(b: ListedBox): { activity?: string; sessionTitle?: string } {
  const rank = (id: string): number => {
    const i = LEGACY_AGENT_STATUS_KEYS.indexOf(id);
    return i === -1 ? LEGACY_AGENT_STATUS_KEYS.length : i;
  };
  const live = new Set<string>();
  if (b.codexSession?.running) live.add('codex');
  if (b.opencodeSession?.running) live.add('opencode');
  const entries = Object.entries(b.agentStatus).sort(
    ([a], [c]) => rank(a) - rank(c) || a.localeCompare(c),
  );
  const found = entries.find(
    ([id, e]) => e.state !== 'unknown' || e.sessionRunning || e.sessionTitle || live.has(id),
  );
  if (found) return { activity: found[1].state, sessionTitle: found[1].sessionTitle };
  // No positive evidence — fall back to claude's fields, matching today's
  // behavior for a plain box (`? unknown`, name shown).
  return { activity: b.claudeActivity, sessionTitle: b.claudeSessionTitle };
}

function toSidebar(b: DashboardBox): SidebarBox {
  const agent = resolveAgent(b);
  return {
    id: b.id,
    name: b.name,
    state: b.state,
    activity: agent.activity,
    sessionTitle: agent.sessionTitle,
    index: b.projectIndex,
    project: projectGroup(b),
    projectName:
      b.projectName ??
      (b.projectRoot
        ? projectBaseName({
            folder: b.projectRoot,
            originUrl: b.originUrl,
            fallback: b.projectRoot,
          })
        : undefined),
    // Only claude's hooks carry a question payload today; gated on
    // `claudeActivity === 'question'` upstream (lifecycle.listBoxes) so it is
    // undefined otherwise.
    claudeQuestion: b.claudeQuestion,
  };
}

export const dashboardCommand = new Command('dashboard')
  .description('Box list + the selected box live Agent session')
  .argument('[box]', 'initial box (default: first running box; -p restricts to the cwd project)')
  .option('-p, --project', "only this project's boxes (default: all boxes globally)")
  .addHelpText('after', dashboardKeysHelp())
  .action(async (idOrName: string | undefined, opts: DashboardOptions) => {
    try {
      if (!process.stdout.isTTY || !process.stdin.isTTY) {
        log.error('agentbox dashboard needs an interactive terminal');
        process.exit(2);
      }

      // node-pty is an optionalDependency and @xterm/headless is CJS — both are
      // dynamic-imported via the shared backend loader so a missing native
      // prebuild (or the CJS named export issue) degrades only the dashboard,
      // never the rest of the CLI. Same loader is used by wrapped-pty.
      const backend = await loadPtyBackend();
      let ptySpawn: PtySpawn;
      let termCtor: TerminalCtor;
      if (backend) {
        ptySpawn = backend.ptySpawn;
        termCtor = backend.termCtor;
      } else {
        log.error(
          'agentbox dashboard is unavailable here (native terminal backend failed to load)',
        );
        log.info('use `agentbox claude` / `agentbox attach` instead');
        process.exit(2);
      }

      const project = await findProjectRoot(process.cwd());
      let showAll = !opts.project; // default: every box globally; -p scopes to cwd project
      const full = await listDashboardBoxes();
      const scoped0 = scoped(showAll, project.root, full);

      let initialId: string;
      if (idOrName !== undefined) {
        const picked = await resolveBoxOrExit(idOrName);
        initialId = picked.id;
        if (!scoped0.some((b) => b.id === picked.id)) showAll = true; // widen so it shows
      } else if (scoped0.length === 0) {
        // No boxes yet — land on the synthetic create entry instead of bailing.
        initialId = NEW_BOX_ID;
      } else {
        initialId = (scoped0.find((b) => b.state === 'running') ?? scoped0[0]!).id;
      }

      const newBoxEntry: SidebarBox = { id: NEW_BOX_ID, name: NEW_BOX_LABEL, state: 'new' };
      const listCandidates = async (): Promise<SidebarBox[]> => [
        newBoxEntry,
        ...scoped(showAll, project.root, await listDashboardBoxes()).map(toSidebar),
      ];

      /**
       * Adopt a box that exists only on the control box, so the panels + actions
       * below have a local record to drive. Selecting the row is the natural
       * trigger: everything downstream (`loadBoxRecord`, lifecycle, endpoints)
       * needs `state.json`. Returns null when adoption isn't possible, and the
       * caller shows a read-only placeholder instead.
       */
      const ensureAdopted = async (box: DashboardBox): Promise<ListedBox | null> => {
        if (box.needsAdopt !== true) return box;
        const adopted = await tryAutoAdopt(box.name, process.cwd());
        if (adopted === null || adopted === 'unreachable') return null;
        return (await listBoxes()).find((b) => b.id === adopted.id) ?? null;
      };

      const resolveTarget = async (boxId: string): Promise<RightTarget> => {
        if (boxId === NEW_BOX_ID) return { kind: 'create-menu', where: project.root };
        const merged = (await listDashboardBoxes()).find((b) => b.id === boxId);
        if (!merged) return { kind: 'placeholder', lines: ['', '  box not found'] };
        const box = await ensureAdopted(merged);
        if (!box) {
          // `tryAutoAdopt` returns null for several reasons — control box down,
          // no admin token, or it genuinely doesn't know this box — and doesn't
          // say which. Don't assert a cause we haven't established; name the
          // command that reports the real one.
          return {
            kind: 'placeholder',
            lines: [
              '',
              `  box ${merged.name} lives on the control box and couldn't be adopted here.`,
              "  Until it is, it can't be driven from this machine.",
              `  Retry (and see why) with: agentbox hub adopt ${merged.name}`,
            ],
          };
        }
        if (box.state === 'paused' || box.state === 'stopped') {
          return { kind: 'lifecycle-menu', state: box.state };
        }
        if (box.state !== 'running') {
          return {
            kind: 'placeholder',
            lines: [
              '',
              `  box ${box.name} is ${box.state}.`,
              `  Start it: agentbox start ${box.name}`,
            ],
          };
        }
        // Cloud boxes: probe the box's live tmux sessions over SSH and pick
        // the highest-priority agent (registry order) — mirrors the docker
        // branch below. One round-trip per selection; cheap with
        // the hetzner ControlMaster warm. Falls back to the menu if no
        // session is up (or the probe failed).
        if ((box.provider ?? 'docker') !== 'docker') {
          const record = await loadBoxRecord(box.id);
          const sessions = await probeCloudSessions(record);
          // Registry order, so a newly-added agent is considered here without
          // an edit; matched on each agent's DECLARED session name rather than
          // assuming the tmux session is spelled like the agent id.
          for (const which of agentIds()) {
            if (sessions.has(resolveAgentSpec(which).sessionName)) {
              return buildCloudAttachTarget(record, which);
            }
          }
          return { kind: 'menu' };
        }
        // Docker: probe whichever agent session is live — priority
        // claude > codex > opencode. claude needs a fresh probe (not in
        // listBoxes()); codex / opencode were already live-probed by listBoxes().
        const claude = await claudeSessionInfo(box.container);
        if (claude.running) {
          return {
            kind: 'attach',
            command: 'docker',
            args: buildDashboardAttachArgv(box.container, claude.sessionName),
            mode: 'claude',
          };
        }
        if (box.codexSession?.running) {
          return {
            kind: 'attach',
            command: 'docker',
            args: buildDashboardAttachArgv(box.container, box.codexSession.sessionName),
            mode: 'codex',
          };
        }
        if (box.opencodeSession?.running) {
          return {
            kind: 'attach',
            command: 'docker',
            args: buildDashboardAttachArgv(box.container, box.opencodeSession.sessionName),
            mode: 'opencode',
          };
        }
        return { kind: 'menu' };
      };

      const findBox = async (boxId: string): Promise<ListedBox> => {
        const box = (await listBoxes()).find((b) => b.id === boxId);
        if (!box) throw new Error('box not found');
        if (box.state !== 'running') throw new Error(`box is ${box.state}`);
        return box;
      };

      // The cloud attach path needs the full BoxRecord (sandboxId, ssh control
      // socket path, etc.) — ListedBox is the enriched view used for the
      // sidebar and lifecycle ops only.
      const loadBoxRecord = async (boxId: string): Promise<BoxRecord> => {
        const rec = (await readState()).boxes.find((b) => b.id === boxId);
        if (!rec) throw new Error('box not found');
        return rec;
      };

      // Cloud equivalent of buildDashboardAttachArgv. Reuses the same
      // base64-launcher inner-command pattern as `agentbox claude/codex/
      // opencode` so positional args (wizard prompts) survive every quoting
      // layer. For `shell`, attach to/create the box's tracked `shell` tmux
      // session so the dashboard's shell pane is the same detachable session
      // `agentbox shell` sees from the CLI — matching the docker UX.
      const buildCloudAttachTarget = async (
        record: BoxRecord,
        which: AgentMode,
      ): Promise<RightTarget> => {
        const provider = await providerForBox(record);
        if (!provider.buildAttach) {
          throw new Error(`provider '${provider.name}' does not support interactive attach`);
        }
        const sessionName = which;
        const kind = which === 'shell' ? 'shell' : 'agent';
        // `bash -l` for shell — login shell so /etc/profile.d/agentbox.sh
        // exports AGENTBOX_BOX_* env. For agents, the base64 launcher
        // (extraArgs is always [] from the dashboard — no `--` passthrough).
        // A `forward` box's agent starts behind the LLM split proxy here too.
        const innerCommand =
          which === 'shell'
            ? 'bash -l'
            : buildCloudAttachInnerCommand(
                which,
                [],
                undefined,
                boxLlmProxyPreamble(record, which),
              );
        const spec = await provider.buildAttach(record, kind, {
          sessionName,
          command: innerCommand,
        });
        return {
          kind: 'attach',
          command: spec.argv[0]!,
          args: spec.argv.slice(1),
          ...(spec.env ? { env: spec.env } : {}),
          ...(spec.initialInput ? { initialInput: spec.initialInput } : {}),
          ...(spec.cleanup ? { cleanup: spec.cleanup } : {}),
          mode: which,
          ...(providerSupportsKeepAlive(record.provider) ? { keepAlive: true } : {}),
        };
      };

      const isCloudBox = (box: ListedBox): boolean => (box.provider ?? 'docker') !== 'docker';

      // Cloud equivalent of claudeSessionInfo / box.codexSession.running for
      // the docker path: probe the box over SSH for live tmux sessions, so
      // resolveTarget can land directly on the running agent's pane instead
      // of the menu. One round-trip per box selection; cheap once the
      // hetzner ControlMaster is warm.
      const probeCloudSessions = async (record: BoxRecord): Promise<Set<string>> => {
        try {
          const provider = await providerForBox(record);
          const r = await provider.exec(record, ['tmux', 'list-sessions', '-F', '#{session_name}']);
          if (r.exitCode !== 0) return new Set();
          return new Set(
            r.stdout
              .split('\n')
              .map((s) => s.trim())
              .filter((s) => s.length > 0),
          );
        } catch {
          return new Set();
        }
      };

      const startClaude = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'claude');
        }
        // A box created for another agent has no `claude` binary — install it
        // before trying to start a session, same as codex/opencode below.
        await ensureClaudeInstalled(box.container);
        // Idempotent + marker-gated: needed the first time a box that never ran
        // Claude starts one; a no-op afterwards. (No host ~/.claude re-sync —
        // already synced at `agentbox create`; == `claude start --no-sync-config`.)
        await rebuildPluginNativeDeps(box.container, {
          volume: box.claudeConfigVolume,
        });
        // Mirror the in-box OAuth credentials with the host backup.
        // Per account: a named box never gets the default login (Phase 3).
        await syncBoxClaudeCredentials(box, box.claudeConfigVolume ?? SHARED_CLAUDE_VOLUME);
        const claudeCfg = await loadEffectiveConfig(box.workspacePath);
        await ingestModelAuth(box, 'claude');
        await startClaudeSession({
          container: box.container,
          claudeArgs: applyRelaunchSkipPermissions(
            claudeRuntime,
            [],
            claudeCfg.effective,
            box,
            'claude',
          ),
          boxName: box.name,
          agentSettings: agentSettings(claudeCfg.effective, 'claude'),
        });
        const info = await claudeSessionInfo(box.container);
        // Attach only once the agent TUI has drawn — see waitForTmuxPaneContent.
        await waitForTmuxPaneContent(box.container, info.sessionName);
        return {
          kind: 'attach',
          command: 'docker',
          args: buildDashboardAttachArgv(box.container, info.sessionName),
          mode: 'claude',
        };
      };

      const startCodex = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'codex');
        }
        // Install codex if the box image lacks it (checkpoint predating Codex).
        await ensureCodexInstalled(box.container);
        if (box.codexConfigVolume) {
          await seedAgentDeclaredFiles('codex', box.codexConfigVolume, box.image);
        }
        const codexCfg = await loadEffectiveConfig(box.workspacePath);
        await ingestModelAuth(box, 'codex');
        await startCodexSession({
          container: box.container,
          codexArgs: applyRelaunchSkipPermissions(
            codexRuntime,
            [],
            codexCfg.effective,
            box,
            'codex',
          ),
        });
        await waitForTmuxPaneContent(box.container, DEFAULT_CODEX_SESSION);
        return {
          kind: 'attach',
          command: 'docker',
          args: buildDashboardAttachArgv(box.container, DEFAULT_CODEX_SESSION),
          mode: 'codex',
        };
      };

      const startOpencode = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'opencode');
        }
        await ensureOpencodeInstalled(box.container);
        await ingestModelAuth(box, 'opencode');
        await startOpencodeSession({ container: box.container, opencodeArgs: [] });
        await waitForTmuxPaneContent(box.container, DEFAULT_OPENCODE_SESSION);
        return {
          kind: 'attach',
          command: 'docker',
          args: buildDashboardAttachArgv(box.container, DEFAULT_OPENCODE_SESSION),
          mode: 'opencode',
        };
      };

      const startPi = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'pi');
        }
        await ensurePiInstalled(box.container);
        const piVolume = agentConfigVolume(box, 'pi');
        // Seeds Pi's activity extension, so a box built from a snapshot that
        // predates it still reports working/idle.
        if (piVolume) await seedAgentDeclaredFiles('pi', piVolume, box.image);
        // No `skipPermissions.apply`: Pi has no bypass flag (no prompts).
        await ingestModelAuth(box, 'pi');
        await startPiSession({ container: box.container, piArgs: [] });
        await waitForTmuxPaneContent(box.container, DEFAULT_PI_SESSION);
        return {
          kind: 'attach',
          command: 'docker',
          args: buildDashboardAttachArgv(box.container, DEFAULT_PI_SESSION),
          mode: 'pi',
        };
      };

      const startAntigravity = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'antigravity');
        }
        await ensureAntigravityInstalled(box.container);
        const agyCfg = await loadEffectiveConfig(box.workspacePath);
        await startAntigravitySession({
          container: box.container,
          agyArgs: applyRelaunchSkipPermissions(
            antigravityRuntime,
            [],
            agyCfg.effective,
            box,
            'antigravity',
          ),
        });
        await waitForTmuxPaneContent(box.container, DEFAULT_ANTIGRAVITY_SESSION);
        return {
          kind: 'attach',
          command: 'docker',
          args: buildDashboardAttachArgv(box.container, DEFAULT_ANTIGRAVITY_SESSION),
          mode: 'antigravity',
        };
      };

      const openShell = async (boxId: string): Promise<RightTarget> => {
        const box = await findBox(boxId);
        if (isCloudBox(box)) {
          return buildCloudAttachTarget(await loadBoxRecord(boxId), 'shell');
        }
        // Start-or-attach the box's tracked tmux `shell` session, so a shell
        // opened from the dashboard is the same detachable session the CLI
        // sees (`agentbox shell` / `agentbox shell ls`), not a throwaway exec.
        const info = await shellSessionInfo(box.container);
        if (!info.running) {
          await startShellSession({ container: box.container });
        }
        return {
          kind: 'attach',
          command: 'docker',
          args: buildShellSessionAttachArgv(box.container),
          mode: 'shell',
        };
      };

      // Non-interactive box creation from the "+ New box" entry: config
      // defaults only (no CLI overrides, no wizard, no setup-token prompt —
      // the TUI can't prompt). Mirrors the `agentbox <agent>` create block.
      const createNewBox = async (
        agent: AgentId | undefined,
        onProgress: (line: string) => void,
      ): Promise<{ boxId: string; attach?: RightTarget }> => {
        const cfg = await loadEffectiveConfig(project.root);
        const auth = await resolveClaudeAuth(process.env);
        // Dashboard create flow is docker-only — use the docker per-provider
        // default with the global fallback.
        const dockerDefault = resolveDefaultCheckpoint(cfg.effective, 'docker');
        const checkpointRef = dockerDefault.length > 0 ? dockerDefault : undefined;
        const result = await createBox({
          workspacePath: project.root,
          useSnapshot: cfg.effective.box.hostSnapshot ?? true,
          checkpointRef,
          image: resolveBoxImage(cfg.effective, 'docker'),
          // The box is built for the agent the pane was opened for; a later
          // switch installs the other agent on demand rather than pre-baking it.
          agents: agent ? [agent] : [],
          claudeConfig: { isolate: cfg.effective.box.isolateClaudeConfig },
          claudeEnv: auth.env,
          // Pass the agent's config so createBox mounts + syncs its volume
          // (codex/opencode mount on detection too, but this makes it explicit
          // and applies the `--isolate-*-config` preference).
          ...(agent === 'codex'
            ? { codexConfig: { isolate: cfg.effective.box.isolateCodexConfig } }
            : {}),
          ...(agent === 'opencode'
            ? { opencodeConfig: { isolate: cfg.effective.box.isolateOpencodeConfig } }
            : {}),
          // Through the GENERIC per-agent option rather than a named field:
          // `agentConfig` is what an agent outside the built-in three uses.
          ...(agent === 'pi'
            ? { agentConfig: { pi: { isolate: cfg.effective.box.isolatePiConfig } } }
            : {}),
          ...(agent === 'antigravity'
            ? {
                agentConfig: {
                  antigravity: { isolate: cfg.effective.box.isolateAntigravityConfig },
                },
              }
            : {}),
          withPlaywright:
            cfg.effective.box.withPlaywright || cfg.effective.browser.default !== 'agent-browser',
          withEnv: cfg.effective.box.withEnv,
          vnc: { enabled: cfg.effective.box.vnc },
          docker: { sharedCache: cfg.effective.box.dockerCacheShared },
          limits: resolveLimits(cfg.effective.box, {}),
          projectRoot: project.root,
          onLog: onProgress,
        });
        const ctr = result.record.container;
        if (!agent) return { boxId: result.record.id };
        if (agent === 'codex') {
          await ensureCodexInstalled(ctr, { onProgress });
          await ingestModelAuth(result.record, 'codex');
          await startCodexSession({
            container: ctr,
            codexArgs: codexRuntime.skipPermissions!.apply([], cfg.effective),
          });
          await recordCreateSkipPermissions(
            result.record.id,
            'codex',
            codexRuntime.skipPermissions!.apply([], cfg.effective),
          );
          // Attach only once the agent TUI has drawn — see waitForTmuxPaneContent.
          await waitForTmuxPaneContent(ctr, DEFAULT_CODEX_SESSION);
          return {
            boxId: result.record.id,
            attach: {
              kind: 'attach',
              command: 'docker',
              args: buildDashboardAttachArgv(ctr, DEFAULT_CODEX_SESSION),
              mode: 'codex',
            },
          };
        }
        if (agent === 'opencode') {
          await ensureOpencodeInstalled(ctr, { onProgress });
          await ingestModelAuth(result.record, 'opencode');
          await startOpencodeSession({ container: ctr, opencodeArgs: [] });
          await waitForTmuxPaneContent(ctr, DEFAULT_OPENCODE_SESSION);
          return {
            boxId: result.record.id,
            attach: {
              kind: 'attach',
              command: 'docker',
              args: buildDashboardAttachArgv(ctr, DEFAULT_OPENCODE_SESSION),
              mode: 'opencode',
            },
          };
        }
        if (agent === 'pi') {
          await ensurePiInstalled(ctr, { onProgress });
          await ingestModelAuth(result.record, 'pi');
          await startPiSession({ container: ctr, piArgs: [] });
          await waitForTmuxPaneContent(ctr, DEFAULT_PI_SESSION);
          return {
            boxId: result.record.id,
            attach: {
              kind: 'attach',
              command: 'docker',
              args: buildDashboardAttachArgv(ctr, DEFAULT_PI_SESSION),
              mode: 'pi',
            },
          };
        }
        if (agent === 'antigravity') {
          await ensureAntigravityInstalled(ctr, { onProgress });
          await startAntigravitySession({
            container: ctr,
            agyArgs: antigravityRuntime.skipPermissions!.apply([], cfg.effective),
          });
          await recordCreateSkipPermissions(
            result.record.id,
            'antigravity',
            antigravityRuntime.skipPermissions!.apply([], cfg.effective),
          );
          await waitForTmuxPaneContent(ctr, DEFAULT_ANTIGRAVITY_SESSION);
          return {
            boxId: result.record.id,
            attach: {
              kind: 'attach',
              command: 'docker',
              args: buildDashboardAttachArgv(ctr, DEFAULT_ANTIGRAVITY_SESSION),
              mode: 'antigravity',
            },
          };
        }
        await ensureClaudeInstalled(ctr);
        await rebuildPluginNativeDeps(ctr, { volume: result.record.claudeConfigVolume });
        await ingestModelAuth(result.record, 'claude');
        await startClaudeSession({
          container: ctr,
          claudeArgs: claudeRuntime.skipPermissions!.apply([], cfg.effective),
          boxName: result.record.name,
          agentSettings: agentSettings(cfg.effective, 'claude'),
        });
        await recordCreateSkipPermissions(
          result.record.id,
          'claude',
          claudeRuntime.skipPermissions!.apply([], cfg.effective),
        );
        const info = await claudeSessionInfo(ctr);
        await waitForTmuxPaneContent(ctr, info.sessionName);
        return {
          boxId: result.record.id,
          attach: {
            kind: 'attach',
            command: 'docker',
            args: buildDashboardAttachArgv(ctr, info.sessionName),
            mode: 'claude',
          },
        };
      };

      // Detached + stdio ignored: never blocks the dashboard loop and can't
      // write into the alt-screen. (`open` mirrors url.ts but not
      // spawnSync/inherit, which would corrupt the TUI.)
      const detach = (cmd: string, args: string[]): void => {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        // A missing opener (no xdg-open) is an async 'error' that would crash the TUI.
        child.on('error', () => {});
        child.unref();
      };

      const findEndpointUrl = async (
        boxId: string,
        kind: 'vnc' | 'web',
      ): Promise<{ name: string; url: string | null }> => {
        const box = (await listBoxes()).find((b) => b.id === boxId);
        if (!box) return { name: boxId, url: null };
        const ep = box.endpoints.endpoints.find((e) => e.kind === kind);
        return { name: box.name, url: ep && ep.reachable && ep.url ? ep.url : null };
      };

      // The box web-app URL plus whether a service actually declares `expose:`
      // (engine-independent: the `web` endpoint is only reachable+url'd when a
      // service is exposed and the host port is resolved). On OrbStack prefer
      // the stable <container>.orb.local domain (routes to :80; WebProxy
      // forwards to the exposed service) over the loopback port, which Docker
      // reallocates on every restart. Mirrors `agentbox url`. Other
      // engines have no `.local` DNS, so use the published loopback endpoint.
      const webTarget = (box: ListedBox): { url: string; exposed: boolean } => {
        const ep = box.endpoints.endpoints.find((e) => e.kind === 'web');
        const exposed = Boolean(ep && ep.reachable && ep.url);
        const url = box.endpoints.domainIsOrb
          ? `http://${box.endpoints.domain}`
          : exposed && ep?.url
            ? ep.url
            : `http://${box.endpoints.domain}`;
        return { url, exposed };
      };

      const openScreen = async (boxId: string): Promise<string> => {
        const { url } = await findEndpointUrl(boxId, 'vnc');
        if (!url) return 'VNC not available for this box';
        let exposedWebUrl: string | null = null;
        try {
          const box = await findBox(boxId);
          const web = webTarget(box);
          // A service agent's UI takes its token from the URL fragment, so both
          // browsers need the signed form or they open on its sign-in prompt.
          let webUrl = web.url;
          if (web.exposed) {
            const record = await loadBoxRecord(boxId);
            webUrl = await withServiceSignIn(await providerForBox(record), record, web.url);
            exposedWebUrl = webUrl;
          }
          // Show the app inside the VNC desktop on the same URL the host uses;
          // ensureBoxBrowser routes a Portless `.localhost` URL via the host proxy.
          const br = await ensureBoxBrowser(
            box.container,
            undefined,
            web.exposed ? webUrl : 'about:blank',
          );
          if (!br.up) return `VNC: in-box browser unavailable (${br.reason ?? 'box not running?'})`;
        } catch {
          // Best-effort — still open the viewer even if the box isn't running.
        }
        detach(hostOpenCommand(), [url]);
        if (exposedWebUrl) {
          detach(hostOpenCommand(), [exposedWebUrl]);
          return 'Opening VNC + web in browser…';
        }
        return 'Opening VNC in browser…';
      };

      const openUrl = async (boxId: string): Promise<string> => {
        const box = (await listBoxes()).find((b) => b.id === boxId);
        if (!box) return 'box not found';
        const { url } = webTarget(box);
        detach(hostOpenCommand(), [url]);
        return `Opening ${url.replace(/^https?:\/\//, '')}…`;
      };

      const openCode = async (boxId: string): Promise<string> => {
        const box = (await listBoxes()).find((b) => b.id === boxId);
        if (!box) return 'box not found';
        // Reuse the real `agentbox code` out-of-process (IDE detection,
        // code→cursor fallback) without its up-to-120s wait-ready blocking us.
        detach(process.execPath, [process.argv[1]!, 'code', box.name, '--no-wait']);
        return 'Launching VS Code / Cursor…';
      };

      // Lifecycle actions dispatch on provider: docker boxes go through the
      // sandbox-docker helpers (rich container/volume teardown for destroy,
      // etc.); cloud boxes go through `Provider.{pause,stop,start,resume,
      // destroy}(record)`. Mirrors the docker-vs-cloud split in `commands/
      // destroy.ts:46-75`.
      const resumeBox = async (boxId: string): Promise<void> => {
        const box = (await listBoxes()).find((b) => b.id === boxId);
        if (!box) throw new Error('box not found');
        if (isCloudBox(box)) {
          const record = await loadBoxRecord(boxId);
          const provider = await providerForBox(record);
          if (box.state === 'paused') await provider.resume(record);
          else await provider.start(record);
          // Cloud resume/start reboots the sandbox — the agent tmux session is
          // gone, so restore it (silent: the dashboard attaches to its pane).
          await restoreAgentSessions(record, provider);
          return;
        }
        if (box.state === 'paused') {
          // Docker unpause is a cgroup thaw — the agent session survives.
          await unpauseBox(box.id);
          return;
        }
        await startBox(box.id);
        // Docker stop→start killed the agent tmux session — restore it.
        const record = await loadBoxRecord(boxId);
        await restoreAgentSessions(record, await providerForBox(record));
      };

      const pauseBoxAction = async (boxId: string): Promise<void> => {
        const record = await loadBoxRecord(boxId);
        if ((record.provider ?? 'docker') !== 'docker') {
          const provider = await providerForBox(record);
          await provider.pause(record);
          return;
        }
        await pauseBox(boxId);
      };

      const stopBoxAction = async (boxId: string): Promise<void> => {
        const record = await loadBoxRecord(boxId);
        if ((record.provider ?? 'docker') !== 'docker') {
          const provider = await providerForBox(record);
          await provider.stop(record);
          return;
        }
        await stopBox(boxId);
      };

      const destroyBoxAction = async (boxId: string): Promise<string | void> => {
        const record = await loadBoxRecord(boxId);
        if ((record.provider ?? 'docker') === 'docker') {
          await destroyBox(boxId);
          return;
        }
        // Cloud: route through the hub that OWNS the box, not whichever the
        // current config names. `withOwningHub` tries the owner-first hub then
        // retries the OTHER distinct hub on `not_found` — so a box created against
        // a control box (or driven after a local config change) is torn down AND
        // reaped on the RIGHT hub instead of erroring `not_found` and leaving both
        // the sandbox and its registration behind. Same fix `agentbox destroy`
        // uses (with-hub.ts, Step 5); replaces the old inline `provider.destroy` +
        // `/remote/boxes` reap. The route does provider teardown + store/custody
        // reap server-side (one implementation, both modes).
        const outcome = await withOwningHub(record, (client) => client.destroy(record.id));
        if (outcome === undefined) {
          // A real hub error (conflict / auth / backend) was reported already;
          // keep the record — the sandbox may still be up.
          return `destroy failed for ${record.name}; run: agentbox destroy ${record.name}`;
        }
        if (outcome === 'not-found') {
          return `${record.name} was not found on any hub; run: agentbox destroy ${record.name} --force`;
        }
        // Some hub reaped it; drop this machine's adopted copy too (a no-op when
        // the hub is co-located). Best-effort.
        await removeBoxRecord(record.id).catch(() => {});
      };

      // Bring up the local hub (once, before the TUI owns the screen) so the
      // per-box prompt streams have a `/api/v1` to hit. This is the default hub
      // for boxes that answer here; a control-box row overrides it per box.
      let localHub = await resolveHubApiTarget(undefined, { preferLocal: true }).catch(() => null);
      // The `/api/v1` prompt stream is API-key-gated even on loopback, so a
      // keyless fallback URL would 401 every subscription. If the resolve above
      // hiccuped but a local hub is in fact running, read its token directly so
      // the fallback carries a valid key rather than silently failing.
      if (!localHub) {
        const st = await getHubStatus().catch(() => null);
        if (st?.running && st.token)
          localHub = { url: `http://127.0.0.1:${String(st.port)}`, apiKey: st.token };
      }

      const compositor = new Compositor(
        {
          ptySpawn,
          termCtor,
          // Default hub for the per-box SSE subscriptions: this host's own local
          // hub, whose `/api/v1` gate accepts the local hub token. The key is
          // present whenever the hub is running (resolved above, or read from
          // getHubStatus); only a genuinely-down local hub leaves it unset, and
          // then a LOCAL box's stream degrades visibly to "approvals unavailable"
          // while a control-box row still resolves its own remote key per box.
          hubBaseUrl: localHub?.url ?? `http://127.0.0.1:${String(relayPort())}`,
          hubApiKey: localHub?.apiKey,
          // ...but a box created against a control box keeps its approvals
          // there, so resolve per box and fall back to the above.
          //
          // Resolved from the MERGED listing, not local state: the sidebar now
          // includes rows that exist only on the control box, and those are
          // exactly the ones whose approvals are remote. Looking them up
          // locally would miss them and silently subscribe to loopback, so
          // their approval marker would never light until they were adopted.
          // Quiet: this runs while the TUI owns the screen, so it must not spawn
          // an autostart spinner (the local hub is already up, resolved above).
          hubSourceFor: async (boxId) => {
            const box = (await listDashboardBoxes()).find((b) => b.id === boxId);
            if (!box) return null;
            const source = await resolveBoxPromptSource(box, { quiet: true });
            if (!source) return null;
            return {
              baseUrl: source.baseUrl,
              apiKey: source.apiKey,
              // The CLI paths warn on stderr here; a TUI owns the screen, so
              // hand it to the compositor to show in the alert band instead.
              warning:
                source.unauthenticatedPlane !== undefined
                  ? `approvals live on ${source.unauthenticatedPlane} but no hub API key is available here`
                  : undefined,
            };
          },
          listCandidates,
          resolveTarget,
          startClaude,
          startCodex,
          startOpencode,
          startPi,
          startAntigravity,
          openShell,
          createNewBox,
          resumeBox,
          pauseBox: pauseBoxAction,
          stopBox: stopBoxAction,
          destroyBox: destroyBoxAction,
          openScreen,
          openCode,
          openUrl,
          openRawUrl: (url: string) => detach(hostOpenCommand(), [url]),
        },
        initialId,
      );
      await compositor.run();
      process.exit(0);
    } catch (err) {
      handleLifecycleError(err);
    }
  });
