/**
 * The vz provider: Linux VMs on this Mac through Apple's Virtualization framework, one
 * agentbox-vz helper process per VM. A `CloudBackend` composed by `createCloudProvider`, shaped
 * like hetzner run locally: OpenSSH ControlMaster comms, a baked base, workspace sync.
 */
import type { Provider } from '@agentbox/core';
import type { ProviderModule } from '@agentbox/sandbox-core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import { makeVzBackend, VZ_DEFAULT_CPUS, VZ_DEFAULT_MEMORY_GB, VZ_DISK_GB } from './backend.js';
import { cleanupVzBakeResources, prepareVzProvider, vzPreparedBaseExists } from './prepare.js';
import { currentVzBaseFileHashes, currentVzBaseFingerprintLive } from './prepared-state.js';
import { doctorChecks, readCredStatusSummary } from './provider-module.js';

export const vzBackend = makeVzBackend();

export const vzProvider: Provider = {
  ...createCloudProvider(vzBackend, {
    defaultResources: { cpu: VZ_DEFAULT_CPUS, memory: VZ_DEFAULT_MEMORY_GB, disk: VZ_DISK_GB },
  }),
  prepare: prepareVzProvider,
  cleanupBakeResources: (resources, opts) => cleanupVzBakeResources(resources, opts),
  baseFingerprint: () => currentVzBaseFingerprintLive(),
};

/** Uniform surface the CLI provider loader resolves this package through. */
export const providerModule: ProviderModule = {
  provider: vzProvider,
  backend: vzBackend,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: (record) => vzPreparedBaseExists(record),
  currentBaseFingerprintLive: () => currentVzBaseFingerprintLive(),
  currentBaseFileHashes: () => currentVzBaseFileHashes(),
  doctorChecks,
};

export {
  makeVzBackend,
  parseVzSize,
  resolveBase,
  seedBoxEnv,
  newSandboxId,
  VZ_USER,
  VZ_DEFAULT_CPUS,
  VZ_DEFAULT_MEMORY_GB,
  VZ_DISK_GB,
  type VzBackendOptions,
} from './backend.js';
export {
  prepareVz,
  prepareVzProvider,
  cleanupVzBakeResources,
  vzPreparedBaseExists,
  type PrepareVzOptions,
  type PrepareVzResult,
} from './prepare.js';
export {
  readPreparedState,
  writePreparedState,
  preparedStatePath,
  currentBase,
  currentVzBaseFingerprintLive,
  currentVzBaseFileHashes,
  BASE_DISK,
  type PreparedVzBase,
  type PreparedVzState,
} from './prepared-state.js';
export {
  builderUserData,
  boxUserData,
  metaData,
  networkConfig,
  writeSeedIso,
  type SeedFiles,
} from './seed.js';
export { parseQcow2Header, qcow2ToRaw, type Qcow2Header } from './qcow2.js';
export {
  ensureUbuntuRaw,
  shaFromSums,
  UBUNTU_IMAGE_BASE_URL,
  UBUNTU_IMAGE_FILE,
} from './ubuntu-image.js';
export {
  defaultVzDeps,
  cloneFileApfs,
  type VzDeps,
  type VzSsh,
  type VzTunnels,
  type TunnelOpenOptions,
} from './transport.js';
export {
  vzHome,
  vzBinDir,
  vzBoxesDir,
  vzBoxDir,
  vzBaseDir,
  vzImagesDir,
  vzBakesDir,
  helperBinaryPath,
  helperPaths,
  MAX_SOCKET_PATH_BYTES,
  type HelperPaths,
} from './paths.js';
export {
  VM_CONFIG_VERSION,
  DEFAULT_IP_REPORT_PORT,
  writeVmConfig,
  type VmConfig,
  type VmDisk,
  type VmShare,
  type VmKind,
  type VmProvision,
  type VmDisplay,
} from './vm-config.js';
export {
  MACOS_GUEST_MIN_HOST_MAJOR,
  MACOS_SLOT_LIMIT,
  ipswDir,
  macosPaths,
  hostMacOSVersion,
  assertMacOSGuestHost,
  parseInstallEvent,
  latestSupportedIpsw,
  installMacOS,
  downloadIpsw,
  type MacosPaths,
  type IpswInfo,
  type InstallEvent,
  type InstallDone,
  type InstallMacOSOptions,
  type DownloadProgress,
  type DownloadIpswOptions,
  type DownloadResult,
} from './macos.js';
export {
  ensureHelperBinary,
  helperSourceHash,
  helperSourceFiles,
  resolveHelperSourceDir,
  GENERATED_BUILD_INFO,
  ENTITLEMENTS_FILE,
  type EnsureHelperOptions,
  type HelperBinary,
} from './helper-build.js';
export {
  HelperClient,
  HelperError,
  helperRequest,
  spawnHelper,
  connectHelper,
  probeHelper,
  isProcessAlive,
  readHelperPid,
  readExitRecord,
  readHelperLogTail,
  type HelperPhase,
  type VmState,
  type IpSource,
  type HelperState,
  type IpResult,
  type PhaseResult,
  type SaveResult,
  type StopResult,
  type SlotsResult,
  type ShowOptions,
  type ShowResult,
  type HideResult,
  type ScreenshotResult,
  type HelperExitRecord,
  type HelperProbe,
  type RequestOptions,
  type StopOptions,
  type StopOutcome,
  type SpawnHelperOptions,
} from './helper-client.js';
export {
  vzOmarchyBackend,
  vzOmarchyProvider,
  omarchyProviderModule,
  omarchyDoctorChecks,
} from './omarchy/provider.js';
export {
  prepareVzOmarchy,
  prepareVzOmarchyProvider,
  cleanupVzOmarchyBakeResources,
  vzOmarchyPreparedBaseExists,
  KEYFILE_SCRIPT,
  type PrepareVzOmarchyOptions,
  type PrepareVzOmarchyResult,
} from './omarchy/prepare.js';
export {
  OMARCHY_PROVIDER,
  OMARCHY_BAKE_RECIPE,
  omarchyPreparedStatePath,
  readOmarchyPreparedState,
  writeOmarchyPreparedState,
  currentOmarchyBase,
  resolveOmarchyAssets,
  omarchyFingerprint,
  omarchyManifest,
  currentOmarchyFingerprintLive,
  currentOmarchyFileHashes,
  type PreparedOmarchyBase,
  type PreparedOmarchyState,
} from './omarchy/state.js';
export {
  OMARCHY_ISO,
  ensureOmarchyIso,
  omarchyIsoFile,
  type OmarchyIsoPin,
} from './omarchy/iso.js';
export {
  userConfiguration,
  userCredentials,
  cidataFiles,
  randomAutoinstallSecrets,
  type AutoinstallOptions,
  type AutoinstallSecrets,
} from './omarchy/autoinstall.js';
export { BOX_SEED_LABEL, boxSeedFiles, writeLabelledIso, type WriteIso } from './omarchy/seed.js';
export { sha512Crypt, randomSalt } from './omarchy/sha512-crypt.js';
export { omarchyFlavor, OMARCHY_DISPLAY, type OmarchyFlavorOptions } from './omarchy/flavor.js';
export { ubuntuFlavor, type VzFlavor, type VzSeedRequest } from './flavor.js';
