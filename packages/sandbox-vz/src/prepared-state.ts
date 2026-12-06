/**
 * `~/.agentbox/vz-prepared.json`: what `agentbox prepare --provider vz` baked. The base disk lives
 * under `~/.agentbox/vz/bases/vz/<fingerprint>/disk.raw`; this record says which one is current.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  computeContextManifest,
  computeContextSha256,
  type FileManifest,
} from '@agentbox/sandbox-core';
import { findStagedCliRuntimeRoot, resolveRuntimeAssets } from '@agentbox/sandbox-hetzner';

const SCHEMA = 1 as const;

export interface PreparedVzBase {
  /** `agentbox-base-vz-<fp12>`: the name pinned to `box.imageVz`. */
  description: string;
  /** Absolute path of the base dir holding `disk.raw`. */
  dir: string;
  /** Build-context fingerprint (the install script and the runtime assets). */
  contextSha256: string;
  files?: FileManifest;
  createdAt: string;
  /** sha256 of the Ubuntu cloud image the base was built from. */
  imageSha256?: string;
  /** Apparent size of the base disk in bytes. */
  diskBytes?: number;
  bakedBy?: string;
  /** The artifact this base was pulled from; absent for a base baked on this Mac. */
  pulledFrom?: string;
  cliVersion?: string;
  cliCommit?: string;
}

export interface PreparedVzState {
  schema: typeof SCHEMA;
  base?: PreparedVzBase;
}

/**
 * The same file `preparedStatePathFor('vz')` names, which the generic readers (bake freshness,
 * the hub's provider list) open. `home` lets the backend's injected home reach it too.
 */
export function preparedStatePath(home: string = homedir()): string {
  return join(home, '.agentbox', 'vz-prepared.json');
}

export function readPreparedState(home?: string): PreparedVzState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(preparedStatePath(home), 'utf8'));
  } catch {
    return { schema: SCHEMA };
  }
  if (raw === null || typeof raw !== 'object') return { schema: SCHEMA };
  const parsed = raw as Partial<PreparedVzState>;
  if (parsed.schema !== SCHEMA) return { schema: SCHEMA };
  return { schema: SCHEMA, ...(parsed.base ? { base: parsed.base } : {}) };
}

export function writePreparedState(state: PreparedVzState, home?: string): void {
  const path = preparedStatePath(home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export const BASE_DISK = 'disk.raw';

/** The recorded base, only when its disk is still on this Mac. */
export function currentBase(state: PreparedVzState = readPreparedState()): PreparedVzBase | null {
  const base = state.base;
  if (!base) return null;
  return existsSync(join(base.dir, BASE_DISK)) ? base : null;
}

function assetEntries(): { rel: string; abs: string }[] {
  const assets = resolveRuntimeAssets({ cliRuntimeRoot: findStagedCliRuntimeRoot() });
  return assets.map((a) => ({ rel: a.name, abs: a.localPath }));
}

/**
 * The CURRENT build-context fingerprint, the same chain `prepare` hashes. Undefined when the
 * runtime assets cannot be resolved (a dev tree without a build).
 */
export async function currentVzBaseFingerprintLive(): Promise<string | undefined> {
  try {
    return await computeContextSha256(assetEntries());
  } catch {
    return undefined;
  }
}

export async function currentVzBaseFileHashes(): Promise<FileManifest | undefined> {
  try {
    return (await computeContextManifest(assetEntries())).files;
  } catch {
    return undefined;
  }
}
