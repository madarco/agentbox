// Suppress Docker CLI hints (the "What's next?" / promotional lines that
// appear after some docker subcommands). Affects every `docker …` we spawn
// because the var inherits via process.env. We use `??=` so a user who
// explicitly set DOCKER_CLI_HINTS in their shell still wins.
process.env.DOCKER_CLI_HINTS ??= 'false';

// Build-time CLI version stamps. The provider packages (sandbox-docker,
// sandbox-hetzner, sandbox-daytona) read these lazily — at prepare/create/
// checkpoint time, never at import — so the ESM-hoists-imports-first order
// is fine. Set via env so the provider packages don't need a compile-time
// dep on apps/cli's bundled-only version module.
import { AGENTBOX_COMMIT, AGENTBOX_VERSION } from './version.js';
process.env.AGENTBOX_CLI_VERSION = AGENTBOX_VERSION;
process.env.AGENTBOX_CLI_COMMIT = AGENTBOX_COMMIT;

// Stamp the staged `runtime/` root so externally-installed provider plugins can
// resolve the shared box-side assets (ctl.cjs + shims) from the RUNNING CLI via
// `@madarco/agentbox-provider-sdk`'s `resolveSharedRuntimeAsset`. Probe both bundle
// layouts (dist/index.js and dist/<chunk>.js) for the `_shared` marker.
import { existsSync as _existsSync } from 'node:fs';
import { dirname as _dirname, resolve as _resolve } from 'node:path';
import { fileURLToPath as _fileURLToPath } from 'node:url';
{
  const selfDir = _dirname(_fileURLToPath(import.meta.url));
  for (const cand of [
    _resolve(selfDir, '..', 'runtime'),
    _resolve(selfDir, '..', '..', 'runtime'),
  ]) {
    if (_existsSync(_resolve(cand, '_shared'))) {
      process.env.AGENTBOX_CLI_RUNTIME_DIR = cand;
      break;
    }
  }
}

