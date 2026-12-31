/**
 * Cross-provider versioning primitives for `~/.agentbox/<provider>-prepared.json`.
 *
 * Each provider records what it has baked (docker image / hetzner snapshot /
 * daytona snapshot) under a per-provider JSON file with a shared `base.*`
 * substructure so the CLI can detect when the on-disk artifact is stale
 * relative to the current CLI's build context.
 *
 * The invalidation key is `base.contextSha256`: a deterministic SHA-256
 * over every file in the build context (Dockerfile + scripts + baked
 * config), keyed by the file's relative path. Two CLIs with the same
 * staged runtime tree produce the same hash; an edit to any baked asset
 * — even a one-byte tweak to `custom-system-CLAUDE.md` — flips it.
 *
 * Checkpoints embed the captured `contextSha256` so restoring an older
 * checkpoint can warn the user that the baked layers predate the current
 * base image.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve as pathResolve } from 'node:path';

import type { ProviderKind } from '@agentbox/config';
import type { AgentSettings } from '@agentbox/core';
import { findAgentSpec } from './sync/registry.js';

/**
 * Providers that bake a `~/.agentbox/<provider>-prepared.json` artifact. The
 * built-in set is the config `ProviderKind`; the `(string & {})` arm keeps
 * autocomplete for those while also admitting an external plugin's open-string
 * provider name (a plugin manages its own prepared-state — see docs/provider-plugins.md).
 */
export type PreparedProviderKind = ProviderKind | (string & {});

/**
 * The cross-provider record. `TImage` is the provider's opaque image
 * identifier: a string tag for docker/daytona, a numeric image id for
 * hetzner. The `TExtra` slot lets a provider attach provider-specific
 * fields (e.g. hetzner's `description` and `projects[]`) without forking
 * the whole shape.
 */
export interface PreparedBaseSnapshot<TImage = string, TExtra = unknown> {
  /** Schema version. Bumped when the on-disk shape changes incompatibly. */
  schema: number;
  base?: {
    /** Provider-opaque image identifier (docker tag | hetzner imageId | daytona snapshot name). */
    imageRef: TImage;
    /** Deterministic SHA-256 of the build context — the invalidation key. */
    contextSha256: string;
    /** Informational: CLI version that produced this artifact. */
    cliVersion: string;
    /** Informational: git short SHA injected at CLI build time (or 'dev'). */
    cliCommit?: string;
    /** ISO timestamp of bake completion. */
    createdAt: string;
    /**
     * Per-file digests of the context this base was baked from (relpath →
     * sha256), so a later `stale` verdict can name the files that changed
     * rather than only reporting that the aggregate hash moved.
     *
     * Optional: records stamped before manifests existed simply lack it, and
     * consumers must degrade to "no manifest recorded, re-bake to enable the
     * diff" rather than inventing one.
     */
    files?: FileManifest;
    /**
     * Digest of the skills the bake staged (`bakeSkillsStamp`), and the machine
     * it was taken on. Kept OUT of `contextSha256` on purpose: that hash is the
     * cross-machine identity bake sharing compares, and skills differ per
     * machine. Skills staleness is judged only by the machine that baked.
     * Absent on records written before skills were tracked.
     */
    skillsDigest?: string;
    skillsHost?: string;
    /**
     * The machine id that baked it. Only that machine's later bakes may delete
     * it when they supersede it (`mayReapSuperseded`): this record also reaches
     * other machines (bake sharing), which must never reap another hub's base.
     */
    bakedBy?: string;
    /** This machine pushed it to its control box, which may boot it: never reaped here. */
    shared?: boolean;
  };
  /** Provider-specific extras (e.g. hetzner's per-project snapshot tier). */
  extras?: TExtra;
}

export function preparedStatePathFor(provider: PreparedProviderKind): string {
  // The name lands in a filename; a plugin's open-string name could otherwise
  // carry a path separator. Provider names are `[a-z0-9-]` by convention — reject
  // anything else rather than resolve outside ~/.agentbox.
  if (!/^[A-Za-z0-9._-]+$/.test(provider)) {
    throw new Error(`invalid provider name for prepared-state: ${JSON.stringify(provider)}`);
  }
  return pathResolve(homedir(), '.agentbox', `${provider}-prepared.json`);
}

/**
 * Read the prepared-state file for `provider`. Returns `null` when the file
 * is missing, malformed, or carries a schema this code doesn't recognise —
 * callers treat all three as "rebuild needed". Sync so it can run from
 * non-async setup paths (mirrors the hetzner helper it generalises).
 */
