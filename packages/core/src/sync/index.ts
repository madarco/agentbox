/** Public surface of the core sync contracts. Implementation lives in
 * `@agentbox/sandbox-core`'s `sync/` folder and the two provider packages. */

export type { SyncDirection, SyncTopology, SyncParty, SyncConcern, SyncState } from './types.js';
export type {
  SyncTransport,
  TransportCaps,
  PushOptions,
  VolumeHostSource,
  SyncExecOptions,
  SyncExecResult,
} from './transport.js';
export { PullTooLargeError } from './transport.js';
export type { AgentId, AgentMode, QueueAgentKind } from './agent-kind.js';
export type {
  AgentCapabilities,
  AgentConfigRenderSpec,
  AgentCredential,
  AgentInstall,
  AgentInstallRecipe,
  AgentModelAuthSpec,
  AgentModelAuthSource,
  AgentModelAuthIngest,
  AgentCloneSpec,
  AgentPathMap,
  AgentPerBoxCarry,
  AgentPullSpec,
  AgentPushTarget,
  AgentSeedSpec,
  AgentSkillsSpec,
  AgentMcpSpec,
  AgentPaneTitleSpec,
  AgentServiceExpose,
  AgentServiceReadyWhen,
  AgentServiceSpec,
  AgentServiceTask,
  AgentServiceUrlField,
  AgentSettings,
  AgentSettingSpec,
  AgentStateBackupSpec,
  AgentSyncSpec,
  AgentWatchSpec,
} from './agent-spec.js';
export {
  agentPushExcludes,
  requireAgentCredential,
  LIVE_DATABASE_EXCLUDES,
  resolveAgentInstall,
  BOX_USER,
  BOX_HOME,
  BOX_CREDS_DIR,
  agentDirPrelude,
  isServiceAgent,
  enumListMembers,
  modelAuthSourceId,
  modelAuthEnvKey,
  BOX_ASSET_DIR,
  SETUP_GUIDE_PATH,
  IDENTITY_RULE_SET,
  IDENTITY_RULES_SENTINEL,
  BOX_SKILLS_LIBRARY_DIR,
  agentLaunchFlags,
  agentLaunchPrelude,
} from './agent-spec.js';
export type {
  AgentActivityState,
  AgentPlanPayload,
  AgentQuestionPayload,
  AgentStatusEntry,
  AgentStatusMap,
} from './agent-status.js';
export {
  AGENT_ACTIVITY_STATES,
  LEGACY_AGENT_STATUS_KEYS,
  isAgentActivityState,
  isRemoteControlUrl,
  parseAgentStatusEntry,
  normalizeAgentStatus,
  legacyAgentStatusFields,
  pickPrimaryAgent,
} from './agent-status.js';
export {
  BUILTIN_AGENT_KINDS,
  isAgentKind,
  toSyncKind,
  toQueueKind,
  normalizeLastAgent,
} from './agent-kind.js';
export type {
  AccountsFile,
  LegacyAccountSlot,
  LlmAccount,
  LlmAccountIdentity,
  LlmAccountKind,
  MigrateAccountsOptions,
} from './llm-accounts.js';
export {
  ACCOUNT_NAME_INFIX,
  ACCOUNTS_CUSTODY_SEGMENT,
  DEFAULT_ACCOUNT_ID,
  LLM_ACCOUNT_KINDS,
  accountCloudSubpath,
  sharedProjectsVolume,
  cleanIdentityField,
  IDENTITY_FIELD_MAX,
  accountConfigVolume,
  accountCustodyPath,
  accountIdProblem,
  normalizeAccountName,
  accountKindProblem,
  accountTokenProblem,
  accountSecretPath,
  agentAccountKinds,
  agentIdProblem,
  accountOwnedBy,
  findAccount,
  freeAccountId,
  personalDefaultId,
  personalDefaultOf,
  resolveOwnerAccount,
  isDefaultAccount,
  migrateAccountsFile,
  namedAccounts,
} from './llm-accounts.js';
export type { ConflictVerdict, ConflictPolicy, Reconciler } from './reconciler.js';
export type {
  WorkspaceResyncPorts,
  ResyncWorktree,
  ResyncExecResult,
  RepoResyncResult,
} from './workspace.js';
export type { SyncContext } from './context.js';
export type { ProviderSync, CarryApplyResult } from './provider-sync.js';
export { dryRunProviderSync, SYNC_DRYRUN_ENV } from './provider-sync.js';
export { resolveSyncTopology } from './topology.js';
export type { GitRpcParams } from './git-refs.js';
export type { DownloadKind } from './files.js';
export { parseDownloadKind, resolveHostPath } from './files.js';
export { realpathSafe, isInside, isContainedInWorkspace, looksLikeSecret } from './containment.js';
export {
  SCRATCH_BRANCH_PREFIX,
  isScratchBranch,
  resolveRemote,
  resolveLandDest,
  landRefspec,
  upstreamRef,
  remoteTrackingRef,
  isResolvedBranch,
  sanitizeGitArgs,
  pushRefspecTarget,
  pushDestructiveReason,
} from './git-refs.js';
export type { AgentLiveUsageView } from './live-status-view.js';
export {
  contextFillPct,
  formatCostUsd,
  formatTokenCount,
  isLiveActivityState,
  liveActivity,
  usageBreakdown,
  usageSummary,
  usageTotal,
} from './live-status-view.js';
export {
  applySkillsManifest,
  filledManifestEntry,
  type SkillsManifestResult,
} from './skills-manifest.js';