import { Command } from 'commander';
import { registerAllAgentModules, registerInstalledAgentModules } from '@agentbox/agent-modules';
import { applyRelayPortAtStartup } from './relay-port-override.js';
import { ensureLauncherQuietly } from './lib/launcher.js';
import { applyHostReachEnvAtStartup } from './host-reach-env.js';
import { buildCompactHelp, buildGroupedHelp } from './help.js';
import { agentCommand } from './commands/agent.js';
import { appCommand } from './commands/app.js';
import { attachCommand } from './commands/attach.js';
import { agentCommands, hiddenAgentCommandIds } from './agents/commands.js';
import { benchLabEnabled } from '@agentbox/sandbox-core';
import { checkpointCommand } from './commands/checkpoint.js';
import { credentialsCommand } from './commands/credentials.js';
import { instructionsCommand } from './commands/instructions.js';
import { codeCommand } from './commands/code.js';
import { configCommand } from './commands/config.js';
import { cpCommand } from './commands/cp.js';
import { createCommand } from './commands/create.js';
import { dashboardCommand } from './commands/dashboard.js';
import { daytonaCommand } from '@agentbox/sandbox-daytona/cli';
import { dockerCommand } from './commands/docker.js';
import { hetznerCommand } from '@agentbox/sandbox-hetzner/cli';
import { vercelCommand } from '@agentbox/sandbox-vercel/cli';
import { e2bCommand } from '@agentbox/sandbox-e2b/cli';
import { digitaloceanCommand } from '@agentbox/sandbox-digitalocean/cli';
import { remoteDockerCommand } from '@agentbox/sandbox-remote-docker/cli';
import { remoteDockerShareSubcommands } from './commands/remote-docker-share-cmd.js';
import { setRemoteHostBaker, setRemoteHostSharer } from '@agentbox/sandbox-remote-docker';
import { assignCommand } from './commands/assign.js';
import { destroyCommand } from './commands/destroy.js';
import { downloadCommand } from './commands/download.js';
import { uploadCommand } from './commands/upload.js';
import { cloneCommand } from './commands/clone.js';
import { driveCommand } from './commands/drive.js';
import { forkCommand } from './commands/fork.js';
import { installCommand, runInstallWizard } from './commands/install.js';
import { pluginCommand } from './commands/plugin.js';
import { doctorCommand } from './commands/doctor.js';
import { toolsCommand } from './commands/tools.js';
import { skillsCommand } from './commands/skills.js';
import { perfCommand } from './commands/perf.js';
import { benchCommand } from './commands/bench.js';
import { sessionsCommand } from './commands/sessions.js';
import { usageCommand } from './commands/usage.js';
import { memoryCommand } from './commands/memory.js';
import { mcpCommand } from './commands/mcp.js';
import { isFirstRun } from './lib/first-run.js';
import { printCliError } from './lib/print-cli-error.js';
import { gitCommand } from './commands/git.js';
import { listCommand } from './commands/list.js';
import { logsCommand } from './commands/logs.js';
import { openCommand } from './commands/open.js';
import { pauseCommand } from './commands/pause.js';
import { inboundCommand } from './commands/inbound.js';
import { connectCommand } from './commands/connect.js';
import { prepareCommand } from './commands/prepare.js';
import { pruneCommand } from './commands/prune.js';
import { queueCommand } from './commands/queue.js';
import { workspaceCommand } from './commands/workspace.js';
import { projectCommand } from './commands/project.js';
import { tasksCommand } from './commands/tasks.js';
import { managerCommand } from './commands/manager.js';
import { relayCommand } from './commands/relay.js';
import { hubCommand } from './commands/hub.js';
import { runQueuedJobCommand } from './commands/_run-queued-job.js';
import { runQueuedPrepareCommand } from './commands/_run-queued-prepare.js';
import { claudeLoginWorkerCommand } from './commands/_claude-login-worker.js';
import { accountLoginWorkerCommand } from './commands/_account-login-worker.js';
import { postUpdateRefreshCommand } from './commands/_post-update-refresh.js';
import { runPostUpdateRefresh } from './lib/post-update-refresh.js';
import { readInstalledTrayVersion } from './commands/install-app.js';
import {
  maybeStartRemoteCheck,
  nudgeMessage,
  trayNudgeMessage,
  updateCheckEnabled,
} from './lib/update-check.js';
import { readUpdateState, writeUpdateState } from './lib/update-state.js';
import { confirm } from '@agentbox/cli-kit';
import { detectExecutionMethod } from './exec-method.js';
import { herdrCommand } from './commands/herdr.js';
import { recoverCommand } from './commands/recover.js';
import { screenCommand } from './commands/screen.js';
import { servicesCommand } from './commands/services.js';
import { shellCommand } from './commands/shell.js';
import { startCommand } from './commands/start.js';
import { statusCommand } from './commands/status.js';
import { stopCommand } from './commands/stop.js';
import { topCommand } from './commands/top.js';
import { unpauseCommand } from './commands/unpause.js';
import { updateCommand } from './commands/update.js';
import { urlCommand } from './commands/url.js';
import { waitCommand } from './commands/wait.js';
import { agentAliases, rewriteProviderPrefix, sugaredCommands } from './provider/argv-prefix.js';
import { installConfigWarningSink } from './lib/config-warnings.js';
import { guardDefaultSubcommands } from './lib/unknown-subcommand.js';
import { installHubOption, splitHubFlag, withHubArgs } from './lib/hub-flag.js';
import {
  setCredentialPublisher,
  setDockerCredentialRefresh,
  setHubDockerContext,
  setHubPortlessHooks,
} from '@agentbox/sandbox-core';
import {
  BUILD_CONTEXT_DIR,
  dockerCredentialRefresh,
  dockerHubPortlessHooks,
} from '@agentbox/sandbox-docker';

// Unknown config keys are non-fatal (a plugin's bundled parser may be older than
// the CLI that wrote them) — the host CLI is the one that tells the user.
installConfigWarningSink();

