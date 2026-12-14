/**
 * Daytona provider's `~/.agentbox/daytona-prepared.json` reader/writer +
 * build-context fingerprinting for the project-scoped base image.
 *
 * The daytona prepare bakes the docker `Dockerfile.box` plus a daytona-
 * specific `custom-system-CLAUDE.md` overlay. The fingerprint covers both
 * — same canonical file map as the docker provider for the dockerfile
 * inputs, plus one extra entry for the daytona overlay.
 *
 * Schema 3 is Daytona v2: `imageRef` is a v2 image id. A schema 1 or 2 file
 * describes Daytona v0 snapshots, which v2 cannot boot, so it reads as "not
 * prepared" and the next create asks for a bake.
 */

import { tryGetMachineId } from '@agentbox/config';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeContextSha256,
  DOCKER_CONTEXT_FILE_MAP,
  readCliStamp,
  readPreparedStateRaw,
  resolveContextFilesFrom,
  writePreparedStateRaw,
  type ContextFile,
  type PreparedBaseSnapshot,
} from '@agentbox/sandbox-core';
import { resolveDaytonaCustomClaudeMd, resolveDockerfileContext } from './dockerfile-context.js';

const SCHEMA = 3 as const;

/** Provider-specific extras of a baked daytona image. */
export interface DaytonaPreparedExtras {
  /** The region the image was built in (its home; boxes boot it from anywhere). */
  imageRegion?: string;
}

/** One baked image for one agent set. */
export interface DaytonaVariantRecord {
  imageRef: string;
  contextSha256?: string;
  /** See `PreparedBaseSnapshot.base.skillsDigest`. */
  skillsDigest?: string;
  skillsHost?: string;
  /** The machine id that baked it: only that machine's bakes reap it (`mayReapSuperseded`). */
  bakedBy?: string;
  /** This machine pushed it to its control box, which may boot it: never reaped here. */
  shared?: boolean;
  createdAt?: string;
  extras?: DaytonaPreparedExtras;
}

export type PreparedDaytonaState = PreparedBaseSnapshot<string, DaytonaPreparedExtras> & {
  /**
   * One record per agent set, keyed by `agentSetArg(agents)` (`''` = the
   * agentless base). Without this the single `base` slot means baking a codex
   * snapshot invalidates the claude one.
   *
   * `base` stays the AGENTLESS base and is mirrored into `variants['']`:
   * provider-generic readers outside this package (the freshness surface, bake
   * sharing, and `prepared-custody.ts`, which pins `base.imageRef` into
   * `box.imageDaytona`) all assume `base` describes the agentless context.
   */
  variants?: Record<string, DaytonaVariantRecord>;
};

/**
 * The record for one variant (`''` = the agentless base), falling back to
 * `base` + top-level `extras` for state written before variants existed.
 */
export function preparedEntryFor(
  state: PreparedDaytonaState | null,
  variant = '',
): DaytonaVariantRecord | undefined {
  const hit = state?.variants?.[variant];
  if (hit) return hit;
  if (variant !== '' || !state?.base) return undefined;
  return {
    imageRef: state.base.imageRef,
    ...(state.base.contextSha256 !== undefined ? { contextSha256: state.base.contextSha256 } : {}),
    ...(state.base.skillsDigest !== undefined ? { skillsDigest: state.base.skillsDigest } : {}),
    ...(state.base.skillsHost !== undefined ? { skillsHost: state.base.skillsHost } : {}),
    ...(state.base.bakedBy !== undefined ? { bakedBy: state.base.bakedBy } : {}),
    ...(state.base.shared ? { shared: true } : {}),
    ...(state.extras ? { extras: state.extras } : {}),
  };
}

/** Does the record for THIS agent set match the current build context? */
export function preparedVariantMatches(
  state: PreparedDaytonaState | null,
  variant: string,
  current: string,
): boolean {
  return preparedEntryFor(state, variant)?.contextSha256 === current;
}

