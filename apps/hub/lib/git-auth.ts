import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loadEffectiveConfig, STATE_DIR } from '@agentbox/config';
import { activateGitAccounts, deactivateGitAccounts } from '@agentbox/relay';
import { isControlBoxProcess, secretsEnvPath } from '@agentbox/sandbox-core';

const execFileAsync = promisify(execFile);

/**
 * The hub's own GitHub credential (`hub.gitAuth=gh`).
 *
 * In this mode the hub does the git work itself — it clones for the create
 * worker and runs the real `git push` at the end of the relay's bundle path, so
 * a box asks the hub to push and never receives a credential of its own. That
 * needs exactly one thing: a token on PATH-visible git and `gh`.
 *
 * `GH_TOKEN` is the native spelling for both. `gh` authenticates from it
 * directly (which is why `assertGhReady` in @agentbox/relay short-circuits on
 * it), and `gh auth setup-git` points git's credential helper at the same
 * value — so clone, push, and the `gh.pr.*` host actions all authenticate from
 * one place with no per-consumer wiring.
 *
 * The value lives in the data-volume `~/.agentbox/secrets.env`, alongside the
 * provider credentials, rather than in the compose `environment:` block — the
 * deploy already avoids that for secrets because it is readable from
 * `docker inspect` and the compose logs.
 */
const TOKEN_KEYS = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

/** Parse `KEY=value` lines, tolerating `export ` and surrounding quotes. */
function parseEnvFile(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice('export '.length) : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key.length > 0) out[key] = value;
  }
  return out;
}

/**
 * Import the stored GitHub token into `process.env` so git and `gh` see it.
 * Mirrors each provider's `ensure*EnvLoaded()`: an already-set `process.env`
 * value always wins, so an operator can override per-deploy without editing the
 * file. Returns the token when one is now available.
 */
export function loadHubGitToken(): string | undefined {
  const parsed = readSecretsEnv();
  // A GitHub Enterprise Server token: `hub setup` stores its host beside it.
  // Read from either place, whichever holds the token.
  const host = parsed['GH_HOST'];
  if (host && !process.env['GH_HOST']) process.env['GH_HOST'] = host;
  for (const key of TOKEN_KEYS) {
    const fromEnv = process.env[key];
    if (fromEnv !== undefined && fromEnv.length > 0) {
      // Normalize onto GH_TOKEN so a GITHUB_TOKEN-only setup still drives `gh`.
      process.env['GH_TOKEN'] ??= fromEnv;
      return fromEnv;
    }
  }
  for (const key of TOKEN_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.length > 0) {
      process.env[key] = value;
      process.env['GH_TOKEN'] ??= value;
      return value;
    }
  }
  return undefined;
}

/** The data-volume `secrets.env`, parsed; empty when missing or unreadable. */
function readSecretsEnv(): Record<string, string> {
  const path = secretsEnvPath();
  if (!existsSync(path)) return {};
  try {
    return parseEnvFile(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * The host the default token belongs to: `GH_HOST` (how `gh` itself is pointed
 * at a GitHub Enterprise Server), else github.com.
 */
export function hubGitTokenHost(env: NodeJS.ProcessEnv = process.env): string {
  const h = env['GH_HOST']?.trim().toLowerCase();
  return h && h.length > 0 ? h : 'github.com';
}

/**
 * Point git's credential helper at `gh` so a bare `git clone`/`git push`
 * authenticates with the token above. Idempotent (it rewrites the same global
 * config entries) and best-effort: a hub with no token, or an image without
 * `gh`, must still boot — the failure then surfaces on the first git operation
 * with a real message rather than as a dead container.
 */
export async function configureHubGitCredentials(
  log: (line: string) => void,
): Promise<'configured' | 'no-token' | 'failed'> {
  const token = loadHubGitToken();
  if (!token) return 'no-token';
  try {
    await execFileAsync('gh', ['auth', 'setup-git'], { timeout: 30_000 });
    log('git credentials configured from the stored GitHub token (gh auth setup-git)');
    return 'configured';
  } catch (err) {
    log(
      `git credential setup failed (${err instanceof Error ? err.message : String(err)}) — ` +
        'clone/push will fall back to whatever git can authenticate with',
    );
    return 'failed';
  }
}

/**
 * Turn on per-owner GitHub accounts (docs/hub-git-accounts-plan.md) for this
 * hub process: a control box (`AGENTBOX_HUB_WORKER=on`, which `hub expose`
 * sets too) in `hub.gitAuth=gh` mode. Everywhere else it stays off and git/gh
 * behave exactly as before. Installs the credential helper through this
 * process's `GIT_CONFIG_*` env only — the machine's git config is never
 * written. Best-effort: a failure costs the accounts, never the boot.
 */
export async function activateHubGitAccounts(
  log: (line: string) => void,
  deps: {
    env?: NodeJS.ProcessEnv;
    isControlBox?: () => boolean;
    gitAuthMode?: () => Promise<'gh' | 'app' | undefined>;
    dir?: string;
  } = {},
): Promise<'active' | 'off' | 'failed'> {
  const env = deps.env ?? process.env;
  // Off must mean off for every child too: a hub started from a shell (or a
  // parent hub) that had the feature on would otherwise pass it down.
  const off = (): 'off' => {
    deactivateGitAccounts(env);
    return 'off';
  };
  if (!(deps.isControlBox ?? (() => isControlBoxProcess(env)))()) return off();
  const mode = await (
    deps.gitAuthMode ??
    (() =>
      loadEffectiveConfig(homedir())
        .then((c) => c.effective.hub.gitAuth)
        .catch(() => undefined))
  )();
  if (mode === 'app') return off();
  try {
    const { hosts } = activateGitAccounts(deps.dir ?? join(STATE_DIR, 'hub'), env);
    const accounts = hosts.length > 0 ? ` (accounts on ${hosts.join(', ')})` : '';
    log(`per-owner GitHub accounts active${accounts}`);
    return 'active';
  } catch (err) {
    deactivateGitAccounts(env);
    log(
      `per-owner GitHub accounts unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 'failed';
  }
}
