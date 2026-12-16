// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { benchmarksContract } from './benchmarks.js';
import { boxesContract, jobsContract } from './boxes.js';
import { activityContract, approvalsContract } from './approvals.js';
import { accountsContract } from './accounts.js';
import { devicesContract } from './devices.js';
import { iamContract } from './iam.js';
import { userContract } from './user.js';
import { historyContract } from './history.js';
import { usageContract } from './usage.js';
import { projectsContract } from './projects.js';
import { skillsContract } from './skills.js';
import { mcpContract } from './mcp.js';
import { mcpClientsContract } from './mcp-clients.js';
import { systemContract } from './system.js';
import { managersContract, tasksContract, workspacesContract } from './workspaces.js';

export const hubApiContract = {
  devices: devicesContract,
  benchmarks: benchmarksContract,
  approvals: approvalsContract,
  activity: activityContract,
  accounts: accountsContract,
  history: historyContract,
  usage: usageContract,
  skills: skillsContract,
  mcp: mcpContract,
  mcpClients: mcpClientsContract,
  projects: projectsContract,
  iam: iamContract,
  user: userContract,
  system: systemContract,
  workspaces: workspacesContract,
  managers: managersContract,
  tasks: tasksContract,
  boxes: boxesContract,
  jobs: jobsContract,
};
export type HubApiContract = typeof hubApiContract;

export { hubContract, NO_SECURITY, type HubApiMeta } from './base.js';
export * from './history.js';
export * from './usage.js';
export * from './mcp-clients.js';
export {
  API_ERROR_STATUS,
  apiError,
  apiErrorBodySchema,
  apiErrors,
  fromApiErrorBody,
  isApiErrorCode,
  toApiError,
  type ApiErrorBody,
  type ApiErrorCode,
} from './errors.js';
export {
  devicesContract,
  deviceSchema,
  pendingCodeSchema,
  type Device,
  type PendingCode,
} from './devices.js';
export {
  iamContract,
  INVITATION_EXPIRY_DAYS,
  invitationPreviewSchema,
  invitationSchema,
  invitationStatusSchema,
  memberRoleSchema,
  memberSchema,
  organizationSchema,
  passkeySchema,
  removalItemSchema,
  removalSchema,
  removalStepSchema,
  securityOverviewSchema,
  teamSchema,
  type Invitation,
  type InvitationPreview,
  type Member,
  type MemberRoleName,
  type Organization,
  type Passkey,
  type Removal,
  type RemovalItem,
  type RemovalStep,
  type SecurityOverview,
  type Team,
} from './iam.js';
export {
  githubLinkSchema,
  memberProfileSchema,
  meSchema,
  userContract,
  userGitIdentitySchema,
  type GitHubLink,
  type Me,
  type MemberProfile,
  type UserGitIdentity,
} from './user.js';
export {
  ACTIVITY_EVENT_TYPE_VALUES,
  activityContract,
  activityEventSchema,
  approvalsContract,
  approvalSchema,
  type ActivityEventView,
  type ApprovalView,
} from './approvals.js';
export * from './skills.js';
export * from './mcp.js';
export {
  branchListSchema,
  checkoutsContract,
  checkoutSchema,
  checkpointDefaultResultSchema,
  checkpointItemSchema,
  checkpointListingSchema,
  checkpointRemoveResultSchema,
  checkpointsContract,
  createPreflightSchema,
  multiRepoProjectSchema,
  repoProjectSchema,
  PROJECT_CONFIG_MAX_BYTES,
  PROJECT_NAME_RE,
  projectConfigSchema,
  projectRepoSchema,
  projectSchema,
  projectsCommonSchemas,
  projectsContract,
  projectSeedSchema,
  promptRequestSchema,
  type Checkout,
  type CreatePreflight,
  type MultiRepoProject,
  type RepoProject,
  type Project,
  type ProjectConfig,
  type ProjectRepo,
} from './projects.js';
export { contractRoutes, type ContractRoute } from './routes.js';
export {
  benchmarksComponents,
  benchmarksContract,
  labRequestProblem,
  perfBootSchema,
  perfBoxesSchema,
  perfThroughputSchema,
  perfTurnsSchema,
  type LabScheduleInput,
  type LabStartInput,
} from './benchmarks.js';
export {
  accountsContract,
  accountAgentSchema,
  accountAuthSchema,
  accountDefaultSchema,
  accountIdentitySchema,
  accountImportResultSchema,
  accountKindSchema,
  accountLimitsSchema,
  accountLimitWindowSchema,
  accountLoginSchema,
  accountPolicySchema,
  accountRenewSchema,
  accountSchema,
  type Account,
  type AccountAgent,
  type AccountAuth,
  type AccountDefault,
  type AccountIdentity,
  type AccountImportResult,
  type AccountKind,
  type AccountLimits,
  type AccountLimitWindow,
  type AccountLogin,
  type AccountPolicy,
  type AccountRenew,
} from './accounts.js';
export { asReturned } from './as-returned.js';
export {
  BAKEABLE_AGENTS,
  boxInstructionsSchema,
  HOST_ALIAS_RE,
  systemCommonSchemas,
  systemContract,
  type AgentInfo,
  type BoxInstructionsView,
  type HubPrompts,
  type ProviderInfo,
  type SystemInfo,
} from './system.js';
export * from './workspaces.js';
export * from './boxes.js';
export * from './owners.js';
export { newAccountName, normalizeProjectSubdirLocal } from './helpers.js';
