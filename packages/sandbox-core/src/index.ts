export {
  STATE_DIR,
  STATE_FILE,
  allocateProjectIndex,
  autoPickProjectBox,
  findBox,
  mutateState,
  readState,
  recordBox,
  clearBoxPortlessWebAlias,
  recordBoxSsh,
  recordAccountSwitch,
  setBoxAccount,
  revertAccountSwitch,
  recordAgentAdded,
  recordLastAgent,
  recordBoxRemoteControl,
  recordBoxSkipPermissions,
  recordBoxReady,
  removeBoxRecord,
  reserveProjectIndex,
  resolveBoxRef,
  setBoxDisplayName,
  writeState,
} from './state.js';
export {
  detectGitRepos,
  GitWorktreeError,
  pickFreshBranch,
  pickFreshBranchAcross,
  type DetectedGitRepo,
} from './git-detect.js';
export { hostOpenCommand, openOnHost } from './host-open.js';
export {
  agentboxSshConfigPath,
  agentboxAliasFor,
  controlPlaneDeployPath,
  AGENTBOX_HUB_SSH_ALIAS,
  ensureSshInclude,
  syncAgentboxSshConfig,
  hasUnmanagedHostConflict,
  parseSshTarget,
  readAgentboxSshAlias,
  type ControlPlaneDeployRecord,
  type HubDeploySource,
  type SshAliasOptions,
  type SshTarget,
} from './ssh-config.js';
export {
  EXPOSED_HUB_ENV,
  EXPOSED_HUB_PROFILE,
  buildExposedHubEnv,
  isDeployedHubProcess,
  parseEnvFileBody,
  scrubControlPlaneHubEnv,
} from './hub-expose.js';
export {
  DeployedHubLifecycleError,
  adoptDeployedHubPort,
  deployedHubApiTarget,
  deployedHubPort,
  refuseOnDeployedHub,
} from './deployed-hub.js';
export {
  findHubByName,
  findHubByUrl,
  hubNameError,
  hubRegistryPath,
  LOCAL_HUB_NAME,
  pinMachineHubEnv,
  readHubRegistry,
  registerHub,
  renameHub,
  resetMachineHubEnvPin,
  suggestHubName,
  unregisterHub,
  withMachineHubEnv,
  type RegisteredHub,
} from './hub-registry.js';
export {
  applyDeviceCredentialEnv,
  controlPlaneEnvFilePath,
  deviceCredentialFor,
  deviceCredentialPath,
  devicesCredentialPath,
  deviceTokenFor,
  readDeviceCredentials,
  HUB_KEY_ISSUER_KEY,
  hubBearerFor,
  isDeviceToken,
  normalizeHubUrl,
  readDeviceCredential,
  removeDeviceCredential,
  sharedKeyIssuer,
  sharedKeyMayGoTo,
  writeDeviceCredential,
  type DeviceCredential,
} from './hub-device.js';
export {
  resolveCloudSshTarget,
  ensureCloudSshAlias,
  autoWriteSshConfig,
  type CloudSshAlias,
  type CloudSshOptions,
} from './cloud-ssh.js';
export { mintSshKey, type MintedSshKey } from './ssh-key.js';
export { resolveSshConfigTarget, type SshConfigTarget } from './ssh-config-probe.js';
export {
  scpDownload,
  scpUpload,
  sshDestination,
  sshExec,
  sshOptArgs,
  waitForSsh,
  type SshExecOptions,
  type SshExecResult,
  type SshTargetArgs,
} from './ssh-exec.js';
export {
  SshTunnelManager,
  controlSockPath,
  defaultBoxSshDir,
  boxSshNamespaceForProvider,
  boxSshDirForProvider,
  pickFreePort,
  type PortForward,
  type SshTunnelOpenOptions,
} from './ssh-tunnel.js';
export {
  OPEN_INBOUND_SOURCES,
  normalizeInboundCidr,
  parseInboundSpec,
  resolveInboundSources,
  staticInboundSources,
  describeInbound,
} from './inbound.js';
export {
  detectEgressIp,
  detectEgressCidr,
  detectEgressIpv6,
  cidrKey,
  expandIpv6,
  getOverIpv4,
  getOverIpv6,
  ipv6Prefix64,
  isIpv4,
  type DetectEgressIpOptions,
  type EgressProbeGet,
  type ProbeResponse,
} from './egress-ip.js';
export {
  ADMIN_DEVICE_KEY,
  DEVICE_ALLOWLIST_CAP,
  FIREWALL_PROVIDERS,
  firewallBlockedHint,
  repairOutcome,
  LEGACY_DEVICE_KEY,
  ipv4Cidrs,
  localMachineLabel,
  allowedSourcesOf,
  createTimeSelf,
  detectDeviceCidrs,
  deviceEntryNeedsUpdate,
  isControlBoxProcess,
  isOpenCidr,
  legacyEntryFor,
  normalizeDecoded,
  withInboundPolicy,
  localMachineKey,
  sanitizeDeviceKey,
  selfDeviceEntry,
  upsertDeviceEntry,
  type DeviceAllowEntry,
} from './device-allowlist.js';
export {
  claudeSettingsPath,
  claudeSshEntryFor,
  pruneOrphanClaudeSshConfigs,
  removeClaudeSshConfigs,
  upsertClaudeSshConfig,
  type ClaudeSshConfigEntry,
} from './claude-app-config.js';
export {
  BOX_WORKSPACE,
  boxPrimaryRepoPath,
  boxGitCheckout,
  boxGitCurrentBranch,
  boxGitHasBranch,
  boxGitNewBranch,
  gitRpcParams,
  boxGitPull,
  boxGitPush,
  boxGitPushHost,
  hostOnlyRpcParams,
  boxLogsArgv,
  boxLogsRaw,
  boxRestartService,
  boxRestartServices,
  boxServicesStatusRaw,
  restartServiceArgv,
  scratchBranchName,
  servicesStatusArgv,
  type BoxGitDeps,
  type HostInitiatedArgs,
} from './box-git.js';
export {
  aheadOfBaseScript,
  aheadOfRemoteArgv,
  BoxRepoError,
  boxRepoNames,
  boxRepoTargets,
  needsRepoError,
  boxRepos,
  combineRepoRuns,
  isMultiRepoBox,
  joinOutput,
  originRepoNames,
  probeSaysAhead,
  repoHeader,
  resolveBoxRepo,
  type BoxRepo,
  type BoxRepoTargets,
  type RepoRun,
} from './box-repos.js';
export {
  errSummary,
  firstLine,
  statusBadge,
  type CheckResult,
  type CheckStatus,
  type CredSetResult,
  type CredStatusSummary,
  type PlacementCheck,
  type ProviderModule,
} from './doctor.js';
export {
  benchLabEnabled,
  maskSecret,
  parseEnvFile,
  readSecretsEnvValue,
  resetBenchLabFlagCache,
  secretsEnvPath,
  writeManagedSecrets,
} from './secrets.js';
export {
  publishManagedCredentials,
  setCredentialPublisher,
  type CredentialPublisher,
} from './credential-publish.js';
export {
  fetchHealthz,
  killPid,
  pingHealthz,
  portIsOccupied,
  processAlive,
  resolveCliEntry,
  shouldReclaimForVersion,
  type HealthzBody,
  type RelayReuseHealth,
} from './hub-process.js';
export {
  FALLBACK_RELAY_PORT,
  isValidRelayPort,
  RELAY_PORT_ENV,
  relayPort,
  resetRelayPort,
  setRelayPort,
} from './relay-port.js';
export {
  ensureHub,
  getHubStatus,
  stopHub,
  resolveHubServer,
  hubRuntimeEnv,
  readHubToken,
  HUB_TOKEN_FILE,
  type EnsureHubOptions,
  type HubEndpoint,
  type HubStatus,
  type StopHubResult,
} from './hub-lifecycle.js';
export { setHubPortlessHooks, setHubDockerContext, type HubPortlessHooks } from './hub-hooks.js';
export {
  runDockerCredentialRefresh,
  setDockerCredentialRefresh,
  type DockerCredentialRefresher,
} from './credential-refresh.js';
export {
  PLUGINS_FILE,
  SUPPORTED_SDK_API_VERSIONS,
  isSupportedApiVersion,
  readPluginRegistry,
  readPluginRegistrySync,
  addPluginRecord,
  removePluginRecord,
  pluginProviderNames,
  pluginForProvider,
  recordPluginDescriptor,
  PLUGINS_FILE_VERSION,
  type PluginRecord,
  type PluginsFile,
  type PluginsFileVersion,
} from './plugin-registry.js';
export {
  resolveProviderDescriptor,
  listProviderDescriptors,
  deriveDescriptor,
  ensureProviderDescriptor,
} from './provider-descriptor.js';
export {
  carryPlaceholderContext,
  renderCarryEntries,
  type CarryBoxContext,
} from './carry-render.js';
export {
  clonePerBoxCarryRefusal,
  withPerBoxCarry,
  perBoxCarrySrc,
  resolvePerBoxCarry,
  type MissingPerBoxCarry,
  type PerBoxCarryContext,
  type PerBoxCarryResolution,
} from './per-box-carry.js';
export {
  modelAuthIngestArgv,
  runModelAuthIngest,
  type IngestExecResult,
  type ModelAuthIngestResult,
} from './model-auth-ingest.js';
export {
  agentSourceIds,
  borrowedCredentialCarry,
  envSourceKeys,
  resolveModelAuthIngest,
  resolveModelAuthSources,
} from './borrowed-credentials.js';
export {
  LLM_SPLIT_PROXY_PORT,
  LLM_SPLIT_PROXY_SCRIPT,
  isValidLlmProxyUpstream,
  llmProxyLaunchPreamble,
  resolveLlmProxyRecord,
  allAgentLlmHosts,
  llmProxyCredential,
  llmProxyListenerEnabled,
  LLM_PROXY_HMAC_LABEL,
  type LlmProxyConfig,
} from './llm-split-proxy.js';
export * from './sync/index.js';
export * from './sync/agent-pull-module.js';
export {
  variantFingerprint,
  bakeSettingsFingerprintInput,
  type AgentSettingsMap,
  normalizeAgentSet,
  agentSetArg,
  computeContextManifest,
  computeContextSha256,
  diffFileManifests,
  DOCKER_CONTEXT_FILE_MAP,
  preparedStatePathFor,
  readCliStamp,
  readPreparedStateRaw,
  resolveContextFilesFrom,
  sha256OfFile,
  shortFingerprint,
  writePreparedStateRaw,
  type CliStamp,
  type ContextFile,
  type ContextManifest,
  type FileManifest,
  type FileManifestDiff,
  type PreparedBaseSnapshot,
  type PreparedProviderKind,
} from './prepared-state.js';
export {
  CLI_RUNTIME_DIR_ENV,
  RUNTIME_ROOT_ENV,
  resolveStagedRuntimeRoot,
  sharedRuntimeAssetPath,
  stagedRuntimeRootCandidates,
} from './runtime-root.js';

