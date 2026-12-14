// The approvals slice of the host backend (app/(approvals)/lib/approvals.ts).
// `HubBackend` extends it, so callers still see one object. Pure types.
import type { TenantFilter } from '@agentbox/core';
import type { ActionResult } from '../../../lib/boxes/backend-types';
import type { Approval } from '../../../lib/boxes/types';

export interface ApprovalsBackend {
  /** The pending host-action approvals of `filter`'s organization's boxes. */
  listApprovals(filter: TenantFilter): Promise<Approval[]>;
  // Answer a pending host-action approval; resolves the parked in-box RPC.
  // `cancelled` marks a dismissal distinctly from a plain deny in the audit
  // trail (the `agent approve --cancel` capability); both resolve as not-approved.
  // `openedByClient` is for `open-link` only: the caller already opened the URL
  // on its own machine, so the host must not open it again. Answering is also
  // the CLAIM — `ok: false` means another surface got there first. `filter`
  // defaults to the default organization.
  answerApproval(
    id: string,
    answer: 'y' | 'n',
    cancelled?: boolean,
    openedByClient?: boolean,
    filter?: TenantFilter,
    /** The person answering, recorded on the ledger (`approval.answered`). */
    answeredBy?: string | null,
    /** `open-link` only: `box` opens it in the box's own browser instead. */
    openIn?: 'host' | 'box',
  ): Promise<ActionResult>;
}
