import { join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';

/**
 * Hub auth/profile configuration — a pure env reader with no imports of
 * `node:sqlite` / `pg` / better-auth, so it is safe to import from anywhere:
 * `proxy.ts` (middleware), server components, and the auth factory. The runtime
 * switch is a single env var, `AGENTBOX_HUB_PROFILE`.
 *
 * - localhost: 127.0.0.1 bind, token gate (shared-secret cookie, no login screen).
 * - hetzner:   0.0.0.0 bind, better-auth password, sqlite at ~/.agentbox/hub/auth.db.
 * - vercel:    serverless, better-auth password, Postgres.
 */
export type HubProfile = 'localhost' | 'hetzner' | 'vercel';

export function hubProfile(): HubProfile {
  const raw = process.env.AGENTBOX_HUB_PROFILE;
  if (raw === 'hetzner' || raw === 'vercel') return raw;
  return 'localhost';
}

/**
 * How the hub gates requests:
 * - `token`    localhost — a shared-secret cookie (no login screen). server.ts
 *              generates the token and opens the UI with `?token=`.
 * - `password` hetzner/vercel — better-auth email/password.
 * - `locked`   a deployed profile with no signing secret: refuse to serve.
 * - `off`      no gate.
 */
export type AuthMode = 'off' | 'token' | 'password' | 'locked';

/**
 * The active gate. `AGENTBOX_HUB_AUTH=off` disables everything. localhost uses
 * the lightweight token gate whenever server.ts has provisioned a token
 * (`AGENTBOX_HUB_TOKEN`); hetzner/vercel use better-auth.
 *
 * A deployed profile with no `BETTER_AUTH_SECRET` is `locked`, not `off`. Without
 * a secret better-auth can neither sign a session nor seed the admin, so the hub
 * would otherwise serve its whole UI and API — boxes, custody, git — to anyone who
 * found the URL. That is reachable today by cancelling the login prompt during
 * `hub setup` / `hub deploy`, and on vercel there is no redeploy path to undo it.
 * Turning auth off is a deliberate act (`AGENTBOX_HUB_AUTH=off`), never a
 * side effect of a missing variable.
 */
export function authMode(): AuthMode {
  if (process.env.AGENTBOX_HUB_AUTH === 'off') return 'off';
  if (hubProfile() === 'localhost') return process.env.AGENTBOX_HUB_TOKEN ? 'token' : 'off';
  return process.env.BETTER_AUTH_SECRET ? 'password' : 'locked';
}

/** Whether any gate is active. */
export function authEnabled(): boolean {
  return authMode() !== 'off';
}

/**
 * Session cookies must only be marked `secure` when the hub is reached over
 * https. Hetzner is reached over plain http by default, so a `secure` cookie
 * would never be sent back and login would silently loop. Only vercel (https)
 * gets secure cookies.
 */
export function cookieSecure(): boolean {
  return hubProfile() === 'vercel';
}

/**
 * The origin passkeys are bound to, or null when the hub has none that is https.
 *
 * WebAuthn only works in a secure context, and a passkey is bound to the host it
 * was registered on. `BETTER_AUTH_URL` wins. On vercel without it, the stable
 * production domain stands in, never the per-deployment `VERCEL_URL`, whose
 * passkeys would stop working when that deployment is replaced.
 */
export function passkeyOrigin(): URL | null {
  const candidates = [
    process.env.BETTER_AUTH_URL,
    hubProfile() === 'vercel' && process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : undefined,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:') return url;
    } catch {
      // Not a URL: try the next candidate.
    }
  }
  return null;
}

/**
 * Whether this hub offers passkeys: a password profile with a pinned https origin
 * (`BETTER_AUTH_URL`, or vercel's production domain). Without one the plugin
 * would bind passkeys to whatever host a request came in on. The plugin is
 * registered either way so the schema is the same on every hub; when this is
 * false its endpoints refuse.
 */
export function passkeysAvailable(): boolean {
  return authMode() === 'password' && passkeyOrigin() !== null;
}

/** SQLite auth DB for the hetzner profile (localhost/vercel never create it). */
export const AUTH_DB_PATH = join(STATE_DIR, 'hub', 'auth.db');

/**
 * SQLite relay-core store (boxes/events/status/prompts/create_jobs) — the
 * hetzner profile's default when no POSTGRES_URL is configured, so the control
 * box needs no database container. Sibling of {@link AUTH_DB_PATH}.
 */
export const STORE_DB_PATH = join(STATE_DIR, 'hub', 'store.db');

/**
 * SQLite devices table (multi-PC enrollment). Its own file so it never shares a
 * handle with {@link STORE_DB_PATH}. Created only on a password profile.
 */
export const DEVICES_DB_PATH = join(STATE_DIR, 'hub', 'devices.db');
/** MCP client registrations and OAuth grants (app/(mcp-clients)/). */
export const MCP_GRANTS_DB_PATH = join(STATE_DIR, 'hub', 'mcp-clients.db');

/** Session history rows (`history.db`) and raw transcript chunks (`history/`). */
export const HISTORY_DB_PATH = join(STATE_DIR, 'hub', 'history.db');
export const HISTORY_ARCHIVE_DIR = join(STATE_DIR, 'hub', 'history');

/** Shared-secret file for the localhost token gate (auto-managed by server.ts). */
export const AUTH_TOKEN_PATH = join(STATE_DIR, 'hub', 'token');

/** Cookie the localhost token gate sets/checks. */
export const HUB_TOKEN_COOKIE = 'agentbox_hub_token';
