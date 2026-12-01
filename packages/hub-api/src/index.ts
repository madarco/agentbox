// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { devicesContract } from './devices.js';
import { projectsContract } from './projects.js';

export const hubApiContract = {
  devices: devicesContract,
  projects: projectsContract,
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
