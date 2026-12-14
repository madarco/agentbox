/**
 * The Daytona Cloud sandbox provider. A thin `CloudBackend` over
 * `@daytona/sdk`, composed via `@agentbox/sandbox-cloud`'s `createCloudProvider`
 * for everything provider-agnostic (workspace seeding, ctl launch, state).
 */

import { daytonaPreparedBaseExists } from './base-exists.js';
import type { Provider } from '@agentbox/core';
import type { ProviderModule } from '@agentbox/sandbox-core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import {
  checkDaytonaPlacement,
  DAYTONA_DEFAULT_RESOURCES,
  daytonaBackend,
  DEFAULT_BOX_IMAGE_REF,
} from './backend.js';
import { makeDaytonaCheckpoint } from './checkpoint.js';
import { cleanupDaytonaBakeResources, prepareDaytona } from './prepare.js';
import { currentDaytonaBaseFingerprintLive } from './prepared-state.js';
import { ensureDaytonaCredentials, setDaytonaCredentials } from './credentials.js';
import { doctorChecks, readCredStatusSummary, sizeIgnoredReason } from './provider-module.js';

const cloudProvider = createCloudProvider(daytonaBackend, {
  defaultResources: { ...DAYTONA_DEFAULT_RESOURCES },
});

export const daytonaProvider: Provider = {
  ...cloudProvider,
  prepare: prepareDaytona,
  cleanupBakeResources: (resources, opts) => cleanupDaytonaBakeResources(resources, opts),
  // Overrides the generic cloud checkpoint: a Daytona cold snapshot needs the
  // sandbox stopped, which kills the in-box daemons, so the capture has to
  // reconnect the box afterwards. See `makeDaytonaCheckpoint`.
  checkpoint: makeDaytonaCheckpoint(cloudProvider),
  baseFingerprint: () => currentDaytonaBaseFingerprintLive(),
};

/** Uniform surface the CLI provider loader resolves this package through. */
export const providerModule: ProviderModule = {
  provider: daytonaProvider,
  backend: daytonaBackend,
  ensureCredentials: ensureDaytonaCredentials,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: daytonaPreparedBaseExists,
  setCredentials: setDaytonaCredentials,
  currentBaseFingerprintLive: () => currentDaytonaBaseFingerprintLive(),
  sizeIgnoredReason,
  checkPlacement: (q) => checkDaytonaPlacement(q),
  doctorChecks,
};

export { DAYTONA_DEFAULT_RESOURCES, daytonaBackend, DEFAULT_BOX_IMAGE_REF };
// Exported so the descriptor's declared `sizes` can be asserted against the
// parser that actually accepts them (apps/cli/test/provider-sizes.test.ts).
export { parseDaytonaSize } from './backend.js';
export { resolveDockerfileContext, type DockerfileContext } from './dockerfile-context.js';
export { ensureDaytonaEnvLoaded } from './env-loader.js';
export { currentDaytonaBaseFingerprintLive } from './prepared-state.js';
// Called by the CLI provider registry to gate first-run interactive setup.
// Plain async function — no commander surface — so adding it here doesn't
// pull commander/clack into consumers' type graphs. The full CLI command
// lives at the `./cli` subpath export.
export { ensureDaytonaCredentials, setDaytonaCredentials } from './credentials.js';
export type { EnsureDaytonaCredentialsOptions } from './credentials.js';
export {
  getDaytonaStatus,
  type DaytonaStatus,
  type DaytonaSnapshotSummary,
  type DaytonaVolumeSummary,
} from './status.js';
