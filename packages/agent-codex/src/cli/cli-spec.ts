/**
 * `agentbox codex` as a DESCRIPTOR, not a commander tree.
 *
 * The tree is built by `buildAgentCommand` in the CLI, which stays there
 * deliberately: its closure is the whole create/attach pipeline. What lives
 * here is the part that is genuinely Codex's — the wording that is not just
 * "codex" substituted into a shared sentence, plus the runtime it binds.
 */
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import type { AgentCliSpec } from '@agentbox/cli-kit';
import { codexRuntime } from './runtime.js';

export const codexCliSpec: Omit<AgentCliSpec, 'attachWrapped'> = {
  id: 'codex',
  spec: resolveAgentSpec('codex'),
  productName: 'OpenAI Codex',
  shortName: 'Codex',
  runtime: codexRuntime,
  acceptsSeedPrompt: true,
  signInOfferTiming: 'before-create',
  text: {
    description: 'Create a sandboxed box and launch OpenAI Codex in a detachable tmux session',
    isolateVolumeLabel: '~/.codex',
    syncConfigLabel: '~/.codex',
    argsExample: '-m gpt-5.4',
    resumeIdWord: 'uuid',
    continueHelp:
      'teleport the most recent host Codex session for this cwd into the box and resume from it',
    resumeHelp: 'teleport the specified host Codex session uuid into the box and resume from it',
    startContinueHelp:
      'teleport the most recent host Codex session for this cwd into the box and resume',
    startResumeHelp: 'teleport the specified host Codex session uuid into the box and resume',
    attachDescription:
      'Attach to a Codex tmux session in a box, starting one if none is running (auto-unpause/start; never re-syncs ~/.codex — use `codex start` for that)',
    startDescription:
      'Start a Codex tmux session in an already-existing box (auto-unpause/start). A box that does not have the agent yet, such as one made with `agentbox create`, gets it installed with your login first. If a session is already running, just attach.',
    loginDescription:
      'Sign in to Codex for use in sandboxes. Runs `codex login` in a throwaway container against the shared codex-config volume (default: --device-auth; pass e.g. `-- --api-key`). Usable before the first `agentbox codex`.',
    loginArgsHelp:
      'extra args forwarded to `codex login` (default: --device-auth); place after `--`, e.g. `agentbox codex login -- --api-key`',
    loginInteractiveHelp:
      "attach your terminal to codex's own login TUI (legacy passthrough; needs an interactive terminal)",
    resumeWithPromptError: '-i / --initial-prompt cannot be combined with -c / --resume.',
    hubIncompatibleReason:
      '--via-hub is ignored for --resume runs (they teleport host state at create time); building this box locally.',
    resumeIntoRunningError: (boxName) =>
      `cannot resume into ${boxName}: a Codex session is already running. Kill it first or use \`agentbox codex attach\`.`,
  },
};