export {
  BOX_IMAGE_REGISTRY,
  PUBLISHED_VZ_BASES,
  isPublishedVzBase,
  registryRefForSha,
  vzBaseRefFor,
  type PublishedVzBase,
} from './box-registry.js';
export { checkoutEntriesFor } from './checkout-entries.js';
export {
  boxNameBasisFromOriginUrl,
  deriveRepoLabel,
  CP_WORKER_CLONE_PREFIX,
  HUB_WORKER_CLONE_PREFIX,
  isEphemeralWorkerClone,
  isHubWorkerClone,
  custodySlugCandidates,
  expandRemoteUrlAtEdge,
  legacyProjectSlugFromOriginUrl,
  ownerRepoFromOriginUrl,
  projectSlugAtEdge,
  projectSlugFromOriginUrl,
  recordHostFolder,
  registrationOrigin,
  remoteAliasOf,
  repoKeyAtEdge,
  type RegistrationOrigin,
  type RemoteAlias,
  type RequesterOrigin,
} from './project-slug.js';

// ── Create-time host-boundary gates ──
// Each takes a `PromptAsker` rather than a prompt library, so the CLI, the hub's
// preflight and a replayed answer map all drive the same gate. See
// `packages/core/src/prompt.ts` for the schema every front-end renders.
export {
  buildCarryPrompt,
  CARRY_GRANT_TOPIC,
  CARRY_NON_INTERACTIVE_HINT,
  CARRY_TOPIC,
  carryGrantId,
  renderCarryTable,
  runCarryGate,
  toFileRow,
  type CarryDecision,
  type CarryGateArgs,
  type CarryGateResult,
} from './prompts/carry-gate.js';
export { resolveCarry, type ResolveOptions, type ResolveResult } from './prompts/carry-resolve.js';
export {
  DEFAULT_CP_EXCLUDES,
  effectiveExcludes,
  fmtBytes,
  isPathExcluded,
  measureCopy,
  toTarExcludes,
} from './prompts/dir-breakdown.js';
export {
  buildModelAuthPrompt,
  listAvailableSources,
  MODEL_AUTH_NONE,
  MODEL_AUTH_SETTING,
  MODEL_AUTH_TOPIC,
  parseModelAuthValue,
  resolveModelAuth,
  type AvailableSource,
  type ModelAuthGateArgs,
} from './prompts/model-auth-gate.js';
export { AGENT_SESSION_ENV_VARS, scrubAgentSessionEnv } from './agent-session-env.js';
export {
  ensurePtyDir,
  listPtySessions,
  newPtyRunId,
  newPtyToken,
  ptyDir,
  ptyLogPath,
  ptyMetaPath,
  ptySocketPath,
  readPtyMeta,
  removePtySession,
  writePtyMeta,
} from './pty-session.js';
export type { PtySessionMeta } from './pty-session.js';
export {
  ACCOUNTS_FILE,
  AccountsFileError,
  accountProblem,
  accountsFileProblem,
  readAccountsChecked,
  purgeAgentAccounts,
  storedAccountIds,
  defaultLoginPaths,
  decodePastedSecret,
  encodePastedSecret,
  findLegacyAccountSlots,
  pastedSecretProblem,
  resolveLoginAccount,
  readAccounts,
  readAccountSecret,
  removeAccount,
  upsertAccount,
  writeAccountSecret,
  withAccountsLock,
} from './llm-accounts.js';
export type {
  AccountSecretGate,
  AccountStoreOptions,
  LoginAccountRequest,
  PastedAccountSecret,
  WriteAccountSecretResult,
} from './llm-accounts.js';
// The skills library's PC-side modules (discovery, normalization, secret scan)
// and the skills digest cloud bases fold into their fingerprint.
export {
  LOCAL_SKILL_DIRS,
  SKILL_NAME_RE,
  discoverLocalSkills,
  readLocalSkill,
} from './skills/discover.js';
export type { LocalSkill } from './skills/discover.js';
export { parseSkillFrontmatter } from './skills/frontmatter.js';
export type { SkillFrontmatter } from './skills/frontmatter.js';
export { isSecretFileName, scanSkillFiles, shannonEntropy } from './skills/scan.js';
export type { SecretFinding } from './skills/scan.js';
export {
  readSkillTree,
  SkillTooLargeError,
  treeHash,
  type SkillHashCache,
  type SkillHashEntry,
} from './skills/tree.js';
export { assertSafePath, readTar, SkillTarError, writeTar } from './skills/tar.js';
export { SKILL_PROPOSAL_LIMITS } from './skills/proposal-limits.js';
export {
  agentSkillDirs,
  agentsForSkillDirs,
  compareSkills,
  isOutOfSync,
  skillDirOfPath,
} from './skills/compare.js';
export type {
  AgentSkillDirs,
  CompareHub,
  CompareLocal,
  CompareRow,
  SkillRowStatus,
} from './skills/compare.js';
export {
  AGENTS_SKILLS_DIR,
  agentsSkillDir,
  installCheck,
  installSkillFiles,
  linkDirsForAgents,
  pcSkillsInventory,
  readPcSkill,
  toPcSkill,
  uploadBlocker,
} from './skills/pc.js';
export type { InstallCheck, InstallOutcome, PcSkill, PcSkillsInventory } from './skills/pc.js';
export type { TarFile } from './skills/tar.js';
export type { SkillFile, SkillTree } from './skills/tree.js';
export {
  linkSkill,
  readSkillLinks,
  skillLinksPath,
  unlinkSkills,
  writeSkillLinks,
} from './skills/links.js';
export type { SkillLink } from './skills/links.js';
export {
  authoredTreeHash,
  bakeSkillsStamp,
  isLibraryEligible,
  localSkillsDigest,
  resetSkillsDigestMemo,
  skillsDigest,
  skillsMatchForSkip,
  skillsStaleness,
} from './skills/digest.js';
export type { SkillsStamp } from './skills/digest.js';
export {
  accountEnvClears,
  accountEnvPolicy,
  accountSuppressKeys,
  applyAccountEnv,
  boxAccount,
  accountDefaults,
  boxesOnAccount,
  NO_ACCOUNT_ENV,
  parseAccountFlags,
  resolveBoxAccounts,
  type AccountDefault,
  type AccountEnvPolicy,
  type ResolvedBoxAccounts,
} from './account-selection.js';
export {
  accountLoginDir,
  accountLoginRootDir,
  isAccountLoginCancelled,
  isAccountLoginWorker,
  sameLoginIdentity,
  type AccountLoginIdentity,
  isAccountLoginId,
  isTerminalLoginPhase,
  listAccountLoginSessions,
  loginWorkerAlive,
  readAccountLoginRenew,
  readAccountLoginRequest,
  readAccountLoginState,
  removeAccountLoginSession,
  takeAccountLoginCode,
  writeAccountLoginCancel,
  writeAccountLoginCode,
  writeAccountLoginRenew,
  writeAccountLoginRequest,
  writeAccountLoginState,
  type AccountLoginMode,
  type AccountLoginRenewState,
  type AccountLoginRequest,
  type AccountLoginWorkerPhase,
  type AccountLoginWorkerState,
} from './account-login-session.js';
export {
  GIT_ACCOUNT_PIN_ENV,
  GIT_ACCOUNTS_FILE_ENV,
  gitAccountPin,
  gitAccountPinEnv,
  gitAccountPinEnvForRepo,
  remoteHostOwner,
} from './git-account-pin.js';
export {
  BAKE_LEDGER_DIR,
  applyBakeResourceEvent,
  bakeLedgerPath,
  listBakeLedgerJobIds,
  readBakeLedger,
  removeBakeLedger,
  writeBakeLedger,
  type BakeLedger,
} from './bake-ledger.js';
export {
  adoptHubWideBoxInstructions,
  applyOwnerBoxInstructions,
  boxInstructionsForOwner,
  boxInstructionsPath,
  readBoxInstructions,
  writeBoxInstructions,
} from './box-instructions-store.js';