export function readPreparedStateRaw(provider: PreparedProviderKind): unknown {
  const path = preparedStatePathFor(provider);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Atomic write: write to `<path>.tmp` then rename. `mode: 0o600` because
 * the file is informational but lives alongside `secrets.env` — same dir,
 * same permissions hygiene.
 */
export function writePreparedStateRaw(provider: PreparedProviderKind, state: unknown): void {
  const path = preparedStatePathFor(provider);
  mkdirSync(dirname(path), { recursive: true });
  const body = JSON.stringify(state, null, 2) + '\n';
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  renameSync(tmp, path);
}

export async function sha256OfFile(path: string): Promise<string> {
  const buf = await readFile(path);
  return createHash('sha256').update(buf).digest('hex');
}

export interface ContextFile {
  /**
   * Logical relative path. Used as the canonical key for hash determinism
   * — two stagings with identical contents but different absolute paths
   * must hash the same.
   */
  rel: string;
  /** Absolute path the file is read from. */
  abs: string;
}

/**
 * Deterministic hash over a set of context files. Entries are sorted by
 * `rel` then hashed as `<rel>\0<sha256(file)>\n` lines into a final SHA-256.
 *
 * - Sort order = determinism (the caller can pass files in any order).
 * - NUL separator = no collision between a `rel` ending in hex and the
 *   following digest.
 * - Trailing newline per record = stable framing.
 *
 * Missing files raise — silently skipping would let a partial dev rebuild
 * stamp a hash that doesn't represent what's actually in the image.
 */
export async function computeContextSha256(files: ContextFile[]): Promise<string> {
  return (await computeContextManifest(files)).contextSha256;
}

/** Per-file digests keyed by the canonical `rel` path. */
export type FileManifest = Record<string, string>;

export interface ContextManifest {
  /** The same aggregate hash `computeContextSha256` returns. */
  contextSha256: string;
  /** Every file that fed it, so a later mismatch can name the culprit. */
  files: FileManifest;
}

/**
 * {@link computeContextSha256}, but keeping the per-file digests it folds.
 *
 * The aggregate hash alone can only ever say "the build context changed" — it
 * cannot say *which* file changed, which is the one thing anyone actually wants
 * when a provider reports `stale`. Recording the per-file map at bake time is
 * what makes that diff possible later (see {@link diffFileManifests}); the
 * digests were already being computed here and thrown away.
 *
 * Same shape as `DynamicSyncSet.files` in sync/concerns/dynamic.ts — one
 * relpath→sha256 convention across the codebase.
 */
export async function computeContextManifest(files: ContextFile[]): Promise<ContextManifest> {
  const sorted = [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const outer = createHash('sha256');
  const manifest: FileManifest = {};
  for (const f of sorted) {
    const inner = await sha256OfFile(f.abs);
    manifest[f.rel] = inner;
    outer.update(`${f.rel}\0${inner}\n`);
  }
  return { contextSha256: outer.digest('hex'), files: manifest };
}

export interface FileManifestDiff {
  /** Present in both, different contents — the usual cause of a stale base. */
  changed: { rel: string; from: string; to: string }[];
  /** Only in the current context (a file added since the bake). */
  added: string[];
  /** Only in the baked manifest (a file removed since). */
  removed: string[];
}

/** Pure compare of a baked manifest against the current one. */
export function diffFileManifests(stored: FileManifest, current: FileManifest): FileManifestDiff {
  const changed: FileManifestDiff['changed'] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [rel, to] of Object.entries(current)) {
    const from = stored[rel];
    if (from === undefined) added.push(rel);
    else if (from !== to) changed.push({ rel, from, to });
  }
  for (const rel of Object.keys(stored)) {
    if (current[rel] === undefined) removed.push(rel);
  }
  changed.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  added.sort();
  removed.sort();
  return { changed, added, removed };
}

/** Short form for log lines — first 12 hex chars of a sha256. */
export function shortFingerprint(sha: string): string {
  return sha.slice(0, 12);
}

/** Normalize an agent set so ordering and duplicates can't change the hash. */
export function normalizeAgentSet(agents: readonly string[] | undefined): string[] {
  return [...new Set((agents ?? []).map((a) => a.trim()).filter((a) => a.length > 0))].sort();
}

/** The `AGENTBOX_AGENTS` build-arg / env value for a set (empty string = no agents). */
export function agentSetArg(agents: readonly string[] | undefined): string {
  return normalizeAgentSet(agents).join(',');
}

/** Every agent's declared settings, keyed by agent id. */
export type AgentSettingsMap = Readonly<Record<string, AgentSettings>>;

/**
 * The settings entries that change what a BAKE produces, canonicalised as
 * sorted `<agent>.<key>=<value>` strings.
 *
 * Two filters, both load-bearing. Only settings the agent declared
 * `affectsBake` count — claude's `tui` rides the launch env, and folding it
 * would re-bake a whole image for a renderer flip. And a value equal to its
 * declared default is dropped, so **a default-configured bake keeps the raw
 * context hash**: without that, adding a setting to any agent would invalidate
 * every existing artifact on every provider.
 *
 * An agent the registry doesn't know (a plugin removed after its box was baked)
 * contributes nothing rather than throwing — a fingerprint must not be able to
 * fail a create.
 */
export function bakeSettingsFingerprintInput(settings?: AgentSettingsMap): string[] {
  if (!settings) return [];
  const out: string[] = [];
  for (const [agentId, values] of Object.entries(settings)) {
    const spec = findAgentSpec(agentId);
    for (const declared of spec?.settings ?? []) {
      if (!declared.affectsBake) continue;
      const value = values[declared.key];
      if (value === undefined || value === declared.default) continue;
      out.push(`${agentId}.${declared.key}=${String(value)}`);
    }
  }
  return out.sort();
}

/**
 * Fold a base image's build variant into its context fingerprint, so two images
 * built from the same context but carrying different agents (or a different
 * value for a bake-affecting agent setting) are distinct cache identities.
 *
 * The empty variant — no agents, every setting at its default — is the identity
 * fold, so the plain base keeps the raw context hash and a provider that never
 * passes a variant is unaffected.
 */
export function variantFingerprint(
  baseSha: string,
  variant: { agents?: readonly string[]; agentSettings?: AgentSettingsMap } = {},
): string {
  const agents = agentSetArg(variant.agents);
  const settings = bakeSettingsFingerprintInput(variant.agentSettings);
  if (settings.length === 0 && agents === '') return baseSha;
  const parts: string[] = [...settings];
  if (agents !== '') parts.push(`agents=${agents}`);
  return createHash('sha256')
    .update(`${baseSha}\0${parts.join('\0')}`)
    .digest('hex');
}

/**
 * CLI version stamps set by `apps/cli/src/index.ts` at startup via env vars
 * (the values themselves come from tsup's build-time `define`). Providers
 * record them onto prepared-state files and checkpoint manifests so a stale
 * artifact carries a human-readable hint about which CLI built it.
 *
 * Fallbacks cover the unit-test and unbundled-dev paths (the CLI never
 * loaded, env unset). `unknown` is a sentinel — never a real version.
 */
export interface CliStamp {
  cliVersion: string;
  cliCommit: string;
}

export function readCliStamp(): CliStamp {
  return {
    cliVersion: process.env.AGENTBOX_CLI_VERSION ?? 'unknown',
    cliCommit: process.env.AGENTBOX_CLI_COMMIT ?? 'unknown',
  };
}

/**
 * Canonical map of files that go into the Docker base image build context
 * — every file `Dockerfile.box` COPYs, plus the Dockerfile itself. Two
 * layouts resolve the same logical entries:
 *
 *   - staged: `<contextDir>/<staged>` (production CLI runtime + dev with `apps/cli/runtime/docker`)
 *   - dev:    `<sandboxDockerRoot>/<dev>` (workspace dev, no staged tree)
 *
 * Shared across providers because:
 *   - sandbox-docker uses it to fingerprint its locally-built image.
 *   - sandbox-daytona uses it to fingerprint the snapshot it bakes from the
 *     same Dockerfile.box + the daytona-specific CLAUDE.md overlay.
 *
 * If you add a COPY line to `Dockerfile.box`, add the file here AND in
 * `apps/cli/scripts/stage-runtime.mjs` — failure to do so means the image
 * won't get re-built when that file changes.
 */
export const DOCKER_CONTEXT_FILE_MAP: Record<string, { staged: string; dev: string }> = {
  'Dockerfile.box': { staged: 'Dockerfile.box', dev: 'Dockerfile.box' },
  'ctl/bin.cjs': {
    staged: 'packages/ctl/dist/bin.cjs',
    dev: '../ctl/dist/bin.cjs',
  },
  'share/agentbox-setup/SKILL.md': {
    staged: 'apps/cli/share/agentbox-setup/SKILL.md',
    dev: '../../apps/cli/share/agentbox-setup/SKILL.md',
  },
  'share/agentbox-identity/SKILL.md': {
    staged: 'apps/cli/share/agentbox-identity/SKILL.md',
    dev: '../../apps/cli/share/agentbox-identity/SKILL.md',
  },
  'scripts/agentbox-vnc-start': {
    staged: 'packages/sandbox-docker/scripts/agentbox-vnc-start',
    dev: 'scripts/agentbox-vnc-start',
  },
  'scripts/agentbox-dockerd-start': {
    staged: 'packages/sandbox-docker/scripts/agentbox-dockerd-start',
    dev: 'scripts/agentbox-dockerd-start',
  },
  'scripts/agentbox-checkpoint-cleanup': {
    staged: 'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    dev: 'scripts/agentbox-checkpoint-cleanup',
  },
  'scripts/agentbox-open': {
    staged: 'packages/sandbox-docker/scripts/agentbox-open',
    dev: 'scripts/agentbox-open',
  },
  'scripts/custom-system-CLAUDE.md': {
    staged: 'packages/sandbox-docker/scripts/custom-system-CLAUDE.md',
    dev: 'scripts/custom-system-CLAUDE.md',
  },
  'scripts/claude-managed-settings.json': {
    staged: 'packages/sandbox-docker/scripts/claude-managed-settings.json',
    dev: 'scripts/claude-managed-settings.json',
  },
  'scripts/agentbox-codex-hooks.json': {
    staged: 'packages/sandbox-docker/scripts/agentbox-codex-hooks.json',
    dev: 'scripts/agentbox-codex-hooks.json',
  },
  // These eight were COPY'd by Dockerfile.box and staged by stage-runtime.mjs
  // but missing here, so editing any of them did NOT change the fingerprint and
  // the stale image was reused (or a stale published tag pulled) indefinitely.
  // The guard test now derives the expected set from Dockerfile.box's COPY
  // lines so this cannot drift again.
  'scripts/gh-shim': {
    staged: 'packages/sandbox-docker/scripts/gh-shim',
    dev: 'scripts/gh-shim',
  },
  'scripts/git-shim': {
    staged: 'packages/sandbox-docker/scripts/git-shim',
    dev: 'scripts/git-shim',
  },
  'scripts/agentbox-tool-shim': {
    staged: 'packages/sandbox-docker/scripts/agentbox-tool-shim',
    dev: 'scripts/agentbox-tool-shim',
  },
  'scripts/chromium-resolver': {
    staged: 'packages/sandbox-docker/scripts/chromium-resolver',
    dev: 'scripts/chromium-resolver',
  },
  'scripts/agentbox-sshd-start': {
    staged: 'packages/sandbox-docker/scripts/agentbox-sshd-start',
    dev: 'scripts/agentbox-sshd-start',
  },
  'scripts/agentbox-portless-trust': {
    staged: 'packages/sandbox-docker/scripts/agentbox-portless-trust',
    dev: 'scripts/agentbox-portless-trust',
  },
  'scripts/opencode-agentbox-plugin.js': {
    staged: 'packages/sandbox-docker/scripts/opencode-agentbox-plugin.js',
    dev: 'scripts/opencode-agentbox-plugin.js',
  },
  'scripts/pi-agentbox-extension.js': {
    staged: 'packages/sandbox-docker/scripts/pi-agentbox-extension.js',
    dev: 'scripts/pi-agentbox-extension.js',
  },
  'scripts/antigravity-agentbox-state.cjs': {
    staged: 'packages/sandbox-docker/scripts/antigravity-agentbox-state.cjs',
    dev: 'scripts/antigravity-agentbox-state.cjs',
  },
};

/**
 * Resolve every entry in `fileMap` to an absolute path. Tries `<contextDir>/<staged>`
 * first; falls back to `<devRoot>/<dev>`. Returns `null` if any required file
 * is missing — callers treat that as "can't fingerprint" and skip the
 * cache-hit shortcut. Pure (no I/O beyond `existsSync`), so safe for use
 * from the provider's prepare path.
 */
export function resolveContextFilesFrom(
  fileMap: Record<string, { staged: string; dev: string }>,
  opts: { contextDir: string; devRoot: string },
): ContextFile[] | null {
  const out: ContextFile[] = [];
  for (const [rel, paths] of Object.entries(fileMap)) {
    const candidates = [
      pathResolve(opts.contextDir, paths.staged),
      pathResolve(opts.devRoot, paths.dev),
    ];
    const hit = candidates.find((p) => existsSync(p));
    if (!hit) return null;
    out.push({ rel, abs: hit });
  }
  return out;
}
