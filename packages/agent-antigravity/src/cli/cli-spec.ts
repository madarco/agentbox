/**
 * `agentbox antigravity` as a DESCRIPTOR. The commander tree is built by
 * `buildAgentCommand` in the CLI.
 */
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import type { AgentCliSpec } from '@agentbox/cli-kit';
import { readDockerTakeoverUrl } from '../remote-control.js';
import { antigravityRuntime, REMOTE_CONTROL_FLAG } from './runtime.js';

const STUB_HELP = 'session teleport (not yet supported for Antigravity; emits a friendly error)';

export const antigravityCliSpec: Omit<AgentCliSpec, 'attachWrapped'> = {
  id: 'antigravity',
  spec: resolveAgentSpec('antigravity'),
  productName: 'Antigravity',
  shortName: 'Antigravity',
  runtime: antigravityRuntime,
  // `agy -i "<prompt>"` runs the prompt and stays interactive.
  acceptsSeedPrompt: true,
  signInOfferTiming: 'before-create',
  text: {
    description:
      "Create a sandboxed box and launch Google's Antigravity CLI (agy) in a detachable tmux session",
    isolateVolumeLabel: 'Antigravity',
    syncConfigLabel: 'Antigravity config',
    argsExample: '--model gemini-3-pro',
    resumeIdWord: 'id',
    continueHelp: STUB_HELP,
    resumeHelp: STUB_HELP,
    startContinueHelp: STUB_HELP,
    startResumeHelp: STUB_HELP,
    attachDescription:
      'Attach to an Antigravity tmux session in a box, starting one if none is running (auto-unpause/start; never re-syncs config — use `antigravity start` for that)',
    startDescription:
      'Start an Antigravity tmux session in an already-existing box (auto-unpause/start). A box that does not have the agent yet, such as one made with `agentbox create`, gets it installed with your login first. If a session is already running, just attach.',
    loginDescription:
      "Sign in to Antigravity for use in sandboxes. Runs `agy login --no-browser` in a throwaway container against the shared config volume: open the printed Google URL, paste the code back (agy waits 5 minutes). The first time, agy then shows Google's first-run screens, terms included; finish them and quit with /exit. The login is reused by every later box.",
    loginArgsHelp: 'extra args forwarded to `agy login`; place after `--`',
    loginInteractiveHelp: 'attach your terminal to the sign-in (the only way agy signs in)',
    resumeWithPromptError: '-i / --initial-prompt cannot be combined with -c / --resume.',
    hubIncompatibleReason:
      '--via-hub is ignored for --resume runs (they teleport host state at create time); building this box locally.',
    resumeIntoRunningError: (boxName) =>
      `cannot resume into ${boxName}: an Antigravity session is already running. Kill it first or use \`agentbox antigravity attach\`.`,
  },
  hooks: {
    // `--remote-control` maps to `antigravity.remoteControl` for this run
    // (`antigravityRuntime.cliOverrides`).
    async afterDetachedStart(box, { sessionName, args, progress }) {
      if (!args.includes(REMOTE_CONTROL_FLAG)) return;
      progress("Waiting for agy's Remote Control link (up to 30 s)...");
      const url = await readDockerTakeoverUrl(box.container, sessionName);
      return url
        ? [`Remote Control: take this session over at ${url}`]
        : [
            `Remote Control is on, but agy has not shown its takeover URL yet. Read it with: agentbox drive snapshot ${box.name}`,
          ];
    },
    extendCommand(cmd, subcommands) {
      for (const c of [cmd, subcommands.start, subcommands.attach]) {
        c.option(
          '--remote-control',
          'launch agy with --remote-control when this command starts the session, so it can be taken over from antigravity.google.com (or set antigravity.remoteControl); a box created with it keeps it on every restart',
        );
        c.option(
          '--no-remote-control',
          'launch agy without --remote-control this time, even when the box was created with it or antigravity.remoteControl is set',
        );
      }
    },
  },
};
