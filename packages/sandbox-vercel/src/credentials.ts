import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  hostOpenCommand,
  publishManagedCredentials,
  writeManagedSecrets,
  type CredSetResult,
} from '@agentbox/sandbox-core';
import {
  cancel,
  confirm,
  isCancel,
  intro,
  log,
  note,
  outro,
  password,
  select,
  spinner,
  text,
} from '@clack/prompts';
import { ensureVercelEnvLoaded, reloadVercelEnv } from './env-loader.js';

// Ctrl+C at a prompt resolves with the cancel symbol; turn that into a real
// quit so the command never silently continues as if the user answered "No".
function exitOnCancel<T>(v: T | symbol): T {
  if (isCancel(v)) {
    cancel('Cancelled.');
    process.exit(130);
  }
  return v as T;
}
import { hasUsableCredentials } from './sdk.js';
import { cliStorePaths, isNearExpiry, readCliAuth, readCliCurrentTeam } from './cli-store.js';
import {
  detectSbx,
  installSbx,
  installSbxHint,
  loginSbx,
  MIN_SBX_MAJOR,
  BROKEN_NODE_MAJOR,
  resetSbxCache,
  updateSbxHint,
} from './sbx-cli.js';
import { createProject, getUser, listProjects, type VercelProject } from './vercel-rest.js';

const DASHBOARD_TOKENS_URL = 'https://vercel.com/account/settings/tokens';

/**
 * Keys we manage in `~/.agentbox/secrets.env`. On reconfigure we strip prior
 * values for these before appending so the file never accumulates duplicates.
 * `VERCEL_AUTH_SOURCE` is the CLI-login marker; the access token itself is never
 * stored here in that mode (it's read live from the Vercel CLI store).
 */
const MANAGED_KEYS = [
  'VERCEL_OIDC_TOKEN',
  'VERCEL_TOKEN',
  'VERCEL_TEAM_ID',
  'VERCEL_PROJECT_ID',
  'VERCEL_AUTH_SOURCE',
] as const;

export interface EnsureVercelCredentialsOptions {
  /** Re-prompt even when valid credentials are already present (`agentbox vercel login`). */
  force?: boolean;
}

/**
 * First-run interactive setup for Vercel credentials. The access-token path
 * persists a `VERCEL_TOKEN` trio to `~/.agentbox/secrets.env` (the canonical
 * store, matching daytona/hetzner). OIDC is also supported, but the token must
 * be present in the shell env or in `~/.agentbox/secrets.env` — agentbox does
 * NOT harvest `.env.local` (that file belongs to the app being developed).
 *
 * No-op when credentials are already configured. Silent no-op when stdin isn't
 * a TTY so scripted/CI callers get the SDK's "not configured" error instead of
 * a hung prompt.
 */
export async function ensureVercelCredentials(
  opts: EnsureVercelCredentialsOptions = {},
): Promise<void> {
  ensureVercelEnvLoaded();

  if (!opts.force && hasUsableCredentials()) return;
  if (!process.stdin.isTTY) return;

  intro('Vercel setup');
  note(
    `AgentBox needs Vercel credentials to provision sandboxes.\n` +
      `Sign in with Vercel (recommended): drives the Vercel \`sandbox\` CLI through a browser login, then reads the token from the CLI's own store and keeps it fresh — no token to paste.\n` +
      `Access token (best for CI / headless): personal access token + team id + project id, saved to \`~/.agentbox/secrets.env\`.\n` +
      `OIDC (short interactive work): export VERCEL_OIDC_TOKEN in your shell or add it to \`~/.agentbox/secrets.env\` (dev token expires ~12h, no headless refresh).`,
    'Credentials required',
  );

  const mode = exitOnCancel(
    await select({
      message: 'How do you want to authenticate?',
      options: [
        { value: 'cli', label: 'Sign in with Vercel (browser) — recommended for interactive use' },
        {
          value: 'token',
          label: 'Access token (VERCEL_TOKEN + team + project) — best for CI / headless',
        },
        {
          value: 'oidc',
          label: 'OIDC token (VERCEL_OIDC_TOKEN in env / secrets.env) — short interactive work',
        },
      ],
      initialValue: 'cli',
    }),
  );

  if (mode === 'cli') {
    await runCliLogin();
    return;
  }

  if (mode === 'oidc') {
    note(
      `Get an OIDC token with \`vercel link\` then \`vercel env pull\`, then make it visible to AgentBox by either:\n` +
        `  export VERCEL_OIDC_TOKEN=<token>   # in this shell\n` +
        `  echo "VERCEL_OIDC_TOKEN=<token>" >> ~/.agentbox/secrets.env\n` +
        `Re-do every ~12h; the dev token expires. AgentBox does not harvest .env.local.`,
      'OIDC setup',
    );
    // Re-read in case the user already added the token to secrets.env.
    reloadVercelEnv();
    if (process.env.VERCEL_OIDC_TOKEN) {
      log.success('Found VERCEL_OIDC_TOKEN — Vercel is configured.');
      await ensureSbxInstalled();
      outro('Setup complete.');
    } else {
      log.warn(
        'No VERCEL_OIDC_TOKEN found yet — set it as above, then re-run `agentbox vercel login`.',
      );
    }
    return;
  }

  const creds = await promptForTokenTrio();
  persistCredentials(creds);
  log.success(`Vercel credentials saved to ${secretsPath()}`);
  // Push to the hub (validates the token against the Vercel API + persists on the
  // hub's machine); the local write above stays for the direct IO plane. Only the
  // token trio is pushable — the CLI-login/OIDC modes have no static token a remote
  // hub could use (they refresh live from the local Vercel CLI / shell env).
  await publishManagedCredentials('vercel', {
    token: creds.token,
    teamId: creds.teamId,
    projectId: creds.projectId,
  });
  await ensureSbxInstalled();
  outro('Setup complete.');
}