export { ensurePrivateDir, ensurePrivateFile, openPrivateAppend } from './private-files.js';
export {
  bakedByStamp,
  bakerLabel,
  keptSupersededLine,
  mayReapSuperseded,
  prepareCommandFor,
  reapSuperseded,
  type BakedByFields,
  type ReapDecision,
} from './bake-reap.js';
export {
  boxBrowserCommand,
  boxDesktopFor,
  desktopOpenCommand,
  type BoxDesktop,
} from './box-browser.js';
export {
  defaultMcpPlacement,
  expandMcpVars,
  libraryMcpName,
  looksLikeSecretValue,
  scanPcMcpServers,
  splitMcpValues,
} from './mcp/scan.js';
export type { McpScanOptions, McpScanResult, ScannedMcpServer } from './mcp/scan.js';
export {
  compareMcpServers,
  MCP_COMPARE_NONCE_RE,
  mcpSecretDigest,
  mcpShape,
  mcpSideDiff,
  mcpValueDigestKey,
  pcMcpInventory,
  sha256Hex,
  valueDigests,
} from './mcp/compare.js';
export type {
  McpCompareRow,
  McpCompareSide,
  McpCompareStatus,
  McpShapeDef,
  McpShapeField,
  PcMcpInventory,
  PcMcpInventoryOptions,
  PcMcpInventoryServer,
} from './mcp/compare.js';
export {
  isMcpInstallTarget,
  MCP_INSTALL_TARGETS,
  prepareMcpInstall,
  readPcMcpServer,
} from './mcp/pc-sync.js';
export type {
  McpInstallAction,
  McpInstallOptions,
  McpInstallOutcome,
  McpInstallPlan,
  McpInstallTarget,
  McpResolvedServer,
  PcMcpReadResult,
  PreparedMcpInstall,
} from './mcp/pc-sync.js';
export {
  detectLoopbackCallback,
  MIN_CALLBACK_PORT,
  type LoopbackCallback,
} from './link-callback.js';
export {
  CALLBACK_FORWARD_LINGER_MS,
  CALLBACK_FORWARD_TTL_MS,
  childProcessStream,
  dockerPortPipeArgv,
  openCallbackForward,
  requestPath,
  somethingListens,
  type BoxPortDial,
  type CallbackForward,
  type OpenForwardOptions,
  type OpenForwardResult,
} from './link-forward.js';
export {
  NOVNC_DIRS,
  NOVNC_PASTE_FILE,
  NOVNC_PASTE_JS,
  novncPasteInstallCommand,
} from './novnc-paste.js';