// A provider login writes the local `secrets.env` AND mirrors the credential to
// the hub (validate + persist on the hub's machine). Only the interactive setters
// publish — the headless `setCredentials` the hub itself drives does not, so this
// never loops back. Registered here (not in the provider packages) because the
// hub client + target resolution live in the CLI; the inner import stays lazy to
// avoid the hub.ts <-> control-plane.ts module cycle at load.
setCredentialPublisher(async (providerId, fields) => {
  const { publishProviderCredentials } = await import('./control-plane/publish-credentials.js');
  await publishProviderCredentials(providerId, fields);
});

// Same seam for remote-docker hosts: registering one locally tells a control box
// nothing (it cannot resolve this machine's ~/.ssh/config), so `remote-docker
// add` and the install wizard hand it over. Installed here because it needs the
// hub client; lazy inner import for the same module-cycle reason.
setRemoteHostSharer(async (alias) => {
  const { shareAfterAdd } = await import('./control-plane/remote-docker-share.js');
  await shareAfterAdd(alias);
});

// And its bake: `remote-docker add` must not build the image inline, or a host
// the control box was just given would still be baked from this laptop.
// `runPrepare` owns the local-hub-vs-control-box choice and drives the hub's
// `/hosts/:alias/bake` route, so `add`, `agentbox prepare` and the install
// wizard all bake in the same place.
setRemoteHostBaker(async (alias) => {
  const { runPrepare } = await import('./commands/prepare.js');
  await runPrepare(`docker:${alias}`, { yes: true, suppressStatus: true });
});

// The hub lifecycle lives in `@agentbox/sandbox-core` (Step 12) so a docker-free
// host can start / probe the hub without importing docker machinery. The two
// docker-side niceties it still wants — the Portless friendly URL and the docker
// build context — are supplied here through the hub seam. On a host without the
// docker package these stay unset and the hub just uses its loopback URL.
setHubPortlessHooks(dockerHubPortlessHooks);
setHubDockerContext(BUILD_CONTEXT_DIR);

// Cloud creates refresh the host agent-credential backups from the docker shared
// volumes before seeding (Step 12): the docker `docker run` lives here, behind the
// `@agentbox/sandbox-core` seam, so the cloud package never imports docker.
setDockerCredentialRefresh(dockerCredentialRefresh);

// Wire in every agent's behavior before anything can create or inspect a box.
// `sandbox-docker` receives agents rather than importing them, so an app that
// skips this gets `requireAgentSyncModule`'s throw at create time — which is why
// it is one call here rather than a registration scattered per command.
registerAllAgentModules();
// Installed agents load separately: their entry is a VARIABLE `import()`, so it
// is async. Awaited at the top level rather than per command — a create must
// not be the first thing to discover the module is missing. When nothing is
// installed (the normal case) this reads one absent file and returns.
const installedAgents = await registerInstalledAgentModules();
for (const f of installedAgents.failed) {
  // Reported, never fatal: a broken plugin must not take down every command.
  process.stderr.write(`agentbox: agent package "${f.packageName}" not loaded — ${f.reason}\n`);
}

const program = new Command();

program
  .name('agentbox')
  .description('Launch coding agents in isolated sandboxes')
  .version(AGENTBOX_VERSION);

// Required so `agentbox download env --dry-run` binds --dry-run to the `env`
// subcommand rather than the parent `download` (both define it). Positional
// options must be enabled on every ancestor in the chain.
program.enablePositionalOptions();
// `--hub <name>` for every command, declared once here (see lib/hub-flag.ts).
installHubOption(program);