interface TokenTrio {
  token: string;
  teamId: string;
  projectId: string;
}

async function promptForTokenTrio(): Promise<TokenTrio> {
  const openIt = exitOnCancel(
    await confirm({
      message: `Open ${DASHBOARD_TOKENS_URL} to create a token?`,
      initialValue: true,
    }),
  );
  if (openIt) openDashboard();

  const token = exitOnCancel(
    await password({
      message: 'Paste your Vercel access token',
      validate: (v) => (v && v.trim().length > 0 ? undefined : 'Cannot be empty'),
    }),
  );
  const teamId = exitOnCancel(
    await text({
      message: 'Team ID (team settings → General)',
      placeholder: 'team_...',
      validate: (v) => (v && v.trim().length > 0 ? undefined : 'Cannot be empty'),
    }),
  );
  const projectId = exitOnCancel(
    await text({
      message: 'Project ID (project settings → General)',
      placeholder: 'prj_...',
      validate: (v) => (v && v.trim().length > 0 ? undefined : 'Cannot be empty'),
    }),
  );
  return { token: token.trim(), teamId: teamId.trim(), projectId: projectId.trim() };
}

function persistCredentials(creds: TokenTrio): void {
  writeManaged({
    VERCEL_TOKEN: creds.token,
    VERCEL_TEAM_ID: creds.teamId,
    VERCEL_PROJECT_ID: creds.projectId,
  });
}

/**
 * Persist the CLI-login marker + cached stable ids. The access token is
 * deliberately omitted — it's read live from the Vercel CLI store on each call
 * and refreshed there, so the only thing we cache is the team/project scope.
 */
function persistCliCredentials(ids: { teamId: string; projectId: string }): void {
  writeManaged({
    VERCEL_AUTH_SOURCE: 'cli',
    VERCEL_TEAM_ID: ids.teamId,
    VERCEL_PROJECT_ID: ids.projectId,
  });
}

/**
 * Atomically rewrite the managed Vercel keys in `~/.agentbox/secrets.env`:
 * strip every prior value for a `MANAGED_KEYS` entry, then append exactly the
 * keys in `record` (mode 0600, temp-file + rename). Also mirrors the record
 * into `process.env` (and clears the other managed keys there) so the current
 * run uses the new values immediately.
 */
function writeManaged(record: Record<string, string>): void {
  writeManagedSecrets(MANAGED_KEYS, record);
}

/**
 * Non-interactive credential set (the headless path the hub drives). Token mode
 * only — the interactive browser (`sbx login`) flow can't run headless.
 * A blank `teamId`/`projectId` keeps the saved value, as the form promises.
 * With a team, the token is validated by listing that team's projects: a token
 * scoped to one team gets a 404 from `/v2/user`, so `getUser` is only the
 * fallback for discovering the default team. Persists to
 * `~/.agentbox/secrets.env`; writing `VERCEL_TOKEN` clears any prior CLI-login
 * marker (`VERCEL_AUTH_SOURCE`).
 */
