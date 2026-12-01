// The hub API contract. One file per domain (`<domain>.ts`) exports its
// `<domain>Contract`; this index composes them under the domain's name, which
// is also its `/api/rpc/<domain>/<procedure>` path segment.
import { benchmarksContract } from './benchmarks.js';
import { devicesContract } from './devices.js';

export const hubApiContract = {
  devices: devicesContract,
  benchmarks: benchmarksContract,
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
