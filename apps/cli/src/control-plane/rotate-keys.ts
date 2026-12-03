// `agentbox hub update --rotate-keys`: new values for the two shared hub keys
// (the admin token and the API key), and with `--rotate-admin-password` a new
// password for the env admin. Written into `control-plane.env`, which the
// update then ships to the control box and restarts it with; the old file is
// kept beside it as `control-plane.env.prev` until the hub answers.
//
// The env admin's password lives in the hub's auth database, not the env, so a
// new one rides `AGENTBOX_HUB_ADMIN_PASSWORD_RESET` (the hub applies it once
// per value at boot, see apps/hub/lib/auth.ts). Without the flag the hub never
// touches an existing password, so nothing undoes a rotation.
import { randomBytes, createHash } from 'node:crypto';
import { chmod, copyFile, readFile, writeFile } from 'node:fs/promises';

export const ADMIN_TOKEN_KEY = 'AGENTBOX_RELAY_ADMIN_TOKEN';
export const API_KEY_KEY = 'AGENTBOX_HUB_API_KEY';
export const ADMIN_PASSWORD_KEY = 'AGENTBOX_HUB_ADMIN_PASSWORD';
export const ADMIN_PASSWORD_RESET_KEY = 'AGENTBOX_HUB_ADMIN_PASSWORD_RESET';

export interface RotatedKeys {
  old: { adminToken?: string; apiKey?: string };
  adminToken: string;
  apiKey: string;
  /** Set when the admin password was rotated too. */
  adminPassword?: string;
}

function readKey(body: string, key: string): string | undefined {
  return new RegExp(`^${key}=(.*)$`, 'm').exec(body)?.[1]?.trim() || undefined;
}

function setKey(body: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(body)) return body.replace(re, line);
  const nl = body.length === 0 || body.endsWith('\n') ? '' : '\n';
  return `${body}${nl}${line}\n`;
}

/** A password the env seed accepts: 24 url-safe characters. */
function newPassword(): string {
  return randomBytes(18).toString('base64url');
}

/** `body` with new keys (pure; `fresh` for tests). */
export function rotateEnvText(
  body: string,
  opts: { adminPassword?: boolean },
  fresh: { token(): string; password(): string } = {
    token: () => randomBytes(32).toString('hex'),
    password: newPassword,
  },
): { body: string; keys: RotatedKeys } {
  const keys: RotatedKeys = {
    old: {
      ...(readKey(body, ADMIN_TOKEN_KEY) ? { adminToken: readKey(body, ADMIN_TOKEN_KEY) } : {}),
      ...(readKey(body, API_KEY_KEY) ? { apiKey: readKey(body, API_KEY_KEY) } : {}),
    },
    adminToken: fresh.token(),
    apiKey: fresh.token(),
  };
  let next = setKey(body, ADMIN_TOKEN_KEY, keys.adminToken);
  next = setKey(next, API_KEY_KEY, keys.apiKey);
  if (opts.adminPassword) {
    const password = fresh.password();
    keys.adminPassword = password;
    next = setKey(next, ADMIN_PASSWORD_KEY, password);
    // The hub resets the env admin's password to the env one once per value.
    next = setKey(
      next,
      ADMIN_PASSWORD_RESET_KEY,
      createHash('sha256').update(password).digest('hex').slice(0, 16),
    );
  }
  return { body: next, keys };
}

/** Rotate the keys in `envPath` in place, keeping the old file at `<envPath>.prev`. */
export async function rotateKeysInEnvFile(
  envPath: string,
  opts: { adminPassword?: boolean },
): Promise<RotatedKeys> {
  const body = await readFile(envPath, 'utf8');
  const prev = `${envPath}.prev`;
  await copyFile(envPath, prev);
  await chmod(prev, 0o600);
  const r = rotateEnvText(body, opts);
  await writeFile(envPath, r.body, { mode: 0o600 });
  await chmod(envPath, 0o600);
  return r.keys;
}

export interface KeyCheck {
  what: string;
  status: number | null;
  ok: boolean;
}

/**
 * After the restart: the old keys are refused, the new ones accepted. The API
 * key is tried on the hub's API, the admin token on the relay's admin surface
 * (`/admin/custody`, which answers only that token).
 */
export async function checkRotatedKeys(
  url: string,
  keys: RotatedKeys,
  fetchImpl: typeof fetch = fetch,
): Promise<KeyCheck[]> {
  const base = url.replace(/\/$/, '');
  const status = async (path: string, token: string): Promise<number | null> => {
    try {
      const r = await fetchImpl(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      return r.status;
    } catch {
      return null;
    }
  };
  type Verdict = (s: number | null) => boolean;
  const refused: Verdict = (s) => s === 401 || s === 403;
  const accepted: Verdict = (s) => s !== null && s < 400;
  const out: KeyCheck[] = [];
  const probe = async (what: string, path: string, token: string | undefined, ok: Verdict) => {
    if (!token) return;
    const s = await status(path, token);
    out.push({ what, status: s, ok: ok(s) });
  };
  await probe('old API key', '/api/v1/boxes', keys.old.apiKey, refused);
  await probe('old admin token', '/admin/custody', keys.old.adminToken, refused);
  await probe('new API key', '/api/v1/boxes', keys.apiKey, accepted);
  await probe('new admin token', '/admin/custody', keys.adminToken, accepted);
  return out;
}