export async function setVercelCredentials(fields: Record<string, string>): Promise<CredSetResult> {
  ensureVercelEnvLoaded();
  const token = (fields.token ?? '').trim();
  const projectId =
    (fields.projectId ?? '').trim() || process.env.VERCEL_PROJECT_ID?.trim() || undefined;
  let teamId = (fields.teamId ?? '').trim() || process.env.VERCEL_TEAM_ID?.trim() || undefined;
  if (!token) {
    return { ok: false, error: 'token is required', status: { configured: false } };
  }
  try {
    if (teamId) await listProjects(token, teamId, 1);
    else teamId = (await getUser(token)).defaultTeamId;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: teamId
        ? `token rejected by Vercel for team ${teamId}: ${detail}`
        : `token rejected by Vercel: ${detail}. A token scoped to one team needs that team's ID.`,
      status: { configured: false },
    };
  }
  if (!teamId) {
    return {
      ok: false,
      error: 'could not determine a Vercel team — provide teamId',
      status: { configured: false },
    };
  }
  const record: Record<string, string> = { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId };
  if (projectId) record.VERCEL_PROJECT_ID = projectId;
  writeManaged(record);
  return {
    ok: true,
    status: { configured: true, label: projectId ? 'token' : 'token (no project)' },
  };
}

/**
 * The full CLI-login flow: make sure the Vercel `sandbox` CLI is installed (offer
 * to install it), run its browser OAuth, harvest the team id from the CLI store,
 * let the user pick a project to scope sandboxes to, and persist the marker +
 * ids. The access token is never stored — `resolveCredentials` reads it live.
 */
/**
 * Make sure the Vercel `sandbox` CLI is on PATH, offering to install it. Every
 * login mode ensures it because interactive attach (`agentbox shell|claude|
 * codex|opencode` on a vercel box) drives `sbx exec` for a real PTY. Returns the
 * resolved bin, or null if absent / declined / install failed (callers warn).
 */
async function ensureSbxInstalled(): Promise<{ bin: string } | null> {
  let det = await detectSbx();
  if (!det.installed) {
    const doInstall = exitOnCancel(
      await confirm({
        message: `The Vercel sandbox CLI (needed for interactive attach) isn't installed. Install it now? (${installSbxHint()})`,
        initialValue: true,
      }),
    );
    if (!doInstall) {
      log.warn(
        `Install it with \`${installSbxHint()}\` to use \`agentbox shell|claude|codex|opencode\` on Vercel boxes.`,
      );
      return null;
    }
    const sp = spinner();
    sp.start('Installing the Vercel sandbox CLI…');
    const ok = await installSbx();
    resetSbxCache();
    det = await detectSbx();
    if (!ok || !det.installed || !det.bin) {
      sp.stop('Install failed.');
      log.warn(`Could not install the sandbox CLI — run \`${installSbxHint()}\` manually.`);
      return null;
    }
    sp.stop(`Installed sandbox CLI${det.version ? ` ${det.version}` : ''}.`);
  } else if (det.outdated) {
    // An old CLI breaks interactive attach on Node 26+ (see MIN_SBX_MAJOR).
    // Login itself still works on it, so a declined update is a warning only.
    const doUpdate = exitOnCancel(
      await confirm({
        message: `The Vercel sandbox CLI ${det.version ?? ''}${det.path ? ` at ${det.path}` : ''} is older than ${MIN_SBX_MAJOR}.x and breaks interactive attach on Node ${BROKEN_NODE_MAJOR}+. Update it now? (${installSbxHint(det)})`,
        initialValue: true,
      }),
    );
    if (doUpdate) {
      const sp = spinner();
      sp.start('Updating the Vercel sandbox CLI…');
      const before = det;
      const ok = await installSbx(before);
      resetSbxCache();
      det = await detectSbx();
      if (!ok || det.outdated) {
        sp.stop('Update failed.');
        log.warn(
          `Could not update the sandbox CLI — run ${updateSbxHint(det.path ? det : before)} manually.`,
        );
      } else {
        sp.stop(`Updated sandbox CLI${det.version ? ` to ${det.version}` : ''}.`);
      }
    } else {
      log.warn(
        `Update it with ${updateSbxHint(det)} before using \`agentbox shell|claude|codex|opencode\` on Vercel boxes.`,
      );
    }
  }
  return det.bin ? { bin: det.bin } : null;
}

