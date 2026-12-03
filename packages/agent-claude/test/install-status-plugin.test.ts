import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  installStatusPlugin,
  marketplaceMatches,
  statusMarketplaceSource,
} from '../src/install-status-plugin.js';

function checkout(withMarketplace: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'abx-status-'));
  if (withMarketplace) {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), '{}');
  }
  return root;
}

/** A fake `claude` CLI: answers the two list calls, records every call. */
function fakeClaude(state: {
  installed?: Array<{ id: string; enabled: boolean }>;
  marketplaces?: Array<Record<string, string>>;
  fail?: string;
  missing?: boolean;
}) {
  const calls: string[] = [];
  const run = (args: readonly string[]) => {
    const cmd = args.join(' ');
    calls.push(cmd);
    if (state.missing) return { status: null, stdout: '', stderr: '' };
    if (cmd === 'plugin list --json')
      return { status: 0, stdout: JSON.stringify(state.installed ?? []), stderr: '' };
    if (cmd === 'plugin marketplace list --json')
      return { status: 0, stdout: JSON.stringify(state.marketplaces ?? []), stderr: '' };
    if (state.fail && cmd.startsWith(state.fail))
      return { status: 1, stdout: JSON.stringify({ message: 'nope: refused\nmore' }), stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

const mutating = (calls: string[]) =>
  calls.filter((c) => !c.endsWith('list --json') && c !== '--version');

describe('agentbox-status marketplace source', () => {
  it('uses the checkout only when it carries the Claude marketplace file', () => {
    const root = checkout(true);
    expect(statusMarketplaceSource({ resolveDevRepoRoot: () => root })).toEqual({
      source: root,
      devRoot: root,
    });
    const bare = checkout(false);
    expect(statusMarketplaceSource({ resolveDevRepoRoot: () => bare }).source).toBe(
      'madarco/agentbox',
    );
    expect(statusMarketplaceSource({ noDev: true, resolveDevRepoRoot: () => root }).devRoot).toBe(
      null,
    );
  });

  it('matches a directory marketplace by path and a GitHub one by repo', () => {
    expect(marketplaceMatches({ source: 'directory', path: '/r' }, '/r')).toBe(true);
    expect(marketplaceMatches({ source: 'directory', path: '/other' }, '/r')).toBe(false);
    expect(marketplaceMatches({ source: 'github', repo: 'madarco/agentbox' }, null)).toBe(true);
    expect(marketplaceMatches({ source: 'directory', path: '/r' }, null)).toBe(false);
  });
});

describe('installStatusPlugin', () => {
  it('skips cleanly without the claude CLI', async () => {
    const { run, calls } = fakeClaude({ missing: true });
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => null });
    expect(r.ran).toBe(false);
    expect(calls).toEqual(['--version']);
  });

  it('adds the marketplace and installs at user scope', async () => {
    const root = checkout(true);
    const { run, calls } = fakeClaude({});
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => root });
    expect(r.outcome).toBe('installed');
    expect(mutating(calls)).toEqual([
      `plugin marketplace add ${root} --json`,
      'plugin install agentbox-status@agentbox --scope user --json',
    ]);
  });

  it('leaves an up-to-date install alone', async () => {
    const root = checkout(true);
    const { run, calls } = fakeClaude({
      installed: [{ id: 'agentbox-status@agentbox', enabled: true }],
      marketplaces: [{ name: 'agentbox', source: 'directory', path: root }],
    });
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => root });
    expect(r.outcome).toBe('already');
    expect(mutating(calls)).toEqual([]);
  });

  it('never touches a plugin the person disabled, even on a source change', async () => {
    const { run, calls } = fakeClaude({
      installed: [{ id: 'agentbox-status@agentbox', enabled: false }],
      marketplaces: [{ name: 'agentbox', source: 'directory', path: '/old/checkout' }],
    });
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => null });
    expect(r.outcome).toBe('user-disabled');
    expect(mutating(calls)).toEqual([]);
  });

  it('swaps a stale marketplace for the wanted one and reinstalls', async () => {
    const { run, calls } = fakeClaude({
      installed: [{ id: 'agentbox-status@agentbox', enabled: true }],
      marketplaces: [{ name: 'agentbox', source: 'directory', path: '/old/checkout' }],
    });
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => null });
    expect(r.outcome).toBe('installed');
    expect(mutating(calls)).toEqual([
      'plugin marketplace remove agentbox --json',
      'plugin marketplace add madarco/agentbox --json',
      'plugin install agentbox-status@agentbox --scope user --json',
    ]);
  });

  it('reports the CLI refusal as its first line', async () => {
    const { run } = fakeClaude({ fail: 'plugin marketplace add' });
    const r = await installStatusPlugin({ run, resolveDevRepoRoot: () => null });
    expect(r).toMatchObject({ outcome: 'failed', detail: 'nope: refused' });
  });

  it('a dry run changes nothing', async () => {
    const { run, calls } = fakeClaude({});
    const r = await installStatusPlugin({ run, dryRun: true, resolveDevRepoRoot: () => null });
    expect(r.ran).toBe(true);
    expect(calls).toEqual(['--version']);
  });
});
