/**
 * The **agentbox-status** Claude Code plugin installer: the status entry under
 * the prompt that counts a session's and a project's boxes (`plugins/agentbox-status`).
 *
 * It drives the `claude plugin` CLI against the repo's Claude marketplace
 * (`.claude-plugin/marketplace.json`). Inside a source checkout the marketplace
 * is the checkout folder itself, and Claude Code then reads an installed plugin
 * from that folder rather than a cached copy, so edits reach a session with
 * `/reload-plugins`. Elsewhere it is the `madarco/agentbox` GitHub repository.
 *
 * `resolveDevRepoRoot` is injected for the same reason as the codex installer's:
 * finding the source checkout is the CLI's business, not an agent package's.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const MARKETPLACE_SOURCE = 'madarco/agentbox';
/** `name` in `.claude-plugin/marketplace.json`. */
const MARKETPLACE_NAME = 'agentbox';
const PLUGIN_NAME = 'agentbox-status';
export const STATUS_PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;

type Run = (args: readonly string[]) => { status: number | null; stdout: string; stderr: string };

export interface InstallStatusPluginOptions {
  force?: boolean;
  dryRun?: boolean;
  /** Use the GitHub marketplace even inside a source checkout. */
  noDev?: boolean;
  /** The agentbox source checkout, or null. Required: see the module comment. */
  resolveDevRepoRoot: () => string | null;
  /** The `claude` CLI; tests pass a fake. */
  run?: Run;
}

export type StatusPluginOutcome =
  | 'installed' // newly installed, or reinstalled after a source change
  | 'already' // installed from the wanted source; nothing to do
  | 'user-disabled' // installed but disabled: left alone, as the person chose
  | 'failed'; // the claude CLI refused; `detail` says why

export interface InstallStatusPluginResult {
  /** False when the `claude` CLI is not on this host: a clean skip. */
  ran: boolean;
  outcome?: StatusPluginOutcome;
  /** True when the marketplace is the local source checkout. */
  dev: boolean;
  source: string;
  detail?: string;
}

type Marketplace = { name?: string; source?: string; path?: string; repo?: string; url?: string };
type Installed = { id?: string; enabled?: boolean };

const defaultRun: Run = (args) => {
  const r = spawnSync('claude', args, { encoding: 'utf8' });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

function json<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** The marketplace to use: the checkout when it carries the Claude marketplace file. */
export function statusMarketplaceSource(opts: {
  noDev?: boolean;
  resolveDevRepoRoot: () => string | null;
}): { source: string; devRoot: string | null } {
  const root = opts.noDev ? null : opts.resolveDevRepoRoot();
  const devRoot =
    root && existsSync(join(root, '.claude-plugin', 'marketplace.json')) ? root : null;
  return { source: devRoot ?? MARKETPLACE_SOURCE, devRoot };
}

/** Whether the registered `agentbox` marketplace is the one we want. */
export function marketplaceMatches(m: Marketplace | undefined, devRoot: string | null): boolean {
  if (!m) return false;
  if (devRoot) return m.source === 'directory' && m.path === devRoot;
  return (
    (m.source === 'github' && m.repo === MARKETPLACE_SOURCE) ||
    (m.source === 'git' && (m.url ?? '').includes(`github.com/${MARKETPLACE_SOURCE}`))
  );
}

/**
 * Register the marketplace and install the plugin, user scope. Never throws: a
 * refusal comes back as `outcome: 'failed'` with the CLI's own line.
 *
 * A plugin the person disabled is left as it is, even when the marketplace
 * source changed: removing a marketplace uninstalls its plugins and forgets
 * that choice. `force` overrides both that and an up-to-date install.
 */
export async function installStatusPlugin(
  opts: InstallStatusPluginOptions,
): Promise<InstallStatusPluginResult> {
  const run = opts.run ?? defaultRun;
  const { source, devRoot } = statusMarketplaceSource(opts);
  const result: InstallStatusPluginResult = { ran: false, dev: devRoot !== null, source };

  if (run(['--version']).status !== 0) return result;
  result.ran = true;
  if (opts.dryRun) return result;

  const installed = (json<Installed[]>(run(['plugin', 'list', '--json']).stdout) ?? []).find(
    (p) => p.id === STATUS_PLUGIN_ID,
  );
  const marketplace = (
    json<Marketplace[]>(run(['plugin', 'marketplace', 'list', '--json']).stdout) ?? []
  ).find((m) => m.name === MARKETPLACE_NAME);
  const matches = marketplaceMatches(marketplace, devRoot);

  if (installed && installed.enabled === false && !opts.force) {
    result.outcome = 'user-disabled';
    return result;
  }
  if (installed && matches && !opts.force) {
    result.outcome = 'already';
    return result;
  }

  if (marketplace && !matches) {
    run(['plugin', 'marketplace', 'remove', MARKETPLACE_NAME, '--json']);
  }
  if (!matches) {
    const add = run(['plugin', 'marketplace', 'add', source, '--json']);
    if (add.status !== 0) return fail(result, add);
  } else if (!devRoot) {
    // A GitHub marketplace is a clone: refresh it so a new plugin version is seen.
    run(['plugin', 'marketplace', 'update', MARKETPLACE_NAME]);
  }
  const install = run(['plugin', 'install', STATUS_PLUGIN_ID, '--scope', 'user', '--json']);
  if (install.status !== 0) return fail(result, install);
  result.outcome = 'installed';
  return result;
}

function fail(
  result: InstallStatusPluginResult,
  r: { stdout: string; stderr: string },
): InstallStatusPluginResult {
  const parsed = json<{ message?: string }>(r.stdout.trim().split('\n').pop() ?? '');
  const line = (parsed?.message ?? (r.stderr || r.stdout)).trim().split('\n')[0];
  return { ...result, outcome: 'failed', ...(line ? { detail: line } : {}) };
}