/**
 * Resolve every file that influences the daytona base snapshot: the docker
 * build context (shared map from sandbox-core) plus the daytona-specific
 * CLAUDE.md overlay added by `Image.addLocalFile` in `prepare.ts`.
 *
 * Returns `null` if any file is missing — callers degrade to "always
 * rebuild" rather than stamp a misleading fingerprint.
 */
export function resolveDaytonaContextFiles(): ContextFile[] | null {
  const docker = resolveDockerContextFilesForDaytona();
  if (!docker) return null;
  const overlay = resolveDaytonaCustomClaudeMd();
  if (!overlay) return null;
  return [
    ...docker,
    // Daytona-specific overlay: separate logical name so a docker/daytona
    // CLAUDE.md drift produces different fingerprints (the daytona snapshot
    // contains both files in distinct locations).
    { rel: 'daytona/custom-system-CLAUDE.md', abs: overlay },
  ];
}

/**
 * Just the DOCKER half of the context — no daytona overlay, no seed-schema salt.
 *
 * This is the exact file set (and therefore the exact sha) that CI hashes when
 * it publishes `ghcr.io/madarco/agentbox/box:sha-<...>`, so it — and only it —
 * can name the published image. The linux-vm bake needs that ref because Daytona
 * builds a VM snapshot only from a prebuilt registry image, never a Dockerfile.
 */
export function resolveDockerContextFilesForDaytona(): ContextFile[] | null {
  const ctx = resolveDockerfileContext();
  if (!ctx) return null;
  // sandbox-daytona's package root = parent of src/ or parent of dist/.
  // Mirrors the `resolve(here, '..', '..', '..')` walk in dockerfile-context.ts.
  const here = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(here, '..');
  const monorepoRoot = resolve(here, '..', '..', '..');
  // Docker's dev fallback is anchored at sandbox-docker's root, not
  // sandbox-daytona's, so we pass the monorepo root and prefix the dev
  // paths to walk into packages/sandbox-docker/.
  //
  // Simpler: just point devRoot at sandbox-docker's package root when it
  // exists (legacy monorepo layout).
  const dockerPackageRoot = resolve(monorepoRoot, 'packages', 'sandbox-docker');
  return resolveContextFilesFrom(DOCKER_CONTEXT_FILE_MAP, {
    contextDir: ctx.context,
    devRoot: existsSync(dockerPackageRoot) ? dockerPackageRoot : packageRoot,
  });
}

/**
 * The docker build-context sha — i.e. the tag of the published GHCR box image
 * the linux-vm base boots from.
 *
 * The raw context hash, exactly like the docker pull path (`pullOrBuild`): the
 * published base is AGENTLESS, so there is one image per context and one tag to
 * boot from. It used to be folded per Claude install mode, which forced CI to
 * publish two byte-identical images under two tags.
 */
export async function computeDockerBaseSha(): Promise<string | null> {
  const files = resolveDockerContextFilesForDaytona();
  if (!files) return null;
  return await computeContextSha256(files);
}

export interface DaytonaFingerprint {
  contextSha256: string;
  files: ContextFile[];
}

/**
 * Bumped when the daytona seed-bake BUILD LOGIC changes in a way the
 * context-file fingerprint can't see (the files are unchanged but the emitted
 * Dockerfile steps differ). `relctx-1`: switched from absolute `addLocalFile`
 * COPYs (which silently never landed) to relative `dockerfileCommands` COPYs.
 * Folding it into the fingerprint forces existing snapshots to re-bake once.
 */
// `v2-1`: Daytona v2 — one `buildFromContext` FROM the published box image.
const DAYTONA_SEED_SCHEMA = 'v2-1';

export async function computeDaytonaContextFingerprint(): Promise<DaytonaFingerprint | null> {
  const files = resolveDaytonaContextFiles();
  if (!files) return null;
  const rawSha = await computeContextSha256(files);
  const contextSha256 = createHash('sha256')
    .update(`${rawSha}\0daytona-seed=${DAYTONA_SEED_SCHEMA}`)
    .digest('hex');
  return { contextSha256, files };
}

