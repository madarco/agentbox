/**
 * The Vercel Sandbox provider. A thin `CloudBackend` over `@vercel/sandbox`,
 * composed via `@agentbox/sandbox-cloud`'s `createCloudProvider` for everything
 * provider-agnostic (workspace seeding, ctl/VNC launch, state, relay polling).
 *
 * Three capabilities are overridden on top of the cloud scaffold:
 *   - `prepare`     — bake the base snapshot (Vercel can't build from a Dockerfile).
 *   - `buildAttach` — SDK-streaming tmux bridge (Vercel has no SSH).
 *   - `checkpoint`  — store the Vercel snapshot *id* in the manifest so restore
 *     boots from it (Vercel snapshots are id-addressed, not name-addressed).
 *
 * `launchDockerd: true` — Vercel Sandbox now supports nested containers, so the
 * base snapshot bakes the docker engine and the cloud scaffold auto-starts
 * dockerd on every create/resume (see agentbox-dockerd-start).
 */

import { vercelPreparedBaseExists } from './base-exists.js';
import type { BoxRecord, Provider, ProviderCheckpoint } from '@agentbox/core';
import {
  createCloudProvider,
  currentCloudBaseFingerprint,
  listCloudCheckpoints,
  removeCloudCheckpointDir,
  resolveCloudCheckpoint,
  writeCloudCheckpointManifest,
  checkpointScopeOf,
} from '@agentbox/sandbox-cloud';
import {
  vercelBackend,
  snapshotVercelSandbox,
  deleteVercelSnapshot,
  DEFAULT_BOX_IMAGE_REF,
} from './backend.js';
import { readCliStamp, recordBox, type ProviderModule } from '@agentbox/sandbox-core';
import { cleanupVercelBakeResources, prepareVercelProvider } from './prepare.js';
import { buildVercelAttach } from './build-attach.js';
import { currentVercelBaseFingerprintLive, currentVercelBaseFileHashes } from './prepared-state.js';
import { ensureVercelCredentials, setVercelCredentials } from './credentials.js';
import { doctorChecks, readCredStatusSummary } from './provider-module.js';

const BACKEND_NAME = 'vercel';

const cloudProvider = createCloudProvider(vercelBackend, {
  // Vercel couples RAM to vCPU at 2048 MB/vCPU; disk is a fixed 32 GB NVMe.
  defaultResources: { cpu: 2, memory: 4, disk: 32 },
  launchDockerd: true,
});

/**
 * Vercel-specific checkpoint capability. Unlike the scaffold's default (which
 * stores a caller-chosen snapshot *name*), we capture the opaque Vercel
 * snapshot id and store THAT in the manifest's `snapshotName` field — the cloud
 * create flow passes `manifest.snapshotName` straight to
 * `provision({ snapshot })`, and the Vercel backend boots from it as a snapshot
 * id. (The scaffold's `cloudSnapshotName` project-scoping isn't needed — Vercel
 * snapshot ids are already globally unique.)
 */
