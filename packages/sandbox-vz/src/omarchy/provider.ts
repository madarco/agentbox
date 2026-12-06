/**
 * The vz-omarchy provider (preview): an Omarchy desktop (Arch + Hyprland) per box, on the vz
 * backend with the Omarchy flavor. Same comms, lifecycle and workspace as `vz`.
 */
import type { Provider } from '@agentbox/core';
import type { CheckResult, ProviderModule } from '@agentbox/sandbox-core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import { makeVzBackend, VZ_DEFAULT_CPUS, VZ_DEFAULT_MEMORY_GB, VZ_DISK_GB } from '../backend.js';
import { doctorChecks as vzDoctorChecks, readCredStatusSummary } from '../provider-module.js';
import { omarchyFlavor } from './flavor.js';
import {
  cleanupVzOmarchyBakeResources,
  prepareVzOmarchyProvider,
  vzOmarchyPreparedBaseExists,
} from './prepare.js';
import {
  currentOmarchyBase,
  currentOmarchyFileHashes,
  currentOmarchyFingerprintLive,
  readOmarchyPreparedState,
} from './state.js';

export const vzOmarchyBackend = makeVzBackend({ flavor: omarchyFlavor() });

export const vzOmarchyProvider: Provider = {
  ...createCloudProvider(vzOmarchyBackend, {
    defaultResources: { cpu: VZ_DEFAULT_CPUS, memory: VZ_DEFAULT_MEMORY_GB, disk: VZ_DISK_GB },
  }),
  prepare: prepareVzOmarchyProvider,
  cleanupBakeResources: (resources, opts) => cleanupVzOmarchyBakeResources(resources, opts),
  baseFingerprint: () => currentOmarchyFingerprintLive(),
};

function omarchyBaseCheck(): CheckResult {
  const state = readOmarchyPreparedState();
  const base = currentOmarchyBase(state);
  if (base) return { label: 'omarchy base', status: 'ok', detail: base.description };
  return {
    label: 'omarchy base',
    status: 'warn',
    detail: state.base ? `${state.base.description} is recorded but its disk is gone` : 'not baked',
    hint: '`agentbox prepare --provider vz-omarchy`',
  };
}

/** The vz host checks, with the Omarchy base in place of the Ubuntu one. */
export async function omarchyDoctorChecks(): Promise<CheckResult[]> {
  // The memory rows cover every vz VM of this Mac; the vz group already shows them.
  const checks = await vzDoctorChecks({ memory: false });
  if (checks.length === 1) return checks;
  return checks.map((c) => (c.label === 'base' ? omarchyBaseCheck() : c));
}

export const omarchyProviderModule: ProviderModule = {
  provider: vzOmarchyProvider,
  backend: vzOmarchyBackend,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: (record) => vzOmarchyPreparedBaseExists(record),
  currentBaseFingerprintLive: () => currentOmarchyFingerprintLive(),
  currentBaseFileHashes: () => currentOmarchyFileHashes(),
  doctorChecks: omarchyDoctorChecks,
};
