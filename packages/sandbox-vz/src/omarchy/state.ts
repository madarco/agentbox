/**
 * `~/.agentbox/vz-omarchy-prepared.json` (the name `preparedStatePathFor('vz-omarchy')` reads):
 * which Omarchy base is current. Same record shape as `vz-prepared.json`, plus the ISO it was
 * installed from. The base disk lives under `~/.agentbox/vz/bases/vz-omarchy/<fingerprint>/`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeContextManifest,
  resolveStagedRuntimeRoot,
  type FileManifest,
} from '@agentbox/sandbox-core';
import {
  findStagedCliRuntimeRoot,
  resolveRuntimeAssets,
  type ResolvedAsset,
} from '@agentbox/sandbox-hetzner';
import { BASE_DISK, type PreparedVzBase } from '../prepared-state.js';
import { OMARCHY_ISO } from './iso.js';

const SELF = dirname(fileURLToPath(import.meta.url));
const SCHEMA = 1 as const;

export const OMARCHY_PROVIDER = 'vz-omarchy' as const;

/**
 * Bumped when the bake's own steps change in a way the assets do not show (the autoinstall
 * config, the LUKS keyfile step, generalisation), so an old base reads as stale.
 */
export const OMARCHY_BAKE_RECIPE = 1;

export interface PreparedOmarchyBase extends PreparedVzBase {
  /** Omarchy version of the pinned ISO the base was installed from. */
  omarchyVersion?: string;
  isoSha256?: string;
}

export interface PreparedOmarchyState {
  schema: typeof SCHEMA;
  base?: PreparedOmarchyBase;
}

export function omarchyPreparedStatePath(home: string = homedir()): string {
  return join(home, '.agentbox', `${OMARCHY_PROVIDER}-prepared.json`);
}

export function readOmarchyPreparedState(home?: string): PreparedOmarchyState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(omarchyPreparedStatePath(home), 'utf8'));
  } catch {
    return { schema: SCHEMA };
  }
  if (raw === null || typeof raw !== 'object') return { schema: SCHEMA };
  const parsed = raw as Partial<PreparedOmarchyState>;
  if (parsed.schema !== SCHEMA) return { schema: SCHEMA };
  return { schema: SCHEMA, ...(parsed.base ? { base: parsed.base } : {}) };
}

export function writeOmarchyPreparedState(state: PreparedOmarchyState, home?: string): void {
  const path = omarchyPreparedStatePath(home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The recorded base, only when its disk is still on this Mac. */
export function currentOmarchyBase(
  state: PreparedOmarchyState = readOmarchyPreparedState(),
): PreparedOmarchyBase | null {
  const base = state.base;
  if (!base) return null;
  return existsSync(join(base.dir, BASE_DISK)) ? base : null;
}

/**
 * The Omarchy-only guest files: `scripts/omarchy/` in the repo, `runtime/vz/omarchy/` in the
 * published CLI (apps/cli/scripts/stage-runtime.mjs).
 */
const OMARCHY_ASSETS = [
  { name: 'install-box-arch.sh', remoteBasename: 'agentbox-install.sh', remoteMode: 0o755 },
  { name: 'agentbox-vnc-start', remoteBasename: 'agentbox-vnc-start', remoteMode: 0o755 },
  { name: 'agentbox-seed', remoteBasename: 'agentbox-seed', remoteMode: 0o755 },
  {
    name: 'agentbox-clipboard-bridge',
    remoteBasename: 'agentbox-clipboard-bridge',
    remoteMode: 0o755,
  },
] as const;

/** Hetzner's assets that the Omarchy ones replace (the Ubuntu script, the Xvnc launcher). */
const REPLACED = new Set(['install-box.sh', 'agentbox-vnc-start']);

function omarchyScriptsDir(): string {
  const staged = resolveStagedRuntimeRoot(SELF, 'vz/omarchy/install-box-arch.sh');
  if (staged) return join(staged, 'vz', 'omarchy');
  let cur = SELF;
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(cur, 'packages', 'sandbox-vz', 'scripts', 'omarchy');
    if (existsSync(join(candidate, 'install-box-arch.sh'))) return candidate;
    const pkgLocal = resolve(cur, 'scripts', 'omarchy');
    if (existsSync(join(pkgLocal, 'install-box-arch.sh'))) return pkgLocal;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  throw new Error(
    'vz-omarchy: cannot find the Omarchy install scripts (runtime/vz/omarchy in the CLI package, ' +
      'or packages/sandbox-vz/scripts/omarchy in the repo)',
  );
}

/**
 * Every file the bake copies into the guest: hetzner's runtime assets (ctl, the shims, the
 * agent configs, the chromium resolver, ...) with the Ubuntu install script and the Xvnc
 * launcher swapped for the Omarchy ones.
 */
export function resolveOmarchyAssets(
  opts: { cliRuntimeRoot?: string; repoRoot?: string } = {},
): ResolvedAsset[] {
  const shared = resolveRuntimeAssets({
    cliRuntimeRoot: opts.cliRuntimeRoot ?? findStagedCliRuntimeRoot(),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
  }).filter((a) => !REPLACED.has(a.name));
  const dir = omarchyScriptsDir();
  const own = OMARCHY_ASSETS.map((a) => {
    const localPath = join(dir, a.name);
    if (!existsSync(localPath)) throw new Error(`vz-omarchy: missing ${localPath}`);
    return { ...a, localPath };
  });
  return [...own, ...shared];
}

/** The base fingerprint: the assets, the pinned ISO and the bake recipe. */
export function omarchyFingerprint(contextSha256: string): string {
  return createHash('sha256')
    .update(`${contextSha256}\n${OMARCHY_ISO.sha256}\nrecipe ${String(OMARCHY_BAKE_RECIPE)}\n`)
    .digest('hex');
}

export async function omarchyManifest(
  assets: ResolvedAsset[] = resolveOmarchyAssets(),
): Promise<{ fingerprint: string; files: FileManifest }> {
  const m = await computeContextManifest(assets.map((a) => ({ rel: a.name, abs: a.localPath })));
  return { fingerprint: omarchyFingerprint(m.contextSha256), files: m.files };
}

/** The CURRENT fingerprint, undefined when the assets cannot be resolved (an unbuilt tree). */
export async function currentOmarchyFingerprintLive(): Promise<string | undefined> {
  try {
    return (await omarchyManifest()).fingerprint;
  } catch {
    return undefined;
  }
}

export async function currentOmarchyFileHashes(): Promise<FileManifest | undefined> {
  try {
    return (await omarchyManifest()).files;
  } catch {
    return undefined;
  }
}
