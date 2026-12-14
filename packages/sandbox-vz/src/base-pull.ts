/**
 * Pulling a published vz base (plan Phase 9), the way docker pulls its box image before building:
 * `prepare --provider vz`, and a create that finds no base, ask the registry for the artifact
 * tagged with the current fingerprint and bake locally only when it is not there. Runs where the
 * bake runs, in the hub worker, never in the CLI.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BOX_IMAGE_REGISTRY,
  computeContextManifest,
  isPublishedVzBase,
  readCliStamp,
  vzBaseRefFor,
  type FileManifest,
  type PublishedVzBase,
} from '@agentbox/sandbox-core';
import {
  findStagedCliRuntimeRoot,
  resolveRuntimeAssets,
  type ResolvedAsset,
} from '@agentbox/sandbox-hetzner';
import { isProcessAlive } from './helper-client.js';
import { pullVzBase, type PullVzBaseResult } from './base-artifact.js';
import { vzBaseDir, vzHome } from './paths.js';
import { BASE_DISK, type PreparedVzBase } from './prepared-state.js';

export interface VzBaseBuildContext {
  fingerprint: string;
  files: FileManifest;
  assets: ResolvedAsset[];
}

/**
 * The inputs a base is built from and their fingerprint: the same chain the local bake hashes,
 * so CI tags the artifact with the fingerprint `prepare` computes on the Mac.
 */
export async function vzBaseBuildContext(
  provider: PublishedVzBase,
  opts: { cliRuntimeRoot?: string; repoRoot?: string } = {},
): Promise<VzBaseBuildContext> {
  if (!isPublishedVzBase(provider)) throw new Error(`${String(provider)} bases are not published`);
  const assets = resolveRuntimeAssets({
    cliRuntimeRoot: opts.cliRuntimeRoot ?? findStagedCliRuntimeRoot(),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
  });
  const m = await computeContextManifest(assets.map((a) => ({ rel: a.name, abs: a.localPath })));
  return { fingerprint: m.contextSha256, files: m.files, assets };
}

/** Where blobs of an interrupted pull wait for the next attempt. */
export function vzPullsDir(home?: string): string {
  return join(vzHome(home), 'pulls');
}

export interface PullPublishedVzBaseOptions {
  provider: PublishedVzBase;
  fingerprint: string;
  /** The registry repo (`box.imageRegistry`); must be non-empty. */
  registry: string;
  home: string;
  /** The base name to record; default `agentbox-base-<provider>-<fp12>`, the bake's own. */
  description?: string;
  /** Records the pulled base as current (the provider's prepared-state writer). */
  record: (base: PreparedVzBase) => void;
  /** The current base, removed once the pulled one is recorded (when it lives under vz home). */
  existing?: PreparedVzBase | null;
  /** Reads the current base under the lock, so a pull another process finished is reused. */
  current?: () => PreparedVzBase | null;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** How long to wait for another process's pull of the same base. */
  lockWaitMs?: number;
}

/**
 * Pull the published base for `fingerprint` and record it. Null when the registry has none (the
 * caller bakes); throws on a failed download, which the caller also answers with a bake.
 */