/**
 * Compute the CURRENT build-context fingerprint for the daytona base snapshot.
 * Side-effect-free wrapper around `computeDaytonaContextFingerprint` that
 * returns just the SHA (or `undefined` when assets can't be resolved). Used
 * by the CLI's `evaluateBaseFreshness` to compare against the stored
 * `daytona-prepared.json.base.contextSha256`.
 */
export async function currentDaytonaBaseFingerprintLive(): Promise<string | undefined> {
  try {
    const fp = await computeDaytonaContextFingerprint();
    if (!fp?.contextSha256) return undefined;
    // The AGENTLESS base: no agent setting folds in, because it installs no
    // agent. Per-agent artifacts get their own `variantFingerprint`.
    return fp.contextSha256;
  } catch {
    return undefined;
  }
}

export function readPreparedDaytonaState(): PreparedDaytonaState | null {
  const raw = readPreparedStateRaw('daytona');
  if (raw === null || typeof raw !== 'object') return null;
  const parsed = raw as Partial<PreparedDaytonaState>;
  // Schema 1/2 = Daytona v0 snapshots: not bootable on v2.
  if (parsed.schema !== SCHEMA) return null;
  return {
    schema: SCHEMA,
    base: parsed.base,
    extras: parsed.extras,
    variants: parsed.variants,
  };
}

export function writePreparedDaytonaState(opts: {
  /**
   * Agent set this bake is for (normalized key; `''` = the agentless base).
   * A variant bake writes ONLY its `variants` entry and leaves `base` alone.
   */
  variant?: string;
  /** The v2 image id. */
  imageRef: string;
  contextSha256: string;
  /** The region the image was built in. */
  imageRegion?: string;
  /** The skills the bake staged (`bakeSkillsStamp`). */
  skillsDigest?: string;
  skillsHost?: string;
  /** The machine id that baked it: only that machine's bakes reap it (`mayReapSuperseded`). */
  bakedBy?: string;
}): void {
  const stamp = readCliStamp();
  const extras: DaytonaPreparedExtras = {
    ...(opts.imageRegion ? { imageRegion: opts.imageRegion } : {}),
  };
  const createdAt = new Date().toISOString();
  const variant = opts.variant ?? '';
  const prior = readPreparedDaytonaState();
  // Who baked it (this machine, unless told): only its later bakes reap it.
  const bakedBy = opts.bakedBy ?? tryGetMachineId();
  const skills = {
    ...(opts.skillsDigest !== undefined ? { skillsDigest: opts.skillsDigest } : {}),
    ...(opts.skillsHost !== undefined ? { skillsHost: opts.skillsHost } : {}),
    ...(bakedBy ? { bakedBy } : {}),
  };
  const entry: DaytonaVariantRecord = {
    imageRef: opts.imageRef,
    contextSha256: opts.contextSha256,
    ...skills,
    createdAt,
    ...(Object.keys(extras).length > 0 ? { extras } : {}),
  };
  const state: PreparedDaytonaState = {
    schema: SCHEMA,
    // `base` (and the top-level `extras` that describe it) is the AGENTLESS
    // base and is only rewritten by an agentless bake. A variant bake that
    // touched it would repoint `box.imageDaytona` — which `prepared-custody.ts`
    // pins from `base.imageRef` — at one agent's snapshot for every box.
    ...(variant === ''
      ? {
          base: {
            imageRef: opts.imageRef,
            contextSha256: opts.contextSha256,
            ...skills,
            cliVersion: stamp.cliVersion,
            cliCommit: stamp.cliCommit,
            createdAt,
          },
          ...(Object.keys(extras).length > 0 ? { extras } : {}),
        }
      : {
          ...(prior?.base ? { base: prior.base } : {}),
          ...(prior?.extras ? { extras: prior.extras } : {}),
        }),
    // Merge, never replace: each agent set keeps its own record, so baking a
    // codex snapshot doesn't invalidate the claude one.
    variants: { ...prior?.variants, [variant]: entry },
  };
  writePreparedStateRaw('daytona', state);
}

/** The agentless base matches when its build-context fingerprint equals the current one. */
export function preparedMatches(state: PreparedDaytonaState | null, current: string): boolean {
  return state?.base?.contextSha256 === current;
}
