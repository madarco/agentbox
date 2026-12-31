/**
 * Pi as a package. Same shape as `@agentbox/agent-opencode`: everything
 * Pi-specific about running it in a box lives here, and `sandbox-docker` /
 * `sandbox-cloud` receive it through their module registries rather than
 * importing it.
 */

import { resolveAgentSpec } from '@agentbox/sandbox-core';
import { requireAgentCredential } from '@agentbox/core';
import {
  extractVolumeAuthToBackup,
  loopbackEndpointNotes,
  registerAgentSyncModule,
  type AgentSyncModule,
} from '@agentbox/sandbox-docker';
import { registerAgentCloudModule, type AgentCloudModule } from '@agentbox/sandbox-cloud';
import { stagePiCredentialsForUpload, stagePiStaticForUpload } from './host-stage.js';
import { buildPiMounts, ensurePiVolume, piSessionInfo, resolvePiVolume } from './docker-sync.js';
import { registerAgentHistoryModule } from '@agentbox/core';
import { piHistoryModule } from './history.js';

/** Pi's docker behavior. No post-sync hook and no expiring credential. */
export const piSyncModule: AgentSyncModule = {
  id: 'pi',
  resolveVolume: (opts) => resolvePiVolume(opts),
  buildMounts: (spec, env) => buildPiMounts(spec, env),
  ensureVolume: async (spec, opts) => {
    const r = await ensurePiVolume(spec, {
      ...opts,
      ...(spec.account === undefined ? {} : { account: spec.account }),
    });
    return {
      created: r.created,
      synced: r.synced,
      notes: await loopbackEndpointNotes('pi', r.loopbackEndpoints),
    };
  },
  sessionInfo: (container) => piSessionInfo(container),
  // Extract-only, same as codex/opencode: no host bind mount and no expiry
  // field, so the helper runs unconditionally and reports nothing copied when
  // there is no volume to read.
  refreshHostBackup: async (image) => {
    // The GENERIC helper plus the registry's own paths, not a `extractPi…`
    // wrapper: there is nothing Pi-specific about copying `auth.json` out of a
    // volume, and a per-agent function is exactly the coupling the sync
    // registry exists to remove.
    const spec = resolveAgentSpec('pi');
    await extractVolumeAuthToBackup({
      volume: spec.dockerVolume,
      image,
      backupFile: requireAgentCredential(spec).hostBackup,
    });
  },
};

/**
 * Pi's cloud behavior: the credential stager, and a static stager that is the
 * generic one plus the loopback-endpoint report. There is no
 * `afterSeed` — unlike OpenCode, Pi keeps no per-box state the host is
 * authoritative for (its model choice lives in the synced `settings.json`).
 */
export const piCloudModule: AgentCloudModule = {
  id: 'pi',
  stageCredentials: () => stagePiCredentialsForUpload(),
  // Its own static stager, not the generic one `stageAllAgentStatic` would
  // fall back to: it dereferences linked skills and an `mcp.json` a dotfile
  // manager made a symlink, and reports host-loopback `models.json` endpoints,
  // which a cloud box cannot reach (#403).
  stageStatic: (o) => stagePiStaticForUpload(o.hostHome ? { hostHome: o.hostHome } : {}),
  // Required by the contract, and genuinely nothing to do: Pi's declared
  // `seeds` place the activity extension and it keeps no per-box state the
  // host owns.
  afterSeed: () => Promise.resolve(),
};

/** Register Pi on both layers. Called by `@agentbox/agent-modules`. */
export function registerPiAgent(): void {
  registerAgentSyncModule(piSyncModule);
  registerAgentCloudModule(piCloudModule);
  registerAgentHistoryModule(piHistoryModule);
}

export * from './docker-sync.js';
export { stagePiCredentialsForUpload, stagePiStaticForUpload } from './host-stage.js';
export { scanPiMcpConfig, type PiMcpScan } from './mcp-notice.js';
export { piStagedItems } from './staged-items.js';
export { piHistoryModule } from './history.js';