program.addCommand(createCommand);
// Every agent's command, from the one table. Registration order does not affect
// help — `buildGroupedHelp` groups by explicit name lists — so a new agent shows
// up here without an edit.
// A hidden agent's command is registered but kept out of `--help`, matching the
// `hidden` flag on its registry row — it is a canary, not a supported agent.
const hiddenAgents = hiddenAgentCommandIds();
for (const cmd of agentCommands()) {
  program.addCommand(cmd, hiddenAgents.has(cmd.name()) ? { hidden: true } : {});
}
program.addCommand(forkCommand);
program.addCommand(gitCommand);
program.addCommand(codeCommand);
program.addCommand(shellCommand);
program.addCommand(attachCommand);
program.addCommand(listCommand);
program.addCommand(openCommand);
program.addCommand(urlCommand);
program.addCommand(screenCommand);
program.addCommand(downloadCommand);
program.addCommand(uploadCommand);
program.addCommand(cloneCommand);
program.addCommand(cpCommand);
program.addCommand(statusCommand);
program.addCommand(servicesCommand);
program.addCommand(topCommand);
program.addCommand(dashboardCommand);
program.addCommand(driveCommand);
program.addCommand(agentCommand);
program.addCommand(waitCommand);
program.addCommand(logsCommand);
program.addCommand(pauseCommand);
program.addCommand(unpauseCommand);
program.addCommand(inboundCommand);
program.addCommand(connectCommand);
program.addCommand(stopCommand);
program.addCommand(startCommand);
program.addCommand(recoverCommand);
program.addCommand(destroyCommand);
program.addCommand(assignCommand);
program.addCommand(prepareCommand);
program.addCommand(pruneCommand);
program.addCommand(checkpointCommand);
// Hidden: spawned by the relay's credential fan-out (also a manual recovery tool).
program.addCommand(credentialsCommand);
program.addCommand(instructionsCommand);
program.addCommand(configCommand);
program.addCommand(queueCommand);
program.addCommand(workspaceCommand);
program.addCommand(projectCommand);
program.addCommand(tasksCommand);
program.addCommand(managerCommand);
program.addCommand(relayCommand);
program.addCommand(hubCommand);
// Internal worker spawned by the relay's queue scheduler. Hidden from
// `--help` (it shows nothing user-facing — see _run-queued-job.ts).
program.addCommand(runQueuedJobCommand, { hidden: true });
// Internal worker that bakes a provider base image for a `kind: 'prepare'` queue
// job (hub-driven), streaming progress to the job log. Hidden.
program.addCommand(runQueuedPrepareCommand, { hidden: true });
// Internal worker that drives `claude auth login` under a pty for the headless
// (non-TTY / --headless) login flow. Hidden — see _claude-login-worker.ts.
program.addCommand(claudeLoginWorkerCommand, { hidden: true });
program.addCommand(accountLoginWorkerCommand, { hidden: true });
// Post-update worker: run by the freshly-installed binary after `self-update`.
program.addCommand(postUpdateRefreshCommand, { hidden: true });
// Internal entry points invoked by the Herdr plugin (`agentbox install herdr`).
program.addCommand(herdrCommand, { hidden: true });
program.addCommand(daytonaCommand);
program.addCommand(hetznerCommand);
program.addCommand(vercelCommand);
program.addCommand(e2bCommand);
program.addCommand(digitaloceanCommand);
// The provider package owns the local registry commands; `share`/`unshare` need
// the hub client, which lives here — so the CLI folds them into the same group.
for (const sub of remoteDockerShareSubcommands) remoteDockerCommand.addCommand(sub);
program.addCommand(remoteDockerCommand);
program.addCommand(dockerCommand);
program.addCommand(updateCommand);
program.addCommand(installCommand);
program.addCommand(appCommand);
program.addCommand(pluginCommand);
program.addCommand(doctorCommand);
program.addCommand(toolsCommand);
program.addCommand(skillsCommand);
program.addCommand(perfCommand);
// Owner-only (docs/bench-lab-plan.md): hidden unless AGENTBOX_BENCH_LAB=1.
program.addCommand(benchCommand, { hidden: !benchLabEnabled() });
program.addCommand(sessionsCommand);
program.addCommand(usageCommand);
program.addCommand(memoryCommand);
program.addCommand(mcpCommand);

program.configureHelp({ visibleCommands: () => [] });
program.addHelpText('after', () => '\n' + buildCompactHelp(program));

