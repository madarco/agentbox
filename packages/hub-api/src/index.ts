// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { activityContract, approvalsContract } from './approvals.js';
import { devicesContract } from './devices.js';

export const hubApiContract = {
  devices: devicesContract,
  approvals: approvalsContract,
  activity: activityContract,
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
  ACTIVITY_EVENT_TYPE_VALUES,
  activityContract,
  activityEventSchema,
  approvalsContract,
  approvalSchema,
  type ActivityEventView,
  type ApprovalView,
} from './approvals.js';
export { contractRoutes, type ContractRoute } from './routes.js';
