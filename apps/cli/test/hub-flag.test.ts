import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { hoistHubFlag, splitHubFlag } from '../src/lib/hub-flag.js';

/** A tree shaped like the CLI's: positional root, a pass-through leaf, a leaf with its own --hub. */
function tree(): Command {
  const root = new Command('agentbox').enablePositionalOptions().option('--hub <name>');
  root.addCommand(new Command('ls').option('--json'));
  const shell = new Command('shell').enablePositionalOptions();
  shell.addCommand(new Command('exec').argument('[box]').argument('[cmd...]').passThroughOptions());
  root.addCommand(shell);
  const cp = new Command('checkpoint');
  cp.addCommand(new Command('rm').argument('<ref>').option('--hub'));
  root.addCommand(cp);
  return root;
}

const run = (...args: string[]) => hoistHubFlag(['node', 'agentbox', ...args], tree()).slice(2);

describe('hoistHubFlag', () => {
  it('moves --hub after a subcommand to the root', () => {
    expect(run('ls', '--hub', 'work', '--json')).toEqual(['--hub', 'work', 'ls', '--json']);
    expect(run('ls', '--hub=work')).toEqual(['--hub=work', 'ls']);
    expect(run('--hub', 'work', 'ls')).toEqual(['--hub', 'work', 'ls']);
  });

  it('leaves a --hub after -- alone', () => {
    expect(run('shell', 'exec', 'b', '--', 'grep', '--hub', 'x')).toEqual([
      'shell',
      'exec',
      'b',
      '--',
      'grep',
      '--hub',
      'x',
    ]);
  });

  it('leaves a --hub inside the passed-through command alone, hoists one before it', () => {
    expect(run('shell', 'exec', 'b', 'grep', '--hub', 'x')).toEqual([
      'shell',
      'exec',
      'b',
      'grep',
      '--hub',
      'x',
    ]);
    expect(run('shell', 'exec', '--hub', 'w', 'b', 'ls')).toEqual([
      '--hub',
      'w',
      'shell',
      'exec',
      'b',
      'ls',
    ]);
  });

  it("leaves a command's own --hub alone", () => {
    expect(run('checkpoint', 'rm', 'warm', '--hub')).toEqual(['checkpoint', 'rm', 'warm', '--hub']);
  });

  it('splits the hub tokens out for the provider prefix rewrite', () => {
    expect(splitHubFlag(['n', 'a', 'daytona', 'create', '--hub', 'w'], tree())).toEqual({
      argv: ['n', 'a', 'daytona', 'create'],
      hubArgs: ['--hub', 'w'],
    });
  });

  it('parses with commander once hoisted', async () => {
    const root = tree();
    let seen: string | undefined;
    root.hook('preAction', () => {
      seen = (root.opts() as { hub?: string }).hub;
    });
    root.commands.find((c) => c.name() === 'ls')!.action(() => {});
    await root.parseAsync(hoistHubFlag(['node', 'agentbox', 'ls', '--hub', 'work'], root));
    expect(seen).toBe('work');
  });
});
