// The agent contract this package RECEIVES rather than imports. See
// `sync/agents/module.ts` for why the direction is inverted.
export {
  agentSyncModule,
  registerAgentSyncModule,
  registeredAgentSyncModules,
  requireAgentSyncModule,
  type AgentMountResult,
  type AgentSessionInfo,
  type AgentSyncModule,
  type AgentVolumeChoice,
  type EnsureAgentVolumeResult,
} from './sync/agents/module.js';

// Box plumbing shared by every agent (and by `agentbox shell`, which has no
// agent at all) — deliberately not sourced from any one agent's module.
export {
  buildShellArgv,
  buildTermSafeTmuxExec,
  buildTmuxConfigShellSnippet,
  buildTmuxSessionArgs,
  tmuxSessionEnvArgs,
  dockerEnvByName,
  CONTAINER_USER,
  hostRsyncStep,
  TERM_FALLBACK_SNIPPET,
} from './sync/agents/shared.js';

export { dockerProvider, type DockerCreateOptions } from './docker-provider.js';
export {
  localBridgeGateway,
  loopbackEndpointNotes,
  stageLoopbackOverlay,
  tcpReachable,
  type EndpointConfigFile,
  type LoopbackOverlay,
} from './host-endpoints.js';
export { providerModule, dockerChecks } from './provider-module.js';
export { downloadFromBox, uploadToBox, type BoxCpResult } from './box-cp.js';
export {
  createDockerSyncTransport,
  createDockerVolumeSyncTransport,
  type DockerSyncTransportInit,
  type DockerVolumeSyncTransportInit,
} from './sync/sync-transport.js';
export { stageItemsFromVolume, volumeSettingsTarget } from './sync/settings-propagate.js';
export {
  localDockerImages,
  localHelperImage,
  type HelperImageCandidate,
  type LocalHelperImageDeps,
} from './helper-image.js';
export { makeDockerSync, type DockerSyncHandle } from './sync/docker-sync.js';

