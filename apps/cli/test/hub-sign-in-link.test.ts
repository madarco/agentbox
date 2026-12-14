import { describe, expect, it } from 'vitest';
import type { Command } from 'commander';
import { controlPlaneSubcommands, deployHubConfig } from '../src/commands/control-plane.js';
import { hubDeviceSubcommands, signInLinkUrl } from '../src/commands/hub-devices.js';

// `hub.signInLinks` reaches a control box only through these flags, and only
// when one was passed: an update without them must leave the box's value alone.

function sub(list: readonly Command[], ...path: string[]): Command {
  let cmds = list;
  let found: Command | undefined;
  for (const name of path) {
    found = cmds.find((c) => c.name() === name);
    if (!found) throw new Error(`no ${name}`);
    cmds = found.commands;
  }
  return found!;
}

/** Parse only the options, from a clean slate (the command objects are shared). */
function flags(cmd: Command, argv: string[]): { signInLinks?: boolean } {
  for (const o of cmd.options) cmd.setOptionValue(o.attributeName(), undefined);
  cmd.parseOptions(argv);
  return cmd.opts() as { signInLinks?: boolean };
}

describe('--sign-in-links on hub deploy and hub update', () => {
  for (const path of [['update'], ['deploy', 'hetzner'], ['deploy', 'digitalocean']]) {
    it(`hub ${path.join(' ')}: on, off, or untouched`, () => {
      const cmd = sub(controlPlaneSubcommands, ...path);
      const now = new Date('2026-01-02T03:04:05.000Z');
      expect(deployHubConfig(flags(cmd, ['--sign-in-links']), now)).toEqual({
        'hub.signInLinks': true,
        'hub.signInLinksSince': now.toISOString(),
      });
      expect(deployHubConfig(flags(cmd, ['--no-sign-in-links']), now)).toEqual({
        'hub.signInLinks': false,
        'hub.signInLinksSince': now.toISOString(),
      });
      expect(deployHubConfig(flags(cmd, []))).toBeUndefined();
    });
  }
});

describe('hub sign-in-link', () => {
  it('is a hub subcommand taking the member', () => {
    const cmd = sub(hubDeviceSubcommands, 'sign-in-link');
    expect(cmd.registeredArguments.map((a) => a.name())).toEqual(['user']);
    expect(cmd.options.map((o) => o.long)).toEqual(['--ttl', '--redirect', '--json']);
  });

  it("prints the hub's own link when it knows its address, else joins this target's", () => {
    const path = '/api/auth/sign-in-link?token=abc';
    expect(signInLinkUrl('http://127.0.0.1:8787/', { path })).toBe(
      'http://127.0.0.1:8787/api/auth/sign-in-link?token=abc',
    );
    expect(
      signInLinkUrl('http://127.0.0.1:8787', { path, url: `https://hub.example.com${path}` }),
    ).toBe(`https://hub.example.com${path}`);
  });
});
