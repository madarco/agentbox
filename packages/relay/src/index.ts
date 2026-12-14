export {
  DEFAULT_BOX_RELAY_PORT,
  DEFAULT_RELAY_PORT,
  RELAY_CONTAINER_NAME,
  RELAY_NETWORK_NAME,
  RELAY_IMAGE_REF,
  RELAY_EVENT_RING_SIZE,
} from './types.js';
export type {
  BoxKind,
  BoxNoticeEvent,
  BoxRegistration,
  SkillSelection,
  BoxWorktree,
  BridgeActionResultBody,
  BridgePollResponse,
  BrowserOpenRpcParams,
  BrowserOpenRpcResult,
  CheckpointRpcParams,
  ClearNoticeBody,
  CpRpcParams,
  DownloadKind,
  DownloadRpcParams,
  GitRpcParams,
  GitRpcResult,
  HostAction,
  HostActionResult,
  NoticeKind,
  PostEventBody,
  PostRpcBody,
  PromptAnswerBody,
  PromptAskEvent,
  OpenLinkTarget,
  OpenLinkCallback,
  PromptContext,
  PromptKind,
  RegisterBoxBody,
  RelayEvent,
  SetNoticeBody,
} from './types.js';
export {
  registrationToBoxRecord,
  normalizeRegistrationAgent,
  registrationAgents,
  buildSshTarget,
  type RegistrationToRecordOptions,
} from './registration-to-record.js';
export { HostActionQueue } from './host-action-queue.js';
export {
  HostReachQueue,
  DEFAULT_HOST_REACH_TIMEOUT_MS,
  type HostReachCandidate,
  type HostReachOutcome,
  type HostReachRoute,
  type HostReachTried,
  type HostReachUnreachable,
} from './host-reach.js';
export { HostReachPoller, type HostReachPollerDeps } from './host-reach-poller.js';
export {
  executePcSkillsAction,
  isPcSkillsMethod,
  pcSkillsActionId,
  PC_SKILLS_METHODS,
  type PcSkillsDeps,
  type PcSkillsExport,
  type PcSkillsExportParams,
  type PcSkillsInstallParams,
  type PcSkillsMethod,
} from './pc-skills.js';
export {
  executePcMcpSyncAction,
  isPcMcpSyncMethod,
  PC_MCP_SYNC_METHODS,
  type PcMcpExport,
  type PcMcpInstallResult,
  type PcMcpSyncDeps,
  type PcMcpSyncInventory,
  type PcMcpSyncMethod,
} from './pc-mcp-sync.js';
export {
  PcMcpError,
  PcMcpHost,
  pcGrantToolGate,
  type PcMcpCall,
  type PcMcpHostOptions,
} from './pc-mcp.js';
export { isMcpPcMethod, MCP_PC_CLOSE_METHOD, MCP_PC_METHOD } from './mcp-pc-route.js';
export { SseFrameReader, type SseFrame } from './sse-read.js';
export {
  cpCacheKey,
  cpCacheKeyInput,
  cpCacheMetaPath,
  cpCachePrefix,
  cpCachePrefixes,
  cpCacheTarPath,
  describeCacheAge,
  type CpCacheMeta,
} from './cp-cache.js';
export { captureCpCacheEntry, type CpCacheCaptureDeps } from './cp-cache-capture.js';
export { CloudBoxPoller, CloudBoxPollers, type CloudBoxPollerDeps } from './cloud-poller.js';
export { BoxRegistry, EventBuffer } from './registry.js';
export {
  CredentialsFanout,
  CREDENTIALS_UPDATED_EVENT,
  type CredentialsFanoutDeps,
  type CredentialsHandleResult,
} from './credentials-fanout.js';
export {
  CREDENTIALS_ALIVE_EVENT,
  CREDENTIALS_DEAD_EVENT,
  handleCredentialsDead,
  parseCredentialsDead,
} from './credentials-dead.js';
export { type Store, type PromptRow, type UnownedAssigned } from './store/store.js';
export { MemoryStore, type MemoryStoreParts } from './store/memory-store.js';
export { gateApproval, type ApprovalGate, type GateDeps, type PromptMode } from './permission.js';
export { resolveWorktree, toBoxWorkspacePath } from './worktree.js';
export {
  activeGitHubCredentials,
  ensureRepoTokenHelper,
  GIT_REPO_TOKENS_ENV,
  GitHubCredentialError,
  GitHubCredentials,
  hubGitEnv,
  installGitHubCredentials,
  isGitHubCredentialError,
  openedForLine,
  repoRef,
  repoTokenGitEnv,
  withOpenedFor,
  type GhCredentialSource,
  type GhSpawnCredential,
  type GitCredentialSource,
  type GitHubCredentialDeps,
  type GitHubUserLink,
  type GitOwnerAdoption,
  type GitSpawnCredential,
} from './github-credentials.js';
export { leaseTokenResult } from './lease.js';
export {
  drainOneCreateJob,
  drainCreateJobs,
  makeControlPlaneCreateBox,
  clonePlan,
  carryIntoRepo,
  type ClonePlanEntry,
  cloneRepoWithLfs,
  type CreateBoxFn,
  type CreateBoxDeps,
  type CloneRepoRunGit,
} from './create-worker.js';
export {
  PORTABLE_CREATE_OPT_KEYS,
  type CreateJobRequest,
  type CreateJobRepo,
  type CreateJobRequestOpts,
  type CreateJobResult,
  type CreateJobRow,
  type PortableCreateOptKey,
} from './store/store.js';
export {
  ghHostFromRemote,
  parseGitRemote,
  repoSlugFromRemote,
  toAuthedHttpsUrl,
  toHttpsUrl,
  type GhRemoteHost,
  type ParsedGitRemote,
} from './git-pat.js';
export {
  GIT_ACCOUNT_PIN_ENV,
  GIT_ACCOUNTS_FILE_ENV,
  GIT_CREDENTIAL_HELPER_SOURCE,
  OVERBROAD_SCOPES,
  activateGitAccounts,
  activeGitAccountsFile,
  deactivateGitAccounts,
  editGitAccounts,
  findGitAccount,
  gitAccountEnv,
  gitAccountForRemote,
  gitAccountHostProblem,
  gitAccountOwnerProblem,
  gitAccountPin,
  gitAccountPinEnv,
  gitAccountView,
  githubApiBase,
  ghAccountSpawnEnv,
  ghTokenSpawnEnv,
  ghForeignHost,
  maskTokens,
  normalizeGitHost,
  overbroadScopes,
  readGitAccountsSync,
  refreshGitAccountHelperEnv,
  remoteHostOwner,
  type GitAccount,
  type GitAccountCheck,
  type GitAccountSource,
  type GitAccountsFile,
  type GhAccountSpawn,
  type GitAccountView,
} from './git-accounts.js';
export {
  handleRelayRequest,
  type ControlPlaneDeps,
  type GenericRequest,
  type RelayResponse,
} from './core/handler.js';
export { PostgresStore, type PostgresStoreOptions } from './store/postgres-store.js';
export {
  SqliteStore,
  type SqliteStoreOptions,
  DEFAULT_SQLITE_STORE_PATH,
} from './store/sqlite-store.js';
export { PG_SCHEMA_SQL, SQLITE_SCHEMA_SQL } from './store/schema.js';
export { WriteThroughStore, type WriteThroughParts } from './store/write-through-store.js';
export { RemoteStore, type RemoteStoreOptions } from './store/remote-store.js';
export {
  applyStoreOp,
  isStoreRpcMethod,
  type StoreRpcRequest,
  type StoreRpcResponse,
} from './store/store-rpc.js';
export {
  handleStoreRpcRequest,
  isStoreRpcPath,
  STORE_RPC_PATH,
  type StoreRpcRouteRequest,
  type StoreRpcRouteResponse,
  type StoreRpcRouteDeps,
} from './store/store-rpc-routes.js';
export { makeStore } from './store/index.js';
export {
  type CustodyStore,
  type CustodyEntry,
  type CustodyPutResult,
  CustodyPathError,
  CustodyTooLargeError,
  normalizeCustodyPath,
  normalizeCustodyPrefix,
  custodyDigest,
  CUSTODY_SCOPES,
} from './custody/store.js';
export { FsCustodyStore, DEFAULT_CUSTODY_DIR } from './custody/fs-store.js';
export {
  handleCustodyRequest,
  handleCustodyBlobRequest,
  isCustodyPath,
  isCustodyBlobPath,
  CUSTODY_PATH_PREFIX,
  CUSTODY_BLOB_PATH_PREFIX,
  type CustodyRequest,
  type CustodyResponse,
  type CustodyBlobRequest,
  type CustodyBlobResponse,
  type CustodyRouteDeps,
} from './custody/routes.js';
export {
  handleRemoteBoxesRequest,
  isRemoteBoxesPath,
  REMOTE_BOXES_PREFIX,
  type RemoteBoxesRequest,
  type RemoteBoxesResponse,
  type RemoteBoxesDeps,
} from './remote-boxes.js';
export {
  askPrompt,
  type AutoApprovePolicy,
  isPromptAnswerBody,
  type PendingApproval,
  PendingPrompts,
  PromptSubscribers,
  type PromptResolution,
} from './prompts.js';
export { HubNotifier } from './hub-notifier.js';
export { BoxNotices } from './notices.js';
export { hashRpcParams, HostInitiatedTokens } from './host-initiated.js';
export {
  appJwt,
  GITHUB_APP_FILE_ENV,
  githubAppFilePath,
  githubAppHost,
  GitHubAppLeaser,
  INSTALLATION_TOKEN_PERMISSIONS,
  loadGitHubAppConfig,
  type GitHubAppConfig,
  type GitHubAppLeaserOptions,
  type LeasedToken,
} from './github-app.js';
export {
  argvIsExplicitlyAllowed,
  CREDENTIAL_ARGV_PATTERNS,
  ghToolEnabled,
  hostToolInstalled,
  refuseCredentialArgv,
  refuseDeniedArgv,
  refuseIfGhDisabled,
  renderToolList,
  renderToolListJson,
  resolveToolGrant,
  runGrantedTool,
  toolRequestsEnabled,
  type ToolListRpcParams,
  type ToolRequestRpcParams,
  type ToolRunRpcParams,
} from './host-tools.js';
export {
  _resetHostBinReadyCacheForTests,
  assertHostBinReady,
  hostBinExists,
  runHostBinary,
  HOST_EXEC_DEFAULT_TIMEOUT_MS,
} from './host-exec.js';
export {
  assertGhReady,
  checkoutGuards,
  GH_BLOCKED,
  GH_DESTRUCTIVE,
  ghDestructiveTarget,
  ghRunContext,
  injectPrCreateHead,
  PR_CREATE_NO_HEAD_REFUSAL,
  prCreateHasExplicitHead,
  prCreateNeedsHead,
  refuseBlockedGhCall,
  refuseCheckoutByDefault,
  refuseGhApiInput,
  resolveGhTarget,
  runHostGh,
  _resetGhReadyCacheForTests,
  type GhExecRpcParams,
  type GhTarget,
  type RunHostGhOptions,
} from './gh.js';
export {
  BoxStatusStore,
  isValidBoxStatus,
  normalizeBoxStatus,
  type BoxStatusSnapshot,
} from './status-store.js';
export {
  createRelayServer,
  registeredBoxAccounts,
  registeredBoxesOnAccount,
  startRelayServer,
  type RelayMode,
  type RelayServerHandle,
  type RelayServerOptions,
} from './server.js';
export { startRelayDaemon, type RelayDaemonHandle } from './daemon.js';
export {
  setCloudBackendLoader,
  type CloudBackendLoader,
  type CloudCpModule,
} from './host-actions.js';
export {
  loadAutopauseConfig,
  selectBoxesToPause,
  startAutopauseLoop,
  type AutopauseConfig,
  type AutopauseLoopDeps,
  type AutopauseLoopHandle,
  type BoxScanEntry,
  type CoarseAgentState,
  type ContainerState,
} from './autopause.js';
export {
  EGRESS_CACHE_FILE,
  FIREWALL_PROVIDERS,
  selectFirewallBoxes,
  startEgressWatchLoop,
  type EgressCache,
  type EgressWatchDeps,
  type EgressWatchHandle,
} from './egress-watch.js';
export {
  selectBoxesToRenew,
  startCloudKeepaliveLoop,
  type CloudKeepaliveLoopDeps,
  type CloudKeepaliveLoopHandle,
  type KeepaliveAgentState,
  type KeepaliveScanEntry,
  type RenewDecision,
} from './cloud-keepalive.js';
export {
  selectPersistentBoxesToStart,
  startPersistentBoxLoop,
  type PersistentBoxEntry,
  type PersistentBoxLoopDeps,
  type PersistentBoxLoopHandle,
} from './persistent-boxes.js';
export {
  startRetentionLoop,
  type RetentionLoopDeps,
  type RetentionLoopHandle,
} from './retention.js';
export {
  countWorkingSlots,
  defaultCountRunningBoxes,
  defaultCountWorkingBoxes,
  deleteJob,
  enqueueQueueJob,
  enqueuePrepareJob,
  cancelQueueJob,
  CANCEL_GRACE_MS,
  loadQueue,
  loadQueueConfig,
  occupiesWorkingSlot,
  PREPARE_MAX_CONCURRENT_PER_PROVIDER,
  QUEUE_DIR,
  QUEUE_LOGS_DIR,
  queueLogPath,
  queueLoginCodePath,
  readActiveAgent,
  readJob,
  countRunningPrepareJobsByProvider,
  selectNextRunnable,
  selectNextRunnableByWorking,
  selectNextRunnableForeground,
  selectNextRunnablePrepare,
  startQueueLoop,
  STARTUP_GRACE_MS,
  takeQueueLoginCode,
  waitForFile,
  writeJob,
  writeQueueLoginCode,
  type CountWorkingFn,
  type EnqueueQueueJobInput,
  type EnqueueQueueJobResult,
  type EnqueuePrepareJobInput,
  type QueueAgentKind,
  type QueueConfig,
  type QueueJob,
  type QueueJobCreateOpts,
  type QueueJobLogin,
  type QueueJobPrepare,
  type QueueJobOpenTerminal,
  type QueueJobStatus,
  type QueueLoopDeps,
  type QueueLoopHandle,
  type RunningCountFn,
  type WorkingAgentState,
  type WorkingSlotEntry,
} from './queue.js';