export async function pullPublishedVzBase(
  opts: PullPublishedVzBaseOptions,
): Promise<PreparedVzBase | null> {
  const log = opts.log ?? (() => {});
  const fp16 = opts.fingerprint.slice(0, 16);
  const ref = vzBaseRefFor(opts.provider, opts.fingerprint, opts.registry);
  const pulls = vzPullsDir(opts.home);
  await mkdir(pulls, { recursive: true, mode: 0o700 });
  const release = await acquireLock(
    join(pulls, `${opts.provider}-${fp16}.lock`),
    opts.lockWaitMs ?? 30 * 60_000,
    log,
  );
  try {
    const now = opts.current?.();
    if (now && now.contextSha256 === opts.fingerprint) {
      log(`base ${now.description} is already here (another job pulled it)`);
      return now;
    }
    log(`pulling ${ref}`);
    const started = Date.now();
    const baseDir = vzBaseDir(opts.provider, fp16, opts.home);
    const tmp = `${baseDir}.pull`;
    await mkdir(resolve(baseDir, '..'), { recursive: true, mode: 0o700 });
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    let r: PullVzBaseResult;
    try {
      r = await pullVzBase({
        ref,
        provider: opts.provider,
        contextSha256: opts.fingerprint,
        stagingDir: join(pulls, `${opts.provider}-${fp16}`),
        disk: join(tmp, BASE_DISK),
        onLog: log,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      throw err;
    }
    if (r.status === 'missing') {
      await rm(tmp, { recursive: true, force: true });
      log(`no published base: ${r.reason}`);
      return null;
    }
    const aside = existsSync(baseDir) ? `${baseDir}.old-${randomBytes(3).toString('hex')}` : null;
    if (aside) await rename(baseDir, aside);
    await rename(tmp, baseDir);
    const cli = readCliStamp();
    const base: PreparedVzBase = {
      description:
        opts.description ?? `agentbox-base-${opts.provider}-${opts.fingerprint.slice(0, 12)}`,
      dir: baseDir,
      contextSha256: opts.fingerprint,
      ...(r.config.files ? { files: r.config.files } : {}),
      createdAt: new Date().toISOString(),
      ...(r.config.imageSha256 ? { imageSha256: r.config.imageSha256 } : {}),
      diskBytes: (await stat(join(baseDir, BASE_DISK))).size,
      pulledFrom: ref,
      cliVersion: cli.cliVersion,
      cliCommit: cli.cliCommit,
    };
    opts.record(base);
    if (aside) await rm(aside, { recursive: true, force: true });
    const old = opts.existing;
    if (old && resolve(old.dir) !== resolve(baseDir) && isUnder(old.dir, vzHome(opts.home))) {
      await rm(old.dir, { recursive: true, force: true });
      log(`removed the superseded base ${old.description}`);
    }
    log(
      `pulled ${base.description} in ${String(Math.round((Date.now() - started) / 1000))} s ` +
        `(${mib(r.downloadedBytes)} downloaded, ${mib(r.writtenBytes)} written)`,
    );
    return base;
  } finally {
    await release();
  }
}

function isUnder(dir: string, root: string): boolean {
  return resolve(dir).startsWith(`${resolve(root)}/`);
}

function mib(n: number): string {
  return `${String(Math.round(n / 1024 / 1024))} MiB`;
}

/**
 * A lock dir with the owner's pid inside: the hub runs each job in its own process, so a prepare
 * and a create (or two creates) can pull the same base at once. A lock whose owner died is taken
 * over.
 */
async function acquireLock(
  dir: string,
  waitMs: number,
  log: (line: string) => void,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs;
  let said = false;
  for (;;) {
    try {
      await mkdir(dir);
      await writeFile(join(dir, 'pid'), `${String(process.pid)}\n`);
      return () => rm(dir, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const pid = Number((await readFile(join(dir, 'pid'), 'utf8').catch(() => '')).trim());
    // No pid yet is a lock being taken right now, unless it has been that way for a while.
    const age = Date.now() - ((await stat(dir).catch(() => null))?.mtimeMs ?? Date.now());
    if (pid ? !isProcessAlive(pid) : age > 10_000) {
      await rm(dir, { recursive: true, force: true });
      continue;
    }
    if (!pid) {
      await delay(200);
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`vz: another process (pid ${String(pid)}) is still pulling this base`);
    }
    if (!said) {
      log(`waiting for another job's pull of the same base (pid ${String(pid)})`);
      said = true;
    }
    await delay(2000);
  }
}

/**
 * The registry a pull goes to: `box.imageRegistry` when given (empty disables pulling), else the
 * published default. Null means bake locally.
 */
export function vzPullRegistry(opts: { allowPull?: boolean; registry?: string }): string | null {
  if (opts.allowPull === false) return null;
  const r = opts.registry ?? BOX_IMAGE_REGISTRY;
  return r.trim() === '' ? null : r.trim();
}