const vercelCheckpoint: ProviderCheckpoint = {
  async create(box: BoxRecord, name: string) {
    const scope = checkpointScopeOf(box);
    if (!scope) {
      throw new Error(
        'cloud checkpoint requires the box to have a project root (run `agentbox checkpoint` from inside the project)',
      );
    }
    if (!box.cloud?.sandboxId) {
      throw new Error(`vercel box ${box.name} has no sandboxId — record is malformed`);
    }
    // NOTE: snapshotting stops the source sandbox; persistent mode resumes it
    // on the next call. Surfaced to the user in `agentbox checkpoint` docs.
    const snapshotId = await snapshotVercelSandbox(box.cloud.sandboxId);
    // The box is now stopped — persist it so the fast `agentbox list` path
    // doesn't show a stale `running` after a checkpoint. Best-effort.
    try {
      await recordBox({ ...box, cloud: { ...box.cloud, lastState: 'paused' } });
    } catch {
      // not worth failing the checkpoint over a state-record write
    }
    const info = await writeCloudCheckpointManifest(scope, BACKEND_NAME, name, {
      snapshotName: snapshotId,
      sourceBoxId: box.id,
      sourceBoxName: box.name,
      baseProvider: BACKEND_NAME,
      baseFingerprint: currentCloudBaseFingerprint(BACKEND_NAME),
      cliVersion: readCliStamp().cliVersion,
    });
    return { ref: info.name };
  },
  async list(projectRoot: string) {
    const entries = await listCloudCheckpoints(projectRoot, BACKEND_NAME);
    return entries.map((e) => ({ ref: e.name, createdAt: e.manifest.createdAt }));
  },
  async remove(projectRoot: string, ref: string) {
    const entry = await resolveCloudCheckpoint(projectRoot, BACKEND_NAME, ref);
    if (!entry) return;
    try {
      await deleteVercelSnapshot(entry.manifest.snapshotName);
    } catch {
      // best-effort: drop the local manifest even if the remote delete failed
      // (network/perms/already-gone) so the user isn't left with a dead pointer.
    }
    await removeCloudCheckpointDir(projectRoot, BACKEND_NAME, ref);
  },
};

export const vercelProvider: Provider = {
  ...cloudProvider,
  prepare: prepareVercelProvider,
  cleanupBakeResources: (resources, opts) => cleanupVercelBakeResources(resources, opts),
  buildAttach: buildVercelAttach,
  checkpoint: vercelCheckpoint,
  baseFingerprint: () => currentVercelBaseFingerprintLive(),
};

/** Uniform surface the CLI provider loader resolves this package through. */
export const providerModule: ProviderModule = {
  provider: vercelProvider,
  backend: vercelBackend,
  ensureCredentials: ensureVercelCredentials,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: vercelPreparedBaseExists,
  setCredentials: setVercelCredentials,
  currentBaseFingerprintLive: () => currentVercelBaseFingerprintLive(),
  currentBaseFileHashes: () => currentVercelBaseFileHashes(),
  doctorChecks,
};

export { vercelBackend, DEFAULT_BOX_IMAGE_REF };
// Exported so the descriptor's declared `sizes` can be asserted against the
// parser that actually accepts them (apps/cli/test/provider-sizes.test.ts).
export { parseVercelVcpus, VERCEL_DEFAULT_VCPUS } from './backend.js';
export { ensureVercelEnvLoaded, reloadVercelEnv } from './env-loader.js';
export { ensureVercelCredentials, setVercelCredentials } from './credentials.js';
export type { EnsureVercelCredentialsOptions } from './credentials.js';
export {
  readVercelCredStatus,
  resolveVercelApiAuth,
  secretsPath,
  maskKey,
  type VercelCredStatus,
} from './credentials.js';
export {
  getProject,
  createGitProject,
  deleteProject,
  patchProjectSettings,
  projectHasEnv,
  upsertProjectEnv,
  createGitDeployment,
  getDeployment,
  getProductionAlias,
  type VercelProjectFull,
  type CreateGitProjectInput,
  type CreateGitDeploymentInput,
  type DeploymentStatus,
  type VercelEnvVar,
} from './vercel-rest.js';
export {
  prepareVercel,
  prepareVercelProvider,
  type PrepareVercelOptions,
  type PrepareVercelResult,
} from './prepare.js';
export {
  currentVercelBaseFingerprintLive,
  ensureVercelBaseSnapshot,
  preparedStatePath,
  preparedEntryFor,
  readPreparedState,
  writePreparedState,
  updatePreparedState,
  type PreparedVercelState,
  type PreparedVercelBase,
} from './prepared-state.js';
export {
  RUNTIME_ASSETS,
  candidatesFor,
  resolveRuntimeAssets,
  findStagedCliRuntimeRoot,
  type RuntimeAsset,
  type ResolvedAsset,
} from './runtime-assets.js';
export { buildVercelAttach } from './build-attach.js';