// The default `--help` shows only the core workflow (buildCompactHelp);
// the full grouped list is `agentbox help`. commander's built-in help command
// would render the compact view, so replace it with our own (hidden — the
// compact footer references it, no need to list it too).
program.helpCommand(false);
program.addCommand(
  new Command('help')
    .description('List every command, grouped; `help <command>` for one command')
    .argument('[command]', 'command to show help for')
    .action((name: string | undefined) => {
      if (name) {
        const sub = program.commands.find((c) => c.name() === name || c.aliases().includes(name));
        if (!sub) program.error(`unknown command '${name}'`);
        sub!.help();
      }
      // helpInformation() yields the usage/options header without the
      // addHelpText blocks, so the compact view isn't duplicated here.
      process.stdout.write(program.helpInformation() + '\n' + buildGroupedHelp(program) + '\n');
    }),
  { hidden: true },
);

// Last, so it covers every group registered above: an unrecognised subcommand
// on a group with a default (`agentbox e2b bogus`, `agentbox hub bogus`) errors
// instead of silently running that default.
guardDefaultSubcommands(program);

// Must run before anything can touch the relay/hub: it pins the port every
// probe, spawn and box-facing URL resolves through.
const relayPortWarning = await applyRelayPortAtStartup();
if (relayPortWarning !== null) process.stderr.write(`agentbox: ${relayPortWarning}\n`);
// Same reason and same timing: any command may spawn the relay, and it can only
// serve this machine's side of a control box's `cp` if it inherits both values.
await applyHostReachEnvAtStartup();

// `--hub` comes out first so the provider prefix still sees `<provider> <subcmd>`
// at the front (`agentbox --hub work daytona create`) and the first-run and
// update gates still see the command name; it goes back on the root to parse.
const hubSplit = splitHubFlag(process.argv, program);
const argv = rewriteProviderPrefix(hubSplit.argv);

// First-run auto-trigger: if the user has never completed `agentbox install`,
// drop them through the wizard before running their actual command, then
// fall through. Skipped for the wizard / doctor themselves, for help/version,
// for internal/background workers, and any non-TTY invocation (CI must not
// hang on a prompt — they get the existing per-provider credential errors).
const FIRST_RUN_EXEMPT = new Set([
  'install',
  'doctor',
  'help',
  'relay',
  'hub',
  'app',
  '_run-queued-job',
  '_run-queued-prepare',
  '_claude-login-worker',
  '_post-update-refresh',
  'drive',
  'screen',
]);

// Commands that START or ATTACH to work. An update prompt here lands in the middle
// of what you actually came to do — you asked for a box, not a maintenance chore —
// so the post-update refresh never interrupts them. It asks on the next quiet
// command instead (`list`, `config`, …), and both updates are always reported by
// the passive one-line nudge, which never blocks.
const UPDATE_PROMPT_EXEMPT = new Set([
  // `create` and every agent command, short names included — derived, so a new
  // agent is exempt from day one rather than getting an update prompt in the
  // middle of its first launch.
  ...sugaredCommands(),
  ...agentAliases(),
  'shell',
  'sh',
  'attach',
  'exec',
  'run',
  'open',
  'fork',
  'url',
  'connect',
]);

/** True when an update prompt would interrupt the command the user actually ran. */
function isUpdatePromptEligible(args: readonly string[]): boolean {
  if (!isFirstRunHookEligible(args)) return false;
  const cmd = args[2];
  if (typeof cmd !== 'string') return false;
  return !UPDATE_PROMPT_EXEMPT.has(cmd) && cmd !== 'self-update';
}

function isFirstRunHookEligible(args: readonly string[]): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rest = args.slice(2);
  if (rest.length === 0) return false;
  for (const a of rest) {
    if (a === '--help' || a === '-h' || a === '--version' || a === '-V') return false;
  }
  const first = rest[0];
  if (typeof first !== 'string' || first.startsWith('-')) return false;
  if (FIRST_RUN_EXEMPT.has(first)) return false;
  return true;
}

