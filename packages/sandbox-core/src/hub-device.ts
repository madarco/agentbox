/**
 * This PC's enrollment on a remote hub (`agentbox hub login`, multi-PC Phase 1b):
 * one 0600 file, `~/.agentbox/control-plane/device.json`, holding the per-device
 * token the hub minted when its owner approved this machine.
 *
 * A PC that logged in holds no shared secret. Wherever the CLI or the relay used
 * to read `AGENTBOX_HUB_API_KEY` / `AGENTBOX_RELAY_ADMIN_TOKEN` from
 * `control-plane.env`, the device token stands in for both when it was issued by
 * the hub this machine is configured to use (see {@link applyDeviceCredentialEnv}).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface DeviceCredential {
  /** The hub that issued the token, normalized (no trailing slash). */
  hubUrl: string;
  /** This PC's machine id, as the hub recorded it. */
  deviceId: string;
  label: string;
  token: string;
  /** ISO time of the approval. */
  enrolledAt: string;
}

export function deviceCredentialPath(home: string = homedir()): string {
  return join(home, '.agentbox', 'control-plane', 'device.json');
}

export function normalizeHubUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function parseCredential(
  raw: Partial<DeviceCredential> | null | undefined,
): DeviceCredential | null {
  if (
    !raw ||
    typeof raw.hubUrl !== 'string' ||
    typeof raw.token !== 'string' ||
    typeof raw.deviceId !== 'string' ||
    raw.token.length === 0
  ) {
    return null;
  }
  return {
    hubUrl: normalizeHubUrl(raw.hubUrl),
    deviceId: raw.deviceId,
    label: typeof raw.label === 'string' ? raw.label : '',
    token: raw.token,
    enrolledAt: typeof raw.enrolledAt === 'string' ? raw.enrolledAt : '',
  };
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * The enrollment in `device.json`: the hub this machine logged in to last (its
 * control box). Kept as written by older CLIs, which read only this file.
 */
export function readDeviceCredential(home: string = homedir()): DeviceCredential | null {
  return parseCredential(readJson(deviceCredentialPath(home)) as Partial<DeviceCredential>);
}

/**
 * Every hub this machine is enrolled on, one token per hub URL
 * (`~/.agentbox/control-plane/devices.json`), so logging in to a second hub does
 * not log the first one out. Multi-hub (docs/plans/multi-hub-plan.md).
 */
export function devicesCredentialPath(home: string = homedir()): string {
  return join(home, '.agentbox', 'control-plane', 'devices.json');
}

/** Every enrollment, `device.json`'s included; one per hub URL, the map's winning. */
export function readDeviceCredentials(home: string = homedir()): DeviceCredential[] {
  const byUrl = new Map<string, DeviceCredential>();
  const legacy = readDeviceCredential(home);
  if (legacy) byUrl.set(legacy.hubUrl, legacy);
  const doc = readJson(devicesCredentialPath(home)) as {
    devices?: Record<string, Partial<DeviceCredential>>;
  } | null;
  for (const raw of Object.values(doc?.devices ?? {})) {
    const cred = parseCredential(raw);
    if (cred) byUrl.set(cred.hubUrl, cred);
  }
  return [...byUrl.values()];
}

/** The enrollment for `hubUrl`, or null. */
export function deviceCredentialFor(
  hubUrl: string,
  home: string = homedir(),
): DeviceCredential | null {
  if (!hubUrl) return null;
  const want = normalizeHubUrl(hubUrl);
  return readDeviceCredentials(home).find((c) => c.hubUrl === want) ?? null;
}

function writeDevicesMap(creds: readonly DeviceCredential[], home: string): void {
  const path = devicesCredentialPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const devices = Object.fromEntries(creds.map((c) => [c.hubUrl, c]));
  writeFileSync(path, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Record an enrollment: in the per-hub map, and in `device.json` as the latest
 * login (what older CLIs and relays read). Returns the `device.json` path.
 */
export function writeDeviceCredential(cred: DeviceCredential, home: string = homedir()): string {
  const normalized = { ...cred, hubUrl: normalizeHubUrl(cred.hubUrl) };
  const others = readDeviceCredentials(home).filter((c) => c.hubUrl !== normalized.hubUrl);
  writeDevicesMap([...others, normalized], home);
  const path = deviceCredentialPath(home);
  writeFileSync(path, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  return path;
}

/**
 * Forget an enrollment: the one for `hubUrl`, or `device.json`'s when no URL is
 * given. Returns whether there was one.
 */
export function removeDeviceCredential(home: string = homedir(), hubUrl?: string): boolean {
  const legacy = readDeviceCredential(home);
  const target = hubUrl ? normalizeHubUrl(hubUrl) : legacy?.hubUrl;
  const path = deviceCredentialPath(home);
  let removed = false;
  if (legacy && (!hubUrl || legacy.hubUrl === target)) {
    rmSync(path, { force: true });
    removed = true;
  } else if (!legacy && !hubUrl && existsSync(path)) {
    rmSync(path, { force: true });
    removed = true;
  }
  if (target && existsSync(devicesCredentialPath(home))) {
    const all = readDeviceCredentials(home);
    const kept = all.filter((c) => c.hubUrl !== target);
    if (kept.length !== all.length) {
      writeDevicesMap(kept, home);
      removed = true;
    }
  }
  return removed;
}

/**
 * The device token for `hubUrl`, or '' when this PC is not enrolled there. A
 * token is never presented to a hub other than the one that issued it.
 */
export function deviceTokenFor(hubUrl: string, home: string = homedir()): string {
  return deviceCredentialFor(hubUrl, home)?.token ?? '';
}

/**
 * Put the device token into `env` as the hub credential, for the hub at
 * `hubUrl` only (no URL, no token).
 *
 * It fills `AGENTBOX_HUB_API_KEY` (the `/api/v1` Bearer) and
 * `AGENTBOX_RELAY_ADMIN_TOKEN` (the `/admin/*` Bearer the host-reach poller,
 * custody reads and the create path send) — the hub accepts a device token on
 * both surfaces — so every existing reader of those keys works unchanged. An
 * explicitly exported value is never overwritten. Call it BEFORE merging
 * `control-plane.env`, so an enrolled PC presents its own token rather than a
 * shared secret that happens to be on disk.
 *
 * Returns the credential it applied, or null.
 */
export function applyDeviceCredentialEnv(
  env: NodeJS.ProcessEnv,
  hubUrl: string,
  home: string = homedir(),
  keys: readonly ('AGENTBOX_HUB_API_KEY' | 'AGENTBOX_RELAY_ADMIN_TOKEN')[] = [
    'AGENTBOX_HUB_API_KEY',
    'AGENTBOX_RELAY_ADMIN_TOKEN',
  ],
): DeviceCredential | null {
  const cred = deviceCredentialFor(hubUrl, home);
  if (!cred) return null;
  for (const k of keys) if (!env[k]) env[k] = cred.token;
  return cred;
}

export function isDeviceToken(value: string): boolean {
  return value.startsWith('abdev_');
}

/**
 * The Bearer to present to the hub at `url`, resolved per URL so a credential
 * never reaches a hub that did not issue it (a box record can name an older hub
 * than the one configured now).
 *
 * 1. An explicitly exported shared key (`AGENTBOX_HUB_API_KEY` for `api`,
 *    `AGENTBOX_RELAY_ADMIN_TOKEN` for `admin`) — the operator's override, as
 *    everywhere else. A device token in the env, or a value the CLI merely
 *    copied in from `control-plane.env`, does not count as explicit.
 * 2. This PC's device token, when `url` is the hub that issued it.
 * 3. The shared key in `control-plane.env`, only for the hub it was issued for
 *    (see {@link sharedKeyMayGoTo}); `configuredUrl` stands in for that hub only
 *    in a file written before the issuer was recorded.
 */
export function hubBearerFor(
  url: string,
  kind: 'api' | 'admin',
  opts: { configuredUrl?: string; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const key = kind === 'api' ? 'AGENTBOX_HUB_API_KEY' : 'AGENTBOX_RELAY_ADMIN_TOKEN';
  const fileValue = readControlPlaneEnvValue(key, home);
  const fromEnv = (env[key] ?? '').trim();
  if (fromEnv && !isDeviceToken(fromEnv) && fromEnv !== fileValue) return fromEnv;
  const own = deviceTokenFor(url, home);
  if (own) return own;
  if (fileValue && sharedKeyMayGoTo(url, { legacyUrl: opts.configuredUrl, home })) {
    return fileValue;
  }
  return '';
}

/**
 * The `control-plane.env` line naming the hub its shared keys
 * (`AGENTBOX_HUB_API_KEY`, `AGENTBOX_RELAY_ADMIN_TOKEN`) were issued for. Written
 * by the flows that point this machine at a hub they deployed or exposed, never
 * by `hub set-url`, so pointing the config at another hub does not carry the
 * keys there.
 */
export const HUB_KEY_ISSUER_KEY = 'AGENTBOX_HUB_KEY_ISSUER';

export function controlPlaneEnvFilePath(home: string = homedir()): string {
  return join(home, '.agentbox', 'control-plane', 'control-plane.env');
}

function readControlPlaneEnvValue(key: string, home: string): string {
  const filePath = controlPlaneEnvFilePath(home);
  if (!existsSync(filePath)) return '';
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(filePath, 'utf8'));
  return m?.[1]?.trim() ?? '';
}

/** The hub the shared keys were issued for, normalized; '' when the file has no record. */
export function sharedKeyIssuer(home: string = homedir()): string {
  const v = readControlPlaneEnvValue(HUB_KEY_ISSUER_KEY, home);
  return v ? normalizeHubUrl(v) : '';
}

/**
 * Whether the shared keys in `control-plane.env` may be presented to the hub at
 * `url`: only to the hub recorded as their issuer. A file written before the
 * issuer was recorded falls back to `legacyUrl`, the hub the GLOBAL config names
 * (the one `hub setup` pointed it at), which is how it behaved before.
 */
export function sharedKeyMayGoTo(
  url: string,
  opts: { legacyUrl?: string; home?: string } = {},
): boolean {
  if (!url) return false;
  const target = normalizeHubUrl(url);
  const issuer = sharedKeyIssuer(opts.home ?? homedir());
  if (issuer) return issuer === target;
  return !!opts.legacyUrl && normalizeHubUrl(opts.legacyUrl) === target;
}