export {
  CREDENTIALS_BACKUP_FILE,
  CODEX_CREDENTIALS_BACKUP_FILE,
  OPENCODE_CREDENTIALS_BACKUP_FILE,
  hostBackupHasCredentials,
  isRealAgentCredential,
  parseSyncResult,
  parseExtractResult,
  parseVolumeClaudeCredentials,
  volumeClaudeCredentials,
  syncClaudeCredentials,
  extractVolumeAuthToBackup,
  extractCodexCredentials,
  extractOpencodeCredentials,
  type CredentialAgentKind,
  type CredentialSyncDirection,
  type SyncClaudeCredentialsResult,
  type VolumeClaudeCredentials,
} from './sync/claude-credentials.js';
export {
  buildAgentsMounts,
  ensureAgentsVolume,
  resolveAgentsVolume,
  SHARED_AGENTS_VOLUME,
  type AgentsConfigSpec,
  type AgentsMountResult,
  type EnsureAgentsVolumeOptions,
  type EnsureAgentsVolumeResult,
} from './sync/agents/skills.js';
export { createBox, type CreateBoxOptions, type CreatedBox } from './create.js';
export {
  agentboxHomeBytes,
  allCheckpointImagesBytes,
  boxResourceStats,
  parseDockerSize,
  projectCheckpointImageBytes,
  volumeSizeBytes,
} from './stats.js';
export { getBoxEndpoints, type BoxEndpoint, type BoxEndpoints } from './endpoints.js';
export {
  execInBox,
  isMissingDockerInit,
  MISSING_DOCKER_INIT_WARNING,
  removeImage,
  type DockerExecResult,
} from './docker.js';
export {
  detectGitRepos,
  GitWorktreeError,
  pickFreshBranch,
  type DetectedGitRepo,
} from './git-worktree.js';
export {
  bindWorktrees,
  collectRepoCarryOver,
  gitWorktreePathFor,
  removeInBoxWorktree,
  seedWorkspace,
  seedWorkspaceFromDir,
  WORKTREE_ROOT,
  type RepoCarryOver,
  type SeedWorkspaceOptions,
  type WorktreeBindSpec,
} from './sync/in-box-git.js';
export {
  DEFAULT_BOX_IMAGE,
  BOX_IMAGE_REGISTRY,
  // The staged build context (Dockerfile.box + the COPY tree). The remote-docker
  // provider tars this and streams it to a remote `docker build -` on a registry
  // miss, so it needs the same context the local build uses.
  BUILD_CONTEXT_DIR,
  DOCKERFILE_PATH,
  registryRefForSha,
  ensureImage,
  buildDerivedAgentImage,
  derivedAgentDockerfile,
  variantImageRef,
  classifyDockerBaseFreshness,
  evaluateDockerBaseFreshness,
  type DockerBaseFreshness,
  pullOrBuild,
  pullImage,
  tagImage,
  imageExists,
  imageInfo,
  type ImageInfo,
  type EnsureImageOptions,
  type PullOrBuildOptions,
} from './image.js';
export {
  computeDockerContextFingerprint,
  currentDockerBaseFileHashes,
  preparedMatches,
  readPreparedDockerState,
  resolveContextFiles,
  writePreparedDockerState,
  type PreparedDockerState,
  type ResolvedFingerprint,
} from './prepared-state.js';
export { ensureVolume, volumeExists } from './docker.js';
export {
  clearRelayNotice,
  DEFAULT_RELAY_PORT,
  ensureRelay,
  forgetBoxFromRelay,
  generateRelayToken,
  getRelayStatus,
  mintHostInitiatedToken,
  registerBoxWithRelay,
  rehydrateRelayRegistry,
  relayEndpoint,
  relayPort,
  resolveRelayBin,
  RELAY_CONTAINER_NAME,
  RELAY_IMAGE_REF,
  RELAY_NETWORK_NAME,
  setRelayNotice,
  stopBoxPollerOnRelay,
  stopRelay,
  type EnsureRelayOptions,
  type RegisterBoxArgs,
  type RelayEndpoint,
  type RelayStatus,
  type StopRelayResult,
} from './relay.js';
// The hub lifecycle (ensureHub/getHubStatus/stopHub/resolveHubServer + types)
// moved to `@agentbox/sandbox-core` (Step 12) so a docker-free host can start /
// probe the hub without importing docker machinery. Consumers import them from
// there now. This package only supplies the docker-side Portless hooks the CLI
// installs into the hub seam.
export { dockerHubPortlessHooks } from './hub-portless.js';
export { skipWebProxyAlias } from './direct-web-url.js';
export { dockerCredentialRefresh } from './credential-refresh.js';
// The host-config stage producers now live in the provider-neutral sync layer
// (`@agentbox/sandbox-core`); cloud consumers import them from there. The claude
// per-project path helpers + Stage types stay re-exported here (from core) for
// existing `@agentbox/sandbox-docker` importers.
export {
  encodeClaudeProjectsKey,
  resolveClaudeMemoryDir,
  BOX_CLAUDE_PROJECT_DIR,
  type StageResult,
} from '@agentbox/sandbox-core';
export {
  BOX_WORKFLOWS_DIR,
  BOX_MEMORY_DIR,
  BOX_DYNAMIC_SYNC_MANIFEST,
  buildHostSyncManifest,
  computeSyncDelta,
  stageDynamicSyncTarball,
  type DynamicSyncManifest,
  type DynamicSyncSet,
  type DynamicSyncSetName,
  type DynamicSyncDelta,
  type DynamicSyncUpload,
  type DynamicSyncDeletion,
  type HostSyncManifest,
  type StagedTarball,
} from './sync/dynamic-sync.js';
export { EXCLUDE_DIRS, SNAPSHOTS_ROOT, snapshotPathFor } from './snapshot.js';
export {
  CHECKPOINTS_ROOT,
  CHECKPOINT_IMAGE_PREFIX,
  CheckpointError,
  checkpointImageTag,
  computeNextCheckpointName,
  createCheckpoint,
  listAllCheckpointImages,
  listAllCheckpoints,
  listCheckpoints,
  projectCheckpointsDir,
  removeCheckpoint,
  resolveCheckpoint,
  type CheckpointInfo,
  type CheckpointProjectGroup,
  type CheckpointManifest,
  type CheckpointType,
  type CreateCheckpointOptions,
} from './checkpoint.js';
export {
  STATE_DIR,
  STATE_FILE,
  allocateProjectIndex,
  autoPickProjectBox,
  findBox,
  readState,
  recordBox,
  recordLastAgent,
  removeBoxRecord,
  resolveBoxRef,
  type BoxRecord,
  type FindBoxResult,
  type GitWorktreeRecord,
  type StateFile,
} from './state.js';
export {
  attachedContainerUri,
  buildFlavorMounts,
  buildIdeMounts,
  buildVscodeMounts,
  cursorServerVolumeName,
  ensureAgentboxTasksFile,
  ensureIdeVolumes,
  ensureVscodeVolumes,
  ideProfile,
  IDE_FLAVORS,
  ideServerVolumeName,
  repairIdeOwnership,
  repairVscodeServerOwnership,
  SHARED_CURSOR_EXTENSIONS_VOLUME,
  SHARED_VSCODE_EXTENSIONS_VOLUME,
  vscodeServerVolumeName,
  type EnsureTasksFileResult,
  type IdeFlavor,
  type IdeMounts,
  type ServiceTailHint,
  type VscodeMounts,
} from './vscode.js';
export {
  BOXES_ROOT,
  boxRunDirFor,
  boxStatusPathFor,
  readBoxStatus,
  buildHostEnvFindArgs,
  CONTAINER_EXPORT_MERGED,
  copyHostEnvFilesToBox,
  copyHostFilesToBox,
  orbstackVolumePath,
  DEFAULT_ENV_PATTERNS,
  carrySourceHash,
  copyCarryPathsToBox,
  detectEngine,
  getDockerContext,
  ExportError,
  getHostPaths,
  openInFinder,
  pullToHost,
  refreshExport,
  scanHostEnvFiles,
  setEngineOverride,
  type CopyCarryOptions,
  type CopyCarryResult,
  type DockerEngine,
  type HostPaths,
  type CopyHostEnvOptions,
  type CopyHostFilesOptions,
  type OpenOptions,
  type OpenResult,
  type PullOptions,
  type PullResult,
  type RefreshOptions,
  type RefreshResult,
} from './sync/host-export.js';
export {
  ensurePortlessForUrl,
  livePortlessMode,
  livePortlessUrl,
  portlessCmd,
  rememberPortlessBin,
  type PortlessMode,
  detectPortless,
  ensurePortlessProxy,
  installPortless,
  installPortlessService,
  installPortlessServiceDetailed,
  serviceLogShowsConflict,
  portlessBrowserEnv,
  portlessAlias,
  portlessUnalias,
  portlessGetUrl,
  portlessInstallHint,
  portlessServiceHint,
  portlessServiceStatus,
  portlessStartHint,
  portlessDoctorRow,
  portlessDoctorCheck,
  portlessRestartHint,
  portlessBrokenRoutes,
  routedPortlessUrl,
  type PortlessRouteState,
  PORTLESS_PROXY_PORT,
  resetPortlessCache,
  resolvePortlessHostStateDir,
  startPortlessProxy,
  startPortlessProxyRoot,
  uninstallPortlessService,
  type PortlessBrowserEnvOptions,
  type PortlessServiceState,
  type PortlessState,
  type RootProxyStartResult,
} from './portless.js';
export {
  AmbiguousBoxError,
  BoxNotFoundError,
  destroyBox,
  getBoxHostPaths,
  inspectBox,
  listBoxes,
  openBoxInFinder,
  pauseBox,
  pruneBoxes,
  refreshBoxSshd,
  resyncBox,
  snapshotPresent,
  startBox,
  stopBox,
  unpauseBox,
  type DestroyOptions,
  type DestroyResult,
  type InspectedBox,
  type ListedBox,
  type OpenedBox,
  type PruneOptions,
  type PruneResult,
  type StartedBox,
} from './lifecycle.js';
export {
  buildVncUrls,
  generateVncPassword,
  launchVncDaemon,
  resolveVncViewerUrl,
  VNC_CONTAINER_PORT,
  type VncLaunchResult,
  type VncUrls,
  type VncViewerOptions,
} from './vnc.js';
export {
  installAuthorizedKey,
  launchSshdDaemon,
  setUpBoxSshd,
  SSH_CONTAINER_PORT,
  type BoxSshSetup,
  type SshLaunchResult,
} from './ssh.js';
export {
  browserSessionActive,
  desktopOpenCommand,
  ensureBoxBrowser,
  ensureBoxBrowserShowingApp,
  type BoxBrowserAppResult,
  type BoxBrowserResult,
} from './browser.js';
export {
  allocateShellSessionName,
  buildShellSessionAttachArgv,
  DEFAULT_SHELL_SESSION,
  isShellSessionName,
  killShellSession,
  listShellSessions,
  parseShellSessionList,
  SHELL_SESSION_PREFIX,
  shellLabel,
  shellSessionInfo,
  shellSessionName,
  startShellSession,
  type ShellSessionInfo,
  type ShellSessionSummary,
  type StartShellSessionOptions,
} from './shell-session.js';
export {
  dockerVolumeName,
  launchDockerdDaemon,
  SHARED_DOCKER_CACHE_VOLUME,
  staleDockerRuntimeWipeScript,
  type DockerdLaunchResult,
} from './dockerd.js';

