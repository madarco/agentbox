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

// vz-macos: the same package with macOS guests. Loaders pick `vzMacosProviderModule`.
export {
  vzMacosBackend,
  vzMacosProvider,
  vzMacosProviderModule,
  vzMacosDoctorChecks,
  assertVzMacosAgents,
  VZ_MACOS_AGENTS,
} from './macos-provider-module.js';
export {
  guestXcodeSetupScript,
  resolveHostXcode,
  xcodeShare,
  GUEST_XCODE_PATH,
  XCODE_SHARE_TAG,
  type XcodeLicence,
} from './macos-xcode.js';
export {
  makeVzMacosBackend,
  macosSlotsInUse,
  parseVzMacosSize,
  resolveMacosBase,
  VZ_MACOS_DEFAULT_CPUS,
  VZ_MACOS_DEFAULT_MEMORY_GB,
  VZ_MACOS_DISK_GB,
  type VzMacosBackendOptions,
} from './macos-backend.js';
export {
  prepareVzMacos,
  prepareVzMacosProvider,
  assertVzMacosHost,
  opensshPasswordExec,
  type PasswordSshExec,
  type PrepareVzMacosOptions,
  type PrepareVzMacosResult,
} from './macos-prepare.js';
export {
  readMacosPreparedState,
  writeMacosPreparedState,
  macosPreparedStatePath,
  currentMacosBase,
  macosBaseComplete,
  currentVzMacosBaseFingerprintLive,
  currentVzMacosBaseFileHashes,
  vzMacosPreparedBaseExists,
  MACOS_BASE_FILES,
  type PreparedVzMacosBase,
  type PreparedVzMacosState,
} from './macos-prepared-state.js';
export {
  macosSlotHolders,
  slotsFullMessage,
  vmLimitMessage,
  withMacosSlot,
  macosSlotLockDir,
  VZ_MACOS_ID_PREFIX,
  type MacosSlotHolder,
  type SlotLockOptions,
} from './macos-slots.js';
export {
  macosSeedContents,
  writeMacosSeedIso,
  MACOS_SEED_VOLUME,
  type MacosSeedFiles,
} from './macos-seed.js';
export {
  resolveMacosAssets,
  resolveMacosScriptsDir,
  macosContextManifest,
  type MacosAsset,
} from './macos-assets.js';
export {
  makeVzBackend,
  parseVzSize,
  isSandboxId,
  VZ_LINUX_ID_PREFIX,
  resolveBase,
  seedBoxEnv,
  newSandboxId,
  VZ_USER,
  VZ_DEFAULT_CPUS,
  VZ_DEFAULT_MEMORY_GB,
  VZ_DISK_GB,
  CHECKPOINT_META,
  defaultMemoryReserveBytes,
  type VzBackendOptions,
  type VzBootSource,
  type VzSize,
} from './backend.js';
export {
  vzDiskUsage,
  vzColdBoots,
  vzFailedExits,
  natLeaseCount,
  orphanCheckpoints,
  allocatedBytes,
  type VzDiskUsage,
  type VzUsageEntry,
  type VzColdBoot,
} from './usage.js';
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
  vzCheckpointsDir,
  vzCheckpointDir,
  LIFECYCLE_LOG,
  helperBinaryPath,
  helperBundlePath,
  helperBuildDir,
  HELPER_FLAVORS,
  helperPaths,
  type HelperFlavor,
  MAX_SOCKET_PATH_BYTES,
  type HelperPaths,
} from './paths.js';
export {
  VM_CONFIG_VERSION,
  DEFAULT_IP_REPORT_PORT,
  writeVmConfig,
  readVmConfig,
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
  isHelperPidFor,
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
  type MemoryResult,
  type ShowOptions,
  type ShowResult,
  type HideResult,
  type ScreenshotResult,
  type HelperExitRecord,
  type HelperProbe,
  type ProbeOptions,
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
export {
  ubuntuFlavor,
  type VzFetchBaseRequest,
  type VzFlavor,
  type VzSeedRequest,
} from './flavor.js';
export {
  showBoxWindow,
  hideBoxWindow,
  captureBoxWindow,
  type BoxDisplayOptions,
  type BoxDisplayResult,
  type BoxScreenshot,
} from './display.js';
export {
  countedMemoryMiB,
  vzBoxMemory,
  vzMemoryReport,
  VZ_MEMORY_OVERHEAD_MIB,
  type VzBoxMemory,
  type VzMemoryReport,
  type VzMemoryVm,
} from './memory.js';
export { vzBoxStats, type VzStatsOptions } from './stats.js';

// Published bases (plan Phase 9): the artifact format, the registry client and the pull.
export {
  VZ_BASE_ARTIFACT_TYPE,
  VZ_BASE_CONFIG_TYPE,
  VZ_DISK_CHUNK_TYPE,
  VZ_CHUNK_BYTES,
  canUnpackVzBase,
  fetchBlobResumable,
  manifestExists,
  packVzBase,
  pullVzBase,
  pushOciLayout,
  validateArtifact,
  writeSparse,
  type PackVzBaseOptions,
  type PackVzBaseResult,
  type PullVzBaseOptions,
  type PullVzBaseResult,
  type VzBaseArtifactConfig,
  type VzBaseArtifactMeta,
  type VzBaseChunk,
} from './base-artifact.js';
export {
  pullPublishedVzBase,
  vzBaseBuildContext,
  vzPullRegistry,
  vzPullsDir,
  type PullPublishedVzBaseOptions,
  type VzBaseBuildContext,
} from './base-pull.js';
export {
  OCI_MANIFEST_TYPE,
  RegistryClient,
  RegistryError,
  parseBearerChallenge,
  parseRef,
  registryBaseUrl,
  type OciDescriptor,
  type OciManifest,
  type ParsedRef,
  type RegistryAuth,
} from './registry.js';
export { PUBLISHED_VZ_BASES, isPublishedVzBase, vzBaseRefFor } from '@agentbox/sandbox-core';