async function runCliLogin(): Promise<void> {
  const det = await ensureSbxInstalled();
  if (!det) {
    log.warn(
      'The Vercel sandbox CLI is required to sign in this way — install it, then re-run `agentbox vercel login`.',
    );
    return;
  }

  note('A browser window will open to sign in to Vercel.', 'Vercel sign-in');
  const status = loginSbx(det.bin);
  if (status !== 0) {
    log.warn('Vercel sign-in did not complete — re-run `agentbox vercel login` to try again.');
    return;
  }

  const auth = readCliAuth();
  if (!auth) {
    log.warn('Sign-in finished but no access token was found in the Vercel CLI store. Try again.');
    return;
  }

  // Validate the token early so a bad/expired session fails here, not mid-op.
  // The same call yields the account's default team, which scopes sandboxes when
  // the CLI store records no selected team (the current `sbx` CLI no longer
  // writes `currentTeam` to its config.json).
  let user: { id: string; username?: string; defaultTeamId?: string };
  try {
    user = await getUser(auth.token);
  } catch (err) {
    log.warn(
      `The Vercel session looks invalid (${err instanceof Error ? err.message : String(err)}). ` +
        'Re-run `agentbox vercel login`.',
    );
    return;
  }

  const teamId = resolveCliTeamId(user.defaultTeamId);
  if (!teamId) {
    log.warn(
      'Signed in, but could not determine a Vercel team to scope sandboxes to. ' +
        'Set VERCEL_TEAM_ID in `~/.agentbox/secrets.env` and re-run `agentbox vercel login`.',
    );
    return;
  }

  const projectId = await resolveProjectId(auth.token, teamId);
  if (projectId === null) {
    log.warn('No project selected — re-run `agentbox vercel login` to finish setup.');
    return;
  }

  persistCliCredentials({ teamId, projectId });
  reloadVercelEnv();
  log.success(
    `Signed in with Vercel — credentials managed by the sandbox CLI (saved scope to ${secretsPath()}).`,
  );
  outro('Setup complete.');
}

/**
 * Resolve the team id sandboxes run under, in precedence order:
 *   1. `VERCEL_TEAM_ID` — a prior login's cache or a user override.
 *   2. the CLI store's `currentTeam` — older `vercel`/`sandbox` CLIs wrote it.
 *   3. the account's default team — the current `sbx` CLI records no selected
 *      team, so we fall back to the team its OAuth token defaults to (the same
 *      team `sbx login` scopes its default sandbox project to).
 * Null when none is available.
 */
function resolveCliTeamId(defaultTeamId?: string): string | null {
  return process.env.VERCEL_TEAM_ID ?? readCliCurrentTeam() ?? defaultTeamId ?? null;
}

/**
 * Resolve a token + teamId for direct Vercel REST API calls (the Git-backed
 * control-plane deploy), reusing the same sources as the login flow: a
 * `VERCEL_TOKEN` (env / secrets.env) else the CLI session's live access token;
 * teamId from `VERCEL_TEAM_ID` / the CLI's selected team / the account default.
 * Returns null when no token is available (caller tells the user to log in).
 */
export async function resolveVercelApiAuth(): Promise<{
  token: string;
  teamId: string | undefined;
} | null> {
  ensureVercelEnvLoaded();
  const token = process.env.VERCEL_TOKEN ?? readCliAuth()?.token;
  if (!token) return null;
  let teamId: string | undefined = process.env.VERCEL_TEAM_ID ?? readCliCurrentTeam() ?? undefined;
  if (!teamId) {
    try {
      teamId = (await getUser(token)).defaultTeamId;
    } catch {
      /* personal scope / unreachable — proceed without a teamId */
    }
  }
  return { token, teamId };
}

/**
 * Pick the Vercel project sandboxes run under. Lists the team's projects in a
 * clack select (pre-selecting an existing `agentbox` / sandbox-default project),
 * plus a "create a new project" entry. Returns the project id, or null if the
 * user cancelled. Non-interactive callers reuse/create an `agentbox` project.
 */
