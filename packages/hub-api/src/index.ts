// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { activityContract, approvalsContract } from './approvals.js';
import { accountsContract } from './accounts.js';
import { devicesContract } from './devices.js';
import { iamContract } from './iam.js';
import { userContract } from './user.js';
import { projectsContract } from './projects.js';
import { skillsContract } from './skills.js';

export const hubApiContract = {
  devices: devicesContract,
  approvals: approvalsContract,
  activity: activityContract,
  accounts: accountsContract,
  skills: skillsContract,
  projects: projectsContract,
  iam: iamContract,
  user: userContract,
};
export type HubApiContract = typeof hubApiContract;

export { hubContract, NO_SECURITY, type HubApiMeta } from './base.js';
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
  securityOverviewSchema,
  teamSchema,
  type Invitation,
  type InvitationPreview,
  type Member,
  type MemberRoleName,
  type Organization,
  type Passkey,
  type SecurityOverview,
  type Team,
} from './iam.js';
export { meSchema, userContract, type Me } from './user.js';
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
export { opaque, tolerant, unchecked } from './lenient.js';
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
  normalizeProjectSubdirLocal,
  PROJECT_NAME_RE,
  projectSchema,
  projectsCommonSchemas,
  projectsContract,
  projectSeedSchema,
  promptRequestSchema,
  type Checkout,
  type CreatePreflight,
  type Project,
} from './projects.js';
export { contractRoutes, type ContractRoute } from './routes.js';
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
  newAccountName,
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
