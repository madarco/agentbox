// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { devicesContract } from './devices.js';
import { iamContract } from './iam.js';
import { userContract } from './user.js';

export const hubApiContract = {
  devices: devicesContract,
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
export { contractRoutes, type ContractRoute } from './routes.js';