// Workspaces: the folder that groups projects, its task list, and the host-local
// manager agent session. Exported as one surface — the hub's workspace backend
// slice is the only consumer and it needs all three together.
export * from './workspaces/index.js';
export * from './checkouts/index.js';
// The activity ledger (usage dashboard Phase 1): every box's lifecycle, pushes and PRs.
export * from './activity/index.js';
export { mergeRegistrationOrigin } from './registration-origin.js';
export {
  prMergeRepo,
  prMergeTarget,
  prViewArgs,
  recordBoxGhResult,
  recordBoxGitPush,
  recordBoxPushed,
  recordCreateJobTimeline,
  type BoxGitPushOptions,
  type BoxPushNotice,
  type BoxTimelineContext,
  type GitPushOrigin,
} from './timeline-hooks.js';
export {
  BOX_PROJECT_KEY,
  HistoryRelay,
  projectCaptureEnabled,
  shippedAgents,
  type HistoryRelayDeps,
} from './history/history-relay.js';
export {
  MATERIALIZED_FILE,
  readMaterialized,
  writeMaterialized,
  type MaterializedEntry,
  type MaterializedManifest,
} from './history/materialized.js';
export { dockerHistorySource, untarSingleFile } from './history/docker-source.js';
export { collectHostSecrets } from './history/host-secrets.js';
export { runHistoryRpc } from './history/rpc.js';
export { askMcpApproval, MCP_APPROVAL_TTL_MS, runMcpRpc } from './mcp-rpc.js';
export {
  HOST_SESSIONS_STATUS_FILE,
  HostSessionWatcher,
  defaultHostSinkResolver,
  hostWatchedAgents,
  httpHistorySink,
  knownProjectFolders,
  localHostSource,
  readHostSessionsStatus,
  type HostProjectStatus,
  type HostSessionWatcherDeps,
  type HostSessionsStatus,
  type HostSink,
} from './history/host-watcher.js';
export {
  hostProjectDecisions,
  setHostSessionsEnabled,
  setHostSessionsProject,
  type HostDecisions,
  type HostProjectDecision,
  type HostProjectMode,
} from './history/host-settings.js';
export {
  SKILL_BLOB_CHUNK_BYTES,
  boxSkillsRecordPath,
  parseSkillSelection,
  resolveBoxSkills,
  runSkillsRpc,
  skillContextForRegistration,
} from './skills-rpc.js';
export type { BoxSkill, BoxSkillContext, BoxSkillsRecord, SkillsGetResult } from './skills-rpc.js';
export {
  boxMcpRecordPath,
  isMcpLibraryMethod,
  parseMcpSelection,
  resolveBoxMcp,
  runMcpLibraryRpc,
} from './mcp-servers-rpc.js';
export type {
  BoxMcpRecord,
  BoxMcpServer,
  McpEnvResult,
  McpServersResult,
} from './mcp-servers-rpc.js';
export { isLocalRequest, isLoopbackAddress } from './admin-gate.js';
export { tenantOfBox } from './box-tenant.js';
export {
  dropLoginClear,
  loginClearMarks,
  loginClearOf,
  loginClearPath,
  markLoginClear,
} from './login-clear.js';
export { offerBrowserOpen, type BoxLinkOps, type OpenLinksIn } from './open-link.js';
// Moved to @agentbox/sandbox-core so a CLI login can carry its callback too;
// re-exported here for the relay's existing callers.
export {
  childProcessStream,
  detectLoopbackCallback,
  openCallbackForward,
  type BoxPortDial,
  type CallbackForward,
  type LoopbackCallback,
} from '@agentbox/sandbox-core';
export { boxHasDisplay, defaultBoxLinkOps } from './box-link-ops.js';
