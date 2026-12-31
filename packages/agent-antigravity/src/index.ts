/**
 * Antigravity (`agy`) as a package, same shape as `@agentbox/agent-pi`: what is
 * agy-specific about running it in a box lives here, and `sandbox-docker` /
 * `sandbox-cloud` receive it through their module registries.
 */

import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { registerAgentSyncModule, type AgentSyncModule } from '@agentbox/sandbox-docker';
import { registerAgentCloudModule, type AgentCloudModule } from '@agentbox/sandbox-cloud';
import { registerAgentHistoryModule } from '@agentbox/core';
import { antigravityHistoryModule } from './history.js';
import {
  stageAntigravityCredentialsForUpload,
  stageAntigravityStaticForUpload,
} from './host-stage.js';
import {
  antigravitySessionInfo,
  captureAntigravityLoginToBackup,
  buildAntigravityMounts,
  ensureAntigravityVolume,
  resolveAntigravityVolume,
} from './docker-sync.js';

export const antigravitySyncModule: AgentSyncModule = {
  id: 'antigravity',
  resolveVolume: (opts) => resolveAntigravityVolume(opts),
  buildMounts: (spec, env) => buildAntigravityMounts(spec, env),
  ensureVolume: async (spec, opts) => {
    const r = await ensureAntigravityVolume(spec, {
      ...opts,
      ...(spec.account === undefined ? {} : { account: spec.account }),
    });
    return { created: r.created, synced: r.synced, notes: r.notes };
  },
  sessionInfo: (container) => antigravitySessionInfo(container),
  refreshHostBackup: async (image) => {
    await captureAntigravityLoginToBackup(resolveAgentSpec('antigravity').dockerVolume, image);
  },
};

export const antigravityCloudModule: AgentCloudModule = {
  id: 'antigravity',
  stageCredentials: () => stageAntigravityCredentialsForUpload(),
  // A named login: its stored token, the empty marker and the user's own
  // onboarding.json (a single-file tarball would drop the last two).
  stageAccountCredentials: (secretPath) => stageAntigravityCredentialsForUpload({ secretPath }),
  stageStatic: () => stageAntigravityStaticForUpload(),
  afterSeed: () => Promise.resolve(),
};

/** Register Antigravity on both layers. Called by `@agentbox/agent-modules`. */
export function registerAntigravityAgent(): void {
  registerAgentSyncModule(antigravitySyncModule);
  registerAgentCloudModule(antigravityCloudModule);
  registerAgentHistoryModule(antigravityHistoryModule);
}

export * from './docker-sync.js';
export {
  AGY_ONBOARDING_REL,
  antigravityOnboardingBackup,
  antigravityOnboardingSource,
  stageAntigravityCredentialsForUpload,
  stageAntigravityOnboardingForUpload,
  stageAntigravityStaticForUpload,
} from './host-stage.js';
export { antigravityTokenIsReal } from './auth-shape.js';
export { antigravityStagedItems } from './staged-items.js';
export { antigravityHistoryModule, antigravityLineRecords } from './history.js';
