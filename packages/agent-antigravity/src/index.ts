/**
 * Antigravity (`agy`) as a package, same shape as `@agentbox/agent-pi`: what is
 * agy-specific about running it in a box lives here, and `sandbox-docker` /
 * `sandbox-cloud` receive it through their module registries.
 */

import { requireAgentCredential } from '@agentbox/core';
import { resolveAgentSpec } from '@agentbox/sandbox-core';
import {
  extractVolumeAuthToBackup,
  registerAgentSyncModule,
  type AgentSyncModule,
} from '@agentbox/sandbox-docker';
import { registerAgentCloudModule, type AgentCloudModule } from '@agentbox/sandbox-cloud';
import {
  stageAntigravityCredentialsForUpload,
  stageAntigravityStaticForUpload,
} from './host-stage.js';
import {
  AGY_TOKEN_REL,
  antigravitySessionInfo,
  buildAntigravityMounts,
  ensureAntigravityVolume,
  resolveAntigravityVolume,
} from './docker-sync.js';

export const antigravitySyncModule: AgentSyncModule = {
  id: 'antigravity',
  resolveVolume: (opts) => resolveAntigravityVolume(opts),
  buildMounts: (spec, env) => buildAntigravityMounts(spec, env),
  ensureVolume: async (spec, opts) => {
    const r = await ensureAntigravityVolume(spec, opts);
    return { created: r.created, synced: r.synced, notes: r.notes };
  },
  sessionInfo: (container) => antigravitySessionInfo(container),
  // The volume's token -> `~/.agentbox/antigravity-credentials.json`, the
  // source every cloud box is seeded from (macOS has no token file to read).
  refreshHostBackup: async (image) => {
    const spec = resolveAgentSpec('antigravity');
    await extractVolumeAuthToBackup({
      volume: spec.dockerVolume,
      image,
      backupFile: requireAgentCredential(spec).hostBackup,
      relPath: AGY_TOKEN_REL,
    });
  },
};

export const antigravityCloudModule: AgentCloudModule = {
  id: 'antigravity',
  stageCredentials: () => stageAntigravityCredentialsForUpload(),
  stageStatic: () => stageAntigravityStaticForUpload(),
  afterSeed: () => Promise.resolve(),
};

/** Register Antigravity on both layers. Called by `@agentbox/agent-modules`. */
export function registerAntigravityAgent(): void {
  registerAgentSyncModule(antigravitySyncModule);
  registerAgentCloudModule(antigravityCloudModule);
}

export * from './docker-sync.js';
export {
  stageAntigravityCredentialsForUpload,
  stageAntigravityStaticForUpload,
} from './host-stage.js';
export { antigravityTokenIsReal } from './auth-shape.js';
export { antigravityStagedItems } from './staged-items.js';
