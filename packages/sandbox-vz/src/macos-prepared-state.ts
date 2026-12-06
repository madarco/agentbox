/**
 * `~/.agentbox/vz-macos-prepared.json`: what `agentbox prepare --provider vz-macos` baked. The
 * base is a dir under `~/.agentbox/vz/bases/vz-macos/<fingerprint>/` holding the three files a
 * macOS VM needs (`disk.raw`, `aux.img`, `hardware-model`); this record says which one is current.
 * Same shape as the Linux record, so the generic readers (bake freshness, the hub's provider
 * list) read it alike.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FileManifest } from '@agentbox/sandbox-core';
import { macosContextManifest } from './macos-assets.js';

const SCHEMA = 1 as const;

/** The files a base dir must hold for a box to boot from it. */
export const MACOS_BASE_FILES = ['disk.raw', 'aux.img', 'hardware-model'] as const;

export interface PreparedVzMacosBase {
  /** `agentbox-base-vz-macos-<fp12>`: the name pinned to `box.imageVzMacos`. */
  description: string;
  dir: string;
  /** Fingerprint of the darwin install script, its helpers and the ctl bundle. */
  contextSha256: string;
  files?: FileManifest;
  createdAt: string;
  /** The macOS build the base was installed from (e.g. `26B131`) and its version. */
  macosBuild?: string;
  macosVersion?: string;
  /** Allocated bytes of the base disk (sparse). */
  diskBytes?: number;
  bakedBy?: string;
  cliVersion?: string;
  cliCommit?: string;
}

export interface PreparedVzMacosState {
  schema: typeof SCHEMA;
  base?: PreparedVzMacosBase;
}

export function macosPreparedStatePath(home: string = homedir()): string {
  return join(home, '.agentbox', 'vz-macos-prepared.json');
}

export function readMacosPreparedState(home?: string): PreparedVzMacosState {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(macosPreparedStatePath(home), 'utf8'));
  } catch {
    return { schema: SCHEMA };
  }
  if (raw === null || typeof raw !== 'object') return { schema: SCHEMA };
  const parsed = raw as Partial<PreparedVzMacosState>;
  if (parsed.schema !== SCHEMA) return { schema: SCHEMA };
  return { schema: SCHEMA, ...(parsed.base ? { base: parsed.base } : {}) };
}

export function writeMacosPreparedState(state: PreparedVzMacosState, home?: string): void {
  const path = macosPreparedStatePath(home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function macosBaseComplete(dir: string): boolean {
  return MACOS_BASE_FILES.every((f) => existsSync(join(dir, f)));
}

/** The recorded base, only when all its files are still on this Mac. */
export function currentMacosBase(
  state: PreparedVzMacosState = readMacosPreparedState(),
): PreparedVzMacosBase | null {
  const base = state.base;
  if (!base) return null;
  return macosBaseComplete(base.dir) ? base : null;
}

export async function currentVzMacosBaseFingerprintLive(): Promise<string | undefined> {
  try {
    return (await macosContextManifest()).contextSha256;
  } catch {
    return undefined;
  }
}

export async function currentVzMacosBaseFileHashes(): Promise<FileManifest | undefined> {
  try {
    return (await macosContextManifest()).files;
  } catch {
    return undefined;
  }
}

/** `preparedBaseExists` for the provider module. */
export function vzMacosPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const dir = (record as { base?: { dir?: unknown } } | null)?.base?.dir;
  if (typeof dir !== 'string') return Promise.resolve(undefined);
  return Promise.resolve(macosBaseComplete(dir));
}
