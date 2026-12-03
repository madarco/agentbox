// The organization guard of the boxes routes that are not contract procedures
// (streams, and the page routes that redirect).
import type { HubBackend } from '@/lib/boxes/backend-types';
import { requireOrg } from '@/lib/request-scope';

/** Whether the request's organization has box `id` (a box it has not does not exist for it). */
export function boxVisibleTo(req: Request, backend: HubBackend, id: string): Promise<boolean> {
  return backend.boxInOrganization(id, requireOrg(req));
}