async function resolveProjectId(token: string, teamId: string): Promise<string | null> {
  let projects: VercelProject[] = [];
  const sp = spinner();
  sp.start('Loading your Vercel projects…');
  try {
    projects = await listProjects(token, teamId);
    sp.stop(`Found ${projects.length} project${projects.length === 1 ? '' : 's'}.`);
  } catch (err) {
    sp.stop('Could not list projects.');
    log.warn(`Failed to list Vercel projects: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }

  const CREATE = '__create__';
  const preferred =
    projects.find((p) => p.name === 'agentbox') ??
    projects.find((p) => p.name === 'vercel-sandbox-default-project');
  const choice = exitOnCancel(
    await select({
      message: 'Which Vercel project should sandboxes run under?',
      options: [
        ...projects.map((p) => ({ value: p.id, label: p.name })),
        { value: CREATE, label: 'Create a new project…' },
      ],
      initialValue: preferred ? preferred.id : CREATE,
    }),
  );

  if (choice !== CREATE) return choice;

  const name = exitOnCancel(
    await text({
      message: 'New project name',
      placeholder: 'agentbox',
      defaultValue: 'agentbox',
      validate: (v) => (v && v.trim().length > 0 ? undefined : 'Cannot be empty'),
    }),
  );
  try {
    const created = await createProject(token, teamId, name.trim() || 'agentbox');
    return created.id;
  } catch (err) {
    log.warn(`Could not create the project: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function openDashboard(): void {
  // Lazy import keeps node:child_process out of the module's load cost.
  import('node:child_process')
    .then(({ spawnSync }) => {
      const r = spawnSync(hostOpenCommand(), [DASHBOARD_TOKENS_URL], { stdio: 'ignore' });
      if (r.status !== 0) {
        log.warn(`Could not auto-open the browser — visit ${DASHBOARD_TOKENS_URL} manually.`);
      }
    })
    .catch(() => {
      log.warn(`Could not auto-open the browser — visit ${DASHBOARD_TOKENS_URL} manually.`);
    });
}

export function secretsPath(): string {
  return resolve(homedir(), '.agentbox', 'secrets.env');
}

export interface VercelCredStatus {
  /** Which auth mode is configured. */
  auth: 'oidc' | 'cli' | 'token' | 'none';
  /** Legacy alias kept for callers that branch on OIDC. */
  oidc: boolean;
  token?: string;
  teamId?: string;
  projectId?: string;
  source: 'env' | 'secrets.env' | 'cli-store' | 'none';
  /**
   * CLI mode only: details about the live Vercel CLI session. Whether the
   * `sandbox` CLI is *installed* needs an async probe (`detectSbx`) and is not
   * reported here — the status printer probes it separately.
   */
  cli?: {
    /** A logged-in session was found in the CLI store. */
    loggedIn: boolean;
    /** Unix seconds the live access token expires at, when known. */
    expiresAt?: number;
    /** True when the token is at/near expiry (a refresh would fire). */
    nearExpiry?: boolean;
    /** Path to the CLI's `auth.json`. */
    authPath: string;
  };
}

export function readVercelCredStatus(): VercelCredStatus {
  const shellHad = !!process.env.VERCEL_OIDC_TOKEN || !!process.env.VERCEL_TOKEN;
  ensureVercelEnvLoaded();
  const oidc = !!process.env.VERCEL_OIDC_TOKEN;
  const teamId = process.env.VERCEL_TEAM_ID;
  const projectId = process.env.VERCEL_PROJECT_ID;

  if (oidc) {
    return {
      auth: 'oidc',
      oidc: true,
      teamId,
      projectId,
      source: shellHad ? 'env' : 'secrets.env',
    };
  }

  if (process.env.VERCEL_AUTH_SOURCE === 'cli') {
    const auth = readCliAuth();
    return {
      auth: 'cli',
      oidc: false,
      token: auth?.token,
      teamId,
      projectId,
      source: 'cli-store',
      cli: {
        loggedIn: !!auth,
        expiresAt: auth?.expiresAt,
        nearExpiry: auth ? isNearExpiry(auth) : undefined,
        authPath: cliStorePaths().authPath,
      },
    };
  }

  const token = process.env.VERCEL_TOKEN;
  if (!token) return { auth: 'none', oidc: false, source: 'none' };
  return {
    auth: 'token',
    oidc: false,
    token,
    teamId,
    projectId,
    source: shellHad ? 'env' : 'secrets.env',
  };
}

export function maskKey(value: string): string {
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${value.slice(0, 4)}…${'*'.repeat(8)}${value.slice(-4)}`;
}
