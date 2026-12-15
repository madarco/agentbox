/**
 * The remote hubs this machine knows, by name: `~/.agentbox/hubs.json` (0600,
 * written only by the CLI). No secrets live here; a hub's credential is its
 * device token (per URL, `hub-device.ts`) or the shared key `control-plane.env`
 * records for it. `local` is implicit and reserved: always this machine's hub.
 * Multi-hub (docs/plans/multi-hub-plan.md).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { normalizeHubUrl } from './hub-device.js';

export const LOCAL_HUB_NAME = 'local';

export interface RegisteredHub {
  name: string;
  url: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function hubRegistryPath(home: string = homedir()): string {
  return join(home, '.agentbox', 'hubs.json');
}

/** A usable hub name: lowercase letters, digits and dashes, not `local`. Null when fine. */
export function hubNameError(name: string): string | null {
  if (name === LOCAL_HUB_NAME) return '`local` is reserved for the hub on this machine';
  if (!NAME_RE.test(name)) {
    return 'a hub name is 1-32 lowercase letters, digits or dashes, starting with a letter or digit';
  }
  return null;
}

/** The registered hubs, in file order. A missing or unreadable file is an empty list. */
export function readHubRegistry(home: string = homedir()): RegisteredHub[] {
  const path = hubRegistryPath(home);
  if (!existsSync(path)) return [];
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as {
      hubs?: Record<string, { url?: unknown }>;
    };
    const out: RegisteredHub[] = [];
    for (const [name, v] of Object.entries(doc.hubs ?? {})) {
      if (hubNameError(name) !== null || typeof v?.url !== 'string' || !v.url) continue;
      out.push({ name, url: normalizeHubUrl(v.url) });
    }
    return out;
  } catch {
    return [];
  }
}

function writeHubRegistry(hubs: readonly RegisteredHub[], home: string): void {
  const path = hubRegistryPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = {
    version: 1,
    hubs: Object.fromEntries(hubs.map((h) => [h.name, { url: h.url }])),
  };
  const tmp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function findHubByName(name: string, home: string = homedir()): RegisteredHub | null {
  return readHubRegistry(home).find((h) => h.name === name) ?? null;
}

export function findHubByUrl(url: string, home: string = homedir()): RegisteredHub | null {
  const want = normalizeHubUrl(url);
  return readHubRegistry(home).find((h) => h.url === want) ?? null;
}

/**
 * A free name for a hub at `url`: `preferred` when free, else `remote`, else one
 * derived from its host (`116-203-123-112` for `116.203.123.112.sslip.io`).
 */
export function suggestHubName(url: string, preferred?: string, home: string = homedir()): string {
  const taken = new Set(readHubRegistry(home).map((h) => h.name));
  const free = (n: string): boolean => hubNameError(n) === null && !taken.has(n);
  if (preferred && free(preferred)) return preferred;
  if (free('remote')) return 'remote';
  let host = 'hub';
  try {
    host = new URL(url).hostname;
  } catch {
    /* keep `hub` */
  }
  const base =
    host
      .toLowerCase()
      .replace(/\.(sslip|nip)\.io$/, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'hub';
  if (free(base)) return base;
  for (let i = 2; i < 100; i++) if (free(`${base}-${String(i)}`)) return `${base}-${String(i)}`;
  return `hub-${String(Date.now() % 100000)}`;
}

/**
 * Add `url` under `name`. A URL already registered keeps its entry (renamed to
 * `name` when one is given and free); a taken name throws.
 */
export function registerHub(url: string, name?: string, home: string = homedir()): RegisteredHub {
  const normalized = normalizeHubUrl(url);
  const hubs = readHubRegistry(home);
  const existing = hubs.find((h) => h.url === normalized);
  if (existing && (!name || name === existing.name)) return existing;
  if (name) {
    const err = hubNameError(name);
    if (err) throw new Error(err);
    if (hubs.some((h) => h.name === name && h.url !== normalized)) {
      throw new Error(`a hub named ${name} already exists`);
    }
  }
  const finalName = name ?? suggestHubName(normalized, undefined, home);
  const next = hubs.filter((h) => h.url !== normalized);
  next.push({ name: finalName, url: normalized });
  writeHubRegistry(next, home);
  return { name: finalName, url: normalized };
}

export function renameHub(from: string, to: string, home: string = homedir()): RegisteredHub {
  const err = hubNameError(to);
  if (err) throw new Error(err);
  const hubs = readHubRegistry(home);
  const hub = hubs.find((h) => h.name === from);
  if (!hub) throw new Error(`no hub named ${from}`);
  if (hubs.some((h) => h.name === to)) throw new Error(`a hub named ${to} already exists`);
  writeHubRegistry(
    hubs.map((h) => (h.name === from ? { ...h, name: to } : h)),
    home,
  );
  return { name: to, url: hub.url };
}

/** Drop `name`; returns the removed entry, or null when there was none. */
export function unregisterHub(name: string, home: string = homedir()): RegisteredHub | null {
  const hubs = readHubRegistry(home);
  const hub = hubs.find((h) => h.name === name);
  if (!hub) return null;
  writeHubRegistry(
    hubs.filter((h) => h.name !== name),
    home,
  );
  return hub;
}

/**
 * The machine's own hub credentials, as the CLI exported them at startup, before
 * a `--hub` choice re-scoped `process.env` to another hub. A hub or relay daemon
 * spawned during that command is the machine's, so it starts with these.
 * `undefined` in the record: nothing was pinned (no re-scope happened).
 */
const MACHINE_HUB_ENV_KEYS = ['AGENTBOX_HUB_API_KEY', 'AGENTBOX_RELAY_ADMIN_TOKEN'] as const;
let machineHubEnv: Partial<Record<(typeof MACHINE_HUB_ENV_KEYS)[number], string>> | null = null;

export function pinMachineHubEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (machineHubEnv) return;
  machineHubEnv = {};
  for (const k of MACHINE_HUB_ENV_KEYS) if (env[k] !== undefined) machineHubEnv[k] = env[k];
}

/** `env` with the pinned machine credentials put back, for a daemon's spawn env. */
export function withMachineHubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!machineHubEnv) return env;
  const out = { ...env };
  for (const k of MACHINE_HUB_ENV_KEYS) {
    const v = machineHubEnv[k];
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Test seam. */
export function resetMachineHubEnvPin(): void {
  machineHubEnv = null;
}
