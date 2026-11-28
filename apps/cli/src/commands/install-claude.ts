/**
 * `agentbox install claude` — the command shim for the agentbox-status Claude
 * Code plugin. The work lives in `@agentbox/agent-claude` (`installStatusPlugin`);
 * finding the source checkout stays here, as for `agentbox install codex`.
 */
import { Command } from 'commander';
import { intro, note, outro } from '@agentbox/cli-kit';
import { installStatusPlugin, STATUS_PLUGIN_ID } from '@agentbox/agent-claude/cli';
import { resolveDevRepoRoot } from '../lib/source-checkout.js';

export const installClaudeCommand = new Command('claude')
  .description(
    'Install the agentbox-status Claude Code plugin: box status, approvals and activity above the prompt in Claude Code and Claude Desktop.',
  )
  .option('--dry-run', 'say which marketplace would be used without changing anything')
  .option('--force', 're-install even if the plugin is installed or disabled')
  .option('--no-dev', 'use the published GitHub marketplace even inside a source checkout')
  .action(async (opts: { dryRun?: boolean; force?: boolean; dev?: boolean }) => {
    intro('AgentBox Claude Code plugin');
    const res = await installStatusPlugin({
      force: opts.force,
      dryRun: opts.dryRun,
      noDev: opts.dev === false,
      resolveDevRepoRoot,
    });
    if (!res.ran) {
      outro('Claude Code not found on this host (no `claude` CLI) — skipped.');
      return;
    }
    if (opts.dryRun) {
      outro(
        `dry-run: would add marketplace ${res.source} and install ${STATUS_PLUGIN_ID}; nothing written`,
      );
      return;
    }
    note(
      `Source:  ${res.dev ? `local repo (dev, read in place): ${res.source}` : `${res.source} (GitHub)`}\n` +
        `Plugin:  ${
          res.outcome === 'installed'
            ? `${STATUS_PLUGIN_ID} installed`
            : res.outcome === 'already'
              ? 'already installed'
              : res.outcome === 'user-disabled'
                ? 'installed but disabled — left off (re-run with --force to reinstall)'
                : `not installed: ${res.detail ?? 'the claude CLI refused'}`
        }`,
      'Claude Code plugin',
    );
    outro(
      res.outcome === 'installed'
        ? 'done — new Claude Code sessions show it; run /reload-plugins in an open one'
        : 'done',
    );
  });