if (isFirstRun() && isFirstRunHookEligible(argv)) {
  try {
    await runInstallWizard({ fromAutoTrigger: true });
  } catch (err) {
    process.stderr.write(
      `install wizard failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

// Version-change hook: the user updated the package themselves (npm update -g)
// — offer the post-update refresh the `self-update` command would have run.
// Same interactivity gate as the first-run wizard, plus `self-update` itself
// (it refreshes anyway). Dev builds (0.0.0-dev) never take part. A mismatched
// stamp is only rewritten on refresh-completed or explicit decline — a non-TTY
// invocation under the new binary must not swallow the next TTY prompt.
let versionPromptShown = false;
if (AGENTBOX_VERSION !== '0.0.0-dev') {
  const state = readUpdateState();
  if (state.lastRunVersion === undefined) {
    // Baseline for installs that predate the stamp: written on any invocation,
    // silently — we can't know the previous version, so never prompt.
    writeUpdateState({ lastRunVersion: AGENTBOX_VERSION });
  } else if (state.lastRunVersion !== AGENTBOX_VERSION && isUpdatePromptEligible(argv)) {
    versionPromptShown = true;
    try {
      const yes = await confirm({
        // Say what this actually does. "download new version now?" read as "there
        // is another version waiting" — confusing right after the user installed
        // this one on purpose, and wrong: nothing downloads here except the
        // menu-bar app, and only when its published build differs.
        message: `agentbox was updated (${state.lastRunVersion} → ${AGENTBOX_VERSION}) — refresh skills, re-check the box image, reload the relay and the menu-bar app?`,
        initialValue: true,
      });
      if (yes) {
        // Plugins are deliberately NOT refreshed here: this confirm's wording
        // promises skills/image/relay/app, and a provider-plugin refresh runs
        // `npm i -g`, which must not happen mid-arbitrary-command behind a
        // prompt that never mentioned it. `self-update` and `plugin update` are
        // the explicit paths. Unifying the two refresh entry points is a
        // separate change.
        await runPostUpdateRefresh({ skipPlugins: true });
      } else {
        writeUpdateState({ lastRunVersion: AGENTBOX_VERSION });
      }
    } catch (err) {
      process.stderr.write(
        `post-update refresh failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
  // A stale menu-bar app is NOT prompted for. It ships on its own cadence, so it
  // would interrupt whatever you were doing, on a command that has nothing to do
  // with it, to ask about something you can act on any time. It's reported as a
  // one-line nudge after the command instead (see `nudgeMessage`).
}

// Keep ~/.agentbox/bin/agentbox pointing at this install and this Node: a no-op
// unless it is an npm global install whose launcher target changed (another
// Node, a reinstall). One small file read on every run.
ensureLauncherQuietly();

// Daily update check: no-op while the cached result is < 24h old (zero
// network on normal CLI calls); otherwise one background npm-registry +
// tray-sidecar probe, un-awaited and never on the command's critical path.
if (isFirstRunHookEligible(argv)) {
  maybeStartRemoteCheck();
}

program.parseAsync(withHubArgs(argv, hubSplit.hubArgs)).then(
  async () => {
    // "Newer version available" nudges — printed from the cache only, after the
    // command finished, on interactive runs of an installed build. Both the CLI
    // and the menu-bar app report here; neither ever blocks.
    //
    // Gated on the same exempt list as the prompt: a box-flow command
    // (`create` / `claude` / …) says nothing about updates at all. You asked for
    // a box, and trailing maintenance chatter on the way out is still noise.
    if (versionPromptShown || !isUpdatePromptEligible(argv)) return;
    const state = readUpdateState();
    const lines = [
      nudgeMessage(
        state,
        detectExecutionMethod({
          userAgent: process.env.npm_config_user_agent,
          argv1: process.argv[1],
        }),
      ),
      trayNudgeMessage(state, await readInstalledTrayVersion()),
    ].filter((l): l is string => l !== null);
    if (lines.length > 0 && (await updateCheckEnabled())) {
      process.stderr.write(`\n${lines.join('\n')}\n`);
    }
  },
  (err: unknown) => {
    printCliError(err, process.stderr);
    process.exit(1);
  },
);
