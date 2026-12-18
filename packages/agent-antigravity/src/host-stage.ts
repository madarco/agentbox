/**
 * Antigravity's host-side staging.
 *
 * Static config is the generic stager over the registry's `staticPaths`
 * allowlist. The credential stager is agy's own: its token sits one directory
 * below the config root and needs an empty `-session` marker beside it, which a
 * single-file tarball cannot carry.
 */

import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { STATE_DIR } from '@agentbox/config';
import { providerWarning, requireAgentCredential } from '@agentbox/core';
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
import { prepareAntigravityBoxConfig } from './box-config.js';

const CREDENTIAL = requireAgentCredential(resolveAgentSpec('antigravity'));

/** `cache/onboarding.json`, relative to `~/.gemini`: agy writes it when the user finishes its first-run screens. */
export const AGY_ONBOARDING_REL = 'antigravity-cli/cache/onboarding.json';

/** The user's own copy, captured from the docker volume next to the token backup. */
export function antigravityOnboardingBackup(stateDir: string = STATE_DIR): string {
  return join(stateDir, 'antigravity-onboarding.json');
}

/**
 * True for an `onboarding.json` agy wrote after the user finished its
 * first-run screens. Only ever a file agy produced: AgentBox never writes one.
 */
async function onboardingIsComplete(path: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as { onboardingComplete?: unknown };
    return parsed.onboardingComplete === true;
  } catch {
    return false;
  }
}

export interface StageAntigravityOptions {
  hostHome?: string;
}

/**
 * Filtered tarball of `~/.gemini/{antigravity-cli,config}`, extracting into
 * `~/.gemini`, with the host's MCP servers taken out ({@link prepareAntigravityBoxConfig}).
 */
export async function stageAntigravityStaticForUpload(
  opts: StageAntigravityOptions & { target?: AgentPushTarget } = {},
): Promise<StageResult> {
  const configWarnings: string[] = [];
  const staged = await stageAgentStaticForUpload('antigravity', {
    ...(opts.hostHome ? { hostHome: opts.hostHome } : {}),
    ...(opts.target ? { target: opts.target } : {}),
    transform: async (stageDir) => {
      configWarnings.push(...(await prepareAntigravityBoxConfig(stageDir)));
    },
  });
  return {
    ...staged,
    warnings: [...staged.warnings, ...configWarnings.map((w) => providerWarning(w))],
  };
}

/**
 * Tarball holding `antigravity-cli/<token>`, its empty marker and, when the
 * user has one, their own `cache/onboarding.json` (their acceptance of Google's
 * first-run screens, captured from their `agentbox antigravity login`),
 * extracting into `~/.gemini` (the credential's `cloudMountPath`). The source is the
 * `~/.agentbox` backup, else a Linux host's own token; empty when neither is a
 * real login. macOS keeps agy's token in the Keychain, so there the backup
 * (captured from a box after `agentbox antigravity login`) is the only source.
 */
export async function stageAntigravityCredentialsForUpload(
  opts: StageAntigravityOptions = {},
): Promise<StageResult> {
  const hostHome = opts.hostHome ?? homedir();
  // `hostHome` is a test seam; for real, the state dir is where backups live.
  const stateDir = opts.hostHome ? join(hostHome, '.agentbox') : STATE_DIR;
  const candidates = [
    join(stateDir, basename(CREDENTIAL.hostBackup)),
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
  const onboarding = antigravityOnboardingBackup(stateDir);
  if (await onboardingIsComplete(onboarding)) {
    const dest = join(stageDir, AGY_ONBOARDING_REL);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(onboarding, dest);
  }
  const tarballPath = await tarballFromDir(stageDir, 'antigravity-creds');
  return { tarballPath, cleanup: makeCleanup([stageDir, tarballPath]), warnings: [] };
}
