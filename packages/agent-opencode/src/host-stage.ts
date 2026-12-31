/**
 * OpenCode's host-side staging.
 *
 * Two of these are more than a copy — the credentials tarball prefers a cloud
 * backup over the host's real `auth.json`, and the model-state tarball ships a
 * single file from a different tree — so they cannot be expressed as
 * `staticPaths` data. The static one IS pure data; it stays here beside its
 * siblings rather than being the one opencode stager living somewhere else.
 *
 * These lived in `sandbox-core/src/sync/host-stage.ts` while the published SDK
 * exported them by name. SDK v3 replaced the three per-agent stagers with
 * `stageAllAgentStatic`, which reaches an agent's own through
 * `AgentCloudModule.stageStatic` — so the last reason to keep them in a shared
 * layer that must not know about agents is gone. The rsync/tar primitives they
 * use are still exported from `sandbox-core`.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { formatLoopbackUnreachable, providerWarning, scanLoopbackJsonFiles } from '@agentbox/core';
import { join } from 'node:path';
import {
  emptyResult,
  pathExists,
  stageAgentStaticForUpload,
  stageSingleFileTarball,
  type StageResult,
} from '@agentbox/sandbox-core';
import { mergeOpencodeAuth } from './auth-merge.js';
import { opencodeEndpointFiles } from './endpoints.js';
import { stripOpencodeMcpInDir } from './mcp-strip.js';

export interface StageOpencodeOptions {
  hostHome?: string;
}

/**
 * Filtered tarball of opencode static config. Layout extracts into
 * `/home/vscode/.local/share/opencode/`:
 *
 *   ./<data files>            ← from ~/.local/share/opencode/ (minus auth.json)
 *   ./config/<config files>   ← from ~/.config/opencode/
 *
 * Both sources, their `relocToSubpath` and their excludes are registry data, so
 * this is the generic stager with nothing added. `auth.json` and the two-way
 * state tree ship separately (their own variants below).
 */
export async function stageOpencodeStaticForUpload(
  opts: StageOpencodeOptions = {},
): Promise<StageResult> {
  const stripWarnings: string[] = [];
  const staged = await stageAgentStaticForUpload('opencode', {
    ...opts,
    transform: async (stageDir) => {
      stripWarnings.push(...(await stripOpencodeMcpInDir(join(stageDir, 'config'))).warnings);
    },
  });
  // Reported, never rewritten: a cloud box has no route back to this machine (#403).
  const endpoints = await scanLoopbackJsonFiles(opencodeEndpointFiles(opts.hostHome ?? homedir()));
  return {
    ...staged,
    warnings: [
      ...staged.warnings,
      ...stripWarnings.map((w) => providerWarning(w)),
      ...endpoints.map((e) => providerWarning(formatLoopbackUnreachable('opencode', e))),
    ],
  };
}

/**
 * Tarball with **only** `auth.json`: the cloud backup
 * `~/.agentbox/opencode-credentials.json` merged with the host's real
 * `~/.local/share/opencode/auth.json` by {@link mergeOpencodeAuth}, so a login
 * the host renewed later is not shadowed by an older backup. Returns an empty
 * result when neither exists.
 */
export async function stageOpencodeCredentialsForUpload(
  opts: StageOpencodeOptions = {},
): Promise<StageResult> {
  const hostHome = opts.hostHome ?? homedir();
  // Derived from hostHome so tests stay hermetic; production matches
  // OPENCODE_CREDENTIALS_BACKUP_FILE.
  const cloudBackup = join(hostHome, '.agentbox', 'opencode-credentials.json');
  const hostAuth = join(hostHome, '.local', 'share', 'opencode', 'auth.json');
  const merged = mergeOpencodeAuth([await readOrNull(cloudBackup), await readOrNull(hostAuth)]);
  if (merged === null) {
    // Present but not JSON: ship it as before and let opencode say so.
    if (await pathExists(cloudBackup)) {
      return stageSingleFileTarball('opencode-creds', cloudBackup, 'auth.json');
    }
    if (await pathExists(hostAuth)) {
      return stageSingleFileTarball('opencode-creds', hostAuth, 'auth.json');
    }
    return emptyResult();
  }
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-opencode-auth-'));
  try {
    const file = join(dir, 'auth.json');
    await writeFile(file, merged, { mode: 0o600 });
    return await stageSingleFileTarball('opencode-creds', file, 'auth.json');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Tarball with **only** the selected-model state (`model.json`, sourced from
 * `~/.local/state/opencode/model.json`). Extracts to a box's state dir so a
 * fresh box inherits the host's active model instead of OpenCode's default.
 * Returns an empty result when the host has never picked a model.
 */
export async function stageOpencodeStateForUpload(
  opts: StageOpencodeOptions = {},
): Promise<StageResult> {
  const hostHome = opts.hostHome ?? homedir();
  const hostModel = join(hostHome, '.local', 'state', 'opencode', 'model.json');
  if (!(await pathExists(hostModel))) return emptyResult();
  return stageSingleFileTarball('opencode-state', hostModel, 'model.json');
}
