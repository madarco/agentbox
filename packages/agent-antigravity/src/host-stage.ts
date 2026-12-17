/**
 * Antigravity's host-side staging.
 *
 * Static config is the generic stager over the registry's `staticPaths`
 * allowlist. The credential stager is agy's own: its token sits one directory
 * below the config root and needs an empty `-session` marker beside it, which a
 * single-file tarball cannot carry.
 */

import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { requireAgentCredential } from '@agentbox/core';
import type { AgentPushTarget } from '@agentbox/core';
import {
  emptyResult,
  makeCleanup,
  mkStageDir,
  resolveAgentSpec,
  stageAgentStaticForUpload,
  tarballFromDir,
  type StageResult,
} from '@agentbox/sandbox-core';
import { antigravityTokenIsReal } from './auth-shape.js';

const CREDENTIAL = requireAgentCredential(resolveAgentSpec('antigravity'));

export interface StageAntigravityOptions {
  hostHome?: string;
}

/** Filtered tarball of `~/.gemini/{antigravity-cli,config}`, extracting into `~/.gemini`. */
export function stageAntigravityStaticForUpload(
  opts: StageAntigravityOptions & { target?: AgentPushTarget } = {},
): Promise<StageResult> {
  return stageAgentStaticForUpload('antigravity', {
    ...(opts.hostHome ? { hostHome: opts.hostHome } : {}),
    ...(opts.target ? { target: opts.target } : {}),
  });
}

/**
 * Tarball holding `antigravity-cli/<token>` and its empty marker, extracting
 * into `~/.gemini` (the credential's `cloudMountPath`). The source is the
 * `~/.agentbox` backup, else a Linux host's own token; empty when neither is a
 * real login. macOS keeps agy's token in the Keychain, so there the backup
 * (captured from a box after `agentbox antigravity login`) is the only source.
 */
export async function stageAntigravityCredentialsForUpload(
  opts: StageAntigravityOptions = {},
): Promise<StageResult> {
  const hostHome = opts.hostHome ?? homedir();
  const candidates = [
    join(hostHome, '.agentbox', 'antigravity-credentials.json'),
    join(hostHome, '.gemini', CREDENTIAL.boxRelPath),
  ];
  let source: string | null = null;
  for (const c of candidates) {
    if (await antigravityTokenIsReal(c)) {
      source = c;
      break;
    }
  }
  if (source === null) return emptyResult();

  const stageDir = await mkStageDir('antigravity-creds');
  const token = join(stageDir, CREDENTIAL.boxRelPath);
  await mkdir(dirname(token), { recursive: true });
  await copyFile(source, token);
  await chmod(token, 0o600);
  for (const name of CREDENTIAL.companions ?? []) {
    await writeFile(join(dirname(token), name), '', { mode: 0o600 });
  }
  const tarballPath = await tarballFromDir(stageDir, 'antigravity-creds');
  return { tarballPath, cleanup: makeCleanup([stageDir, tarballPath]), warnings: [] };
}