// The new `dockerProvider` (implementing the provider-neutral `Provider`
// interface from @agentbox/core) is exported from ./docker-provider.js at the
// top of this file. The CLI resolves it via apps/cli/src/provider/registry.ts.

// Pull-failure classification + the gh-token GHCR login used to retry a
// throttled pull instead of silently rebuilding the base locally.
export {
  classifyPullFailure,
  isAuthRetryable,
  isGhcrTarget,
  loginToGhcrWithGh,
  GHCR_HOST,
  type PullFailure,
  type PullFailureKind,
  type GhcrLoginResult,
} from './registry-auth.js';

export { seedAgentDeclaredFiles, seedLabels } from './sync/agents/seed.js';
export {
  agentConfigDir,
  agentConfigStagingVolume,
  openAgentConfigTarget,
  type AgentConfigTarget,
} from './sync/agents/config-target.js';
export {
  captureVolumeLogin,
  dockerVolumeFileReader,
  dropOrphanAccountVolume,
  mergeAccountIdentity,
  readDockerVolumeFiles,
  type AccountIdentityReader,
  type CaptureVolumeLoginOptions,
  type CaptureVolumeLoginResult,
  type VolumeFileReader,
} from './sync/account-login.js';
export {
  boxAccountForContainer,
  sessionAccountPolicy,
  sessionForwardEnv,
  withSessionLlmProxy,
} from './sync/account-session-env.js';
export {
  boxCredentialFile,
  boxCredentialMount,
  engineSupportsVolumeSubpath,
  protectVolumeCredential,
  volumeCredentialSelfMount,
  volumeCredentialWriteScript,
  writeBoxCredentialFile,
  writeVolumeFileInPlace,
} from './box-credentials.js';
export {
  localDockerRun,
  type DockerRun,
  type DockerRunOptions,
  type DockerRunResult,
} from './docker-run.js';
