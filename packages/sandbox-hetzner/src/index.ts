/**
 * The Hetzner Cloud VPS sandbox provider. A thin `CloudBackend` over OpenSSH
 * + the Hetzner Cloud REST API, composed via `@agentbox/sandbox-cloud`'s
 * `createCloudProvider` for the provider-agnostic scaffolding (workspace
 * seeding, ctl launch, state, relay polling, VNC, checkpoints).
 *
 * **Phase 2 status:** the SDK shim (auth + REST client + retry + firewall
 * + egress IP) is wired; `hetznerBackend` is a stub whose per-method bodies
 * throw `notImplemented` until Phase 4 plumbs in SSH ControlMaster +
 * provisioning. The provider is registered so `--provider hetzner` resolves
 * cleanly and the build is honest about what's missing.
 */

import { hetznerPreparedBaseExists } from './base-exists.js';
import type { Provider } from '@agentbox/core';
import type { ProviderModule } from '@agentbox/sandbox-core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import { hetznerBackend, HETZNER_DEFAULT_BOX_IMAGE_REF } from './backend.js';
import { checkHetznerPlacement } from './placement-check.js';
import { cleanupHetznerBakeResources, prepareHetznerProvider } from './prepare.js';
import {
  currentHetznerBaseFingerprintLive,
  currentHetznerBaseFileHashes,
} from './prepared-state.js';
import { ensureHetznerCredentials, setHetznerCredentials } from './credentials.js';
import { doctorChecks, readCredStatusSummary } from './provider-module.js';

const cloudProvider = createCloudProvider(hetznerBackend, {
  defaultResources: { cpu: 2, memory: 4, disk: 40 },
});

export const hetznerProvider: Provider = {
  ...cloudProvider,
  prepare: prepareHetznerProvider,
  cleanupBakeResources: (resources, opts) => cleanupHetznerBakeResources(resources, opts),
  baseFingerprint: () => currentHetznerBaseFingerprintLive(),
};

/** Uniform surface the CLI provider loader resolves this package through. */
export const providerModule: ProviderModule = {
  provider: hetznerProvider,
  backend: hetznerBackend,
  ensureCredentials: ensureHetznerCredentials,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: hetznerPreparedBaseExists,
  setCredentials: setHetznerCredentials,
  currentBaseFingerprintLive: () => currentHetznerBaseFingerprintLive(),
  currentBaseFileHashes: () => currentHetznerBaseFileHashes(),
  checkPlacement: (q) => checkHetznerPlacement(q),
  doctorChecks,
};

export { hetznerBackend, HETZNER_DEFAULT_BOX_IMAGE_REF };
export {
  controlPlanePlacementWarnings,
  defaultServerTypeFor,
  lineOfferedAt,
} from './placement-rules.js';
export { checkHetznerPlacement, hetznerPlacementVerdict } from './placement-check.js';
// Exported so the descriptor's declared default `size` can be asserted against
// the value the backend really falls back to (apps/cli/test/provider-sizes.test.ts).
export { HETZNER_DEFAULT_SERVER_TYPE } from './backend.js';
export { ensureHetznerEnvLoaded } from './env-loader.js';
export {
  ensureHetznerCredentials,
  setHetznerCredentials,
  readHetznerCredStatus,
  secretsPath,
  maskKey,
  type EnsureHetznerCredentialsOptions,
  type HetznerCredStatus,
} from './credentials.js';
export {
  ensureHetznerBaseSnapshot,
  prepareHetzner,
  prepareHetznerProvider,
  type PrepareHetznerOptions,
  type PrepareHetznerResult,
} from './prepare.js';
export {
  generateBoxCloudInit,
  generatePrepareCloudInit,
  generateDerivedPrepareCloudInit,
  controlPlaneCloudInit,
  type BoxCloudInitOptions,
  type PrepareCloudInitOptions,
  type ControlPlaneCloudInitOptions,
} from './cloud-init.js';
export {
  applyControlPlaneConfig,
  CONTROL_PLANE_DEFAULT_LOCATION,
  CONTROL_PLANE_DEFAULT_SERVER_TYPE,
  deployControlPlaneToHetzner,
  destroyControlPlaneOnHetzner,
  updateControlPlaneOnHetzner,
  type ApplyControlPlaneOptions,
  type ControlPlaneDestroyResult,
  type ControlPlaneHetznerDeployOptions,
  type ControlPlaneHetznerDeployResult,
  type ControlPlaneUpdateOptions,
} from './control-plane-deploy.js';
export {
  HUB_DEPLOY_ASSETS,
  findStagedHubDeployRoot,
  hubDeployCandidates,
  resolveHubDeployAssets,
  type HubDeployAsset,
} from './hub-deploy-assets.js';
export {
  RUNTIME_ASSETS,
  candidatesFor,
  findStagedCliRuntimeRoot,
  resolveRuntimeAssets,
  type ResolvedAsset,
  type RuntimeAsset,
} from './runtime-assets.js';
export { mintPrepareKey, mintSshKey, type MintedSshKey } from './ssh-key.js';
export {
  scpDownload,
  scpUpload,
  sshExec,
  sshOptArgs,
  waitForSsh,
  type SshExecOptions,
  type SshExecResult,
  type SshTargetArgs,
} from './ssh-cli.js';
export { pollUntil, type PollOptions } from './poll.js';
export {
  currentHetznerBaseFingerprintLive,
  preparedStatePath,
  readPreparedState,
  writePreparedState,
  updatePreparedState,
  type PreparedBaseSnapshot,
  type PreparedHetznerState,
} from './prepared-state.js';
export {
  makeHetznerClient,
  HetznerApiError,
  DEFAULT_HCLOUD_ENDPOINT,
  type CreateFirewallRequest,
  type CreateServerRequest,
  type HetznerAction,
  type HetznerClient,
  type HetznerFirewall,
  type HetznerFirewallRule,
  type HetznerImage,
  type HetznerServer,
  type HetznerServerStatus,
  type HetznerServerType,
  type HetznerSshKey,
} from './client.js';
export { validateServerChoice, mapHetznerProvisionError, type ServerChoice } from './preflight.js';
export {
  CREATE_EGRESS_HINT,
  INBOUND_EGRESS_HINT,
  REPAIR_EGRESS_HINT,
  SYNC_EGRESS_HINT,
  detectEgressCidr,
  detectEgressIp,
  type DetectEgressIpOptions,
} from './egress-ip.js';
export {
  createPerBoxFirewall,
  deletePerBoxFirewall,
  normalizeSourceCidr,
  boxFirewallRules,
  boxFirewallSources,
  decodeBoxFirewall,
  deviceRuleDescription,
  sshSourcesOf,
  writeBoxFirewall,
  type BoxFirewallSsh,
  type CreateFirewallOptions,
} from './firewall.js';
export { withHetznerRetry, isAttemptTimeout, isRetriable } from './retry.js';
export { BAKED_BY_LABEL, planHetznerReap } from './bake-reap.js';
