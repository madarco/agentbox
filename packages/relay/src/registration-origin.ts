import { mergeOwnerStamp } from '@agentbox/core';
import type { BoxRegistration } from './types.js';

/** A project id as a registration may carry it: a short token, never a path. */
function projectIdOf(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v) ? v : undefined;
}

type Stamped =
  | 'repoKey'
  | 'originMachineId'
  | 'originMachineLabel'
  | 'originFolder'
  | 'projectId'
  | 'ownerUserId'
  | 'createdByUserId'
  | 'triggeredByUserId';

/**
 * The origin stamp of a (re-)registration. Most re-registers (start, resume,
 * rehydrate) send no origin at all, and one from another PC must not claim the
 * box: the repo key is refreshed when sent, the origin machine is kept from
 * the first registration that named one. The owner likewise: a re-register
 * never changes it, only a reassign does.
 */
export function mergeRegistrationOrigin(
  body: {
    repoKey?: unknown;
    originMachineId?: unknown;
    originMachineLabel?: unknown;
    originFolder?: unknown;
    projectId?: unknown;
    ownerUserId?: unknown;
    createdByUserId?: unknown;
    triggeredByUserId?: unknown;
  },
  existing: Pick<BoxRegistration, Stamped> | undefined,
): Pick<BoxRegistration, Stamped> {
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v : undefined;
  const repoKey = str(body.repoKey) ?? existing?.repoKey;
  const kept = existing?.originMachineId !== undefined;
  const originMachineId = kept ? existing.originMachineId : str(body.originMachineId);
  const originMachineLabel = kept
    ? existing.originMachineLabel
    : originMachineId
      ? str(body.originMachineLabel)
      : undefined;
  const originFolder = kept
    ? existing.originFolder
    : originMachineId
      ? str(body.originFolder)
      : undefined;
  // The project a hub built the box for is fixed at create: taken only from a
  // box's first registration. A box registered without one never gains one
  // later, or any re-registration could move an existing box into a project.
  const projectId = existing ? existing.projectId : projectIdOf(body.projectId);
  return {
    ...(projectId ? { projectId } : {}),
    ...(repoKey ? { repoKey } : {}),
    ...(originMachineId ? { originMachineId } : {}),
    ...(originMachineLabel ? { originMachineLabel } : {}),
    ...(originFolder ? { originFolder } : {}),
    ...mergeOwnerStamp(body, existing),
  };
}
