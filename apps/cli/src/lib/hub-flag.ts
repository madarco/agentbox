/**
 * The global `--hub <name>` flag (docs/plans/multi-hub-plan.md, "One `--hub` for
 * every command"). Declared once on the root program and resolved once in a root
 * `preAction` hook, so no command file declares or reads it.
 *
 * The root has `enablePositionalOptions()` (required by `download env --dry-run`
 * and `shell exec`'s pass-through), and with it commander only parses a root
 * option BEFORE the subcommand. {@link hoistHubFlag} moves a `--hub` written
 * anywhere else to the front, so `agentbox ls --hub work` works too.
 */
import type { Command } from 'commander';

/** Commands that do the machine's own hub work and never follow a choice. */
const HUB_AGNOSTIC = new Set(['relay', 'herdr']);

interface CommandInternals {
  _passThroughOptions?: boolean;
  _allowUnknownOption?: boolean;
}

function subcommand(cmd: Command, name: string): Command | undefined {
  return cmd.commands.find((c) => c.name() === name || c.aliases().includes(name));
}

function declaresOwnHub(cmd: Command): boolean {
  return cmd.options.some((o) => o.long === '--hub');
}

function passesThrough(cmd: Command): boolean {
  const c = cmd as unknown as CommandInternals;
  return c._passThroughOptions === true || c._allowUnknownOption === true;
}

/**
 * Split `argv` (process.argv layout) into the root's `--hub <v>` / `--hub=<v>`
 * tokens and everything else. Left in `argv`: anything after `--`; a `--hub`
 * after the first operand of a command that passes options through (it belongs
 * to the command being run, as in `shell exec box grep --hub x`); a `--hub` of a
 * command that declares its own.
 */
export function splitHubFlag(
  argv: readonly string[],
  root: Command,
): { argv: string[]; hubArgs: string[] } {
  const head = argv.slice(0, 2);
  const args = argv.slice(2);
  const hoisted: string[] = [];
  const rest: string[] = [];
  let cmd = root;
  let operandSeen = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      rest.push(...args.slice(i));
      break;
    }
    const isHub = a === '--hub' || a.startsWith('--hub=');
    const ownedByCommand =
      (cmd !== root && declaresOwnHub(cmd)) || (operandSeen && passesThrough(cmd));
    if (isHub && !ownedByCommand) {
      if (a === '--hub') {
        const v = args[i + 1];
        hoisted.push('--hub', ...(v === undefined ? [] : [v]));
        i++;
      } else {
        hoisted.push(a);
      }
      continue;
    }
    if (!a.startsWith('-') && !operandSeen) {
      const sub = subcommand(cmd, a);
      if (sub) cmd = sub;
      else if (cmd !== root) operandSeen = true;
    }
    rest.push(a);
  }
  return { argv: [...head, ...rest], hubArgs: hoisted };
}

/** `argv` with the root's `--hub` tokens moved right after the script path. */
export function hoistHubFlag(argv: readonly string[], root: Command): string[] {
  const { argv: rest, hubArgs } = splitHubFlag(argv, root);
  return withHubArgs(rest, hubArgs);
}

export function withHubArgs(argv: readonly string[], hubArgs: readonly string[]): string[] {
  return [...argv.slice(0, 2), ...hubArgs, ...argv.slice(2)];
}

/**
 * Declare `--hub` on the root and resolve it before every action. A name from
 * the config that no longer exists falls back to the default with a warning, so
 * a stale `hub.active` never blocks every command; an unknown `--hub` is an error.
 */
export function installHubOption(root: Command): void {
  root.option(
    '--hub <name>',
    "the hub this command talks to: `local` or a name from `agentbox hub ls` (default: hub.default, hub.active, else this machine's control box)",
  );
  root.hook('preAction', async (_thisCommand, actionCommand) => {
    let top: Command = actionCommand;
    while (top.parent && top.parent !== root) top = top.parent;
    const flag = (root.opts() as { hub?: string }).hub;
    if (top.name().startsWith('_') || HUB_AGNOSTIC.has(top.name())) {
      if (flag) root.error(`--hub does not apply to \`agentbox ${top.name()}\``);
      return;
    }
    const { applyHubSelection, UnknownHubError } =
      await import('../control-plane/hub-selection.js');
    try {
      // A stale config name is skipped with a warning and the next choice is used.
      await applyHubSelection(flag, (err) =>
        process.stderr.write(`agentbox: ${err.message}; skipping it\n`),
      );
    } catch (err) {
      if (!(err instanceof UnknownHubError)) throw err;
      root.error(`error: ${err.message}`, { exitCode: 2 });
    }
  });
}
