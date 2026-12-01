// Pending host-action approvals: the block-mode prompt mailbox the relay keeps
// in memory (`handle.prompts`), listed and answered for one organization.
// Reached from lib/hub-backend.ts, which the custom server bundles, so imports
// stay relative and Node-only.
import {
  ALL_ORGANIZATIONS,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_TENANT_SCOPE,
  organizationOf,
  type TenantFilter,
} from '@agentbox/core';
import type { PendingApproval, RelayServerHandle } from '@agentbox/relay';
import type { ActionResult } from '../../../lib/boxes/backend-types';
import type { Approval } from '../../../lib/boxes/types';

export function mapApproval(p: PendingApproval): Approval {
  return {
    id: p.id,
    boxId: p.boxId,
    kind: p.ev.kind,
    message: p.ev.message,
    detail: p.ev.detail,
    command: p.ev.context?.command,
    cwd: p.ev.context?.cwd,
    argv: p.ev.context?.argv,
    defaultAnswer: p.ev.defaultAnswer ?? 'n',
    createdAt: Date.parse(p.createdAt) || Date.now(),
    ...(p.ev.url !== undefined ? { url: p.ev.url } : {}),
    ...(p.ev.autoOpen === true ? { autoOpen: true } : {}),
  };
}

type ApprovalsHandle = Pick<RelayServerHandle, 'prompts' | 'store' | 'subscribers'>;

/**
 * The mailbox holds no organization: an approval belongs to its box's. A box
 * the store does not know (already forgotten, or a prompt mirrored from a PC
 * relay) is the hub's own, so the default organization's.
 */
function boxVisibility(
  handle: ApprovalsHandle,
  filter: TenantFilter,
): (boxId: string) => Promise<boolean> {
  const org = organizationOf(filter);
  const seen = new Map<string, Promise<boolean>>();
  const check = async (boxId: string): Promise<boolean> => {
    if (org === null) return true;
    if (await handle.store.getBox(boxId, filter).catch(() => undefined)) return true;
    if (org !== DEFAULT_ORGANIZATION_ID) return false;
    return !(await handle.store.getBox(boxId, ALL_ORGANIZATIONS).catch(() => undefined));
  };
  return (boxId) => {
    let v = seen.get(boxId);
    if (!v) {
      v = check(boxId);
      seen.set(boxId, v);
    }
    return v;
  };
}

export async function listApprovals(
  handle: ApprovalsHandle,
  filter: TenantFilter,
): Promise<Approval[]> {
  const visible = boxVisibility(handle, filter);
  const all = handle.prompts.all();
  const keep = await Promise.all(all.map((p) => visible(p.boxId)));
  return all.filter((_, i) => keep[i]).map(mapApproval);
}

/**
 * Mirror POST /admin/prompts/answer's block branch, in-process: resolving the
 * entry fulfills the Promise the /rpc handler is awaiting (box unblocks), and
 * the broadcast clears any attached-terminal footer. An approval of another
 * organization's box answers as if it did not exist.
 */
export async function answerApproval(
  handle: ApprovalsHandle,
  id: string,
  answer: 'y' | 'n',
  cancelled?: boolean,
  openedByClient?: boolean,
  filter: TenantFilter = DEFAULT_TENANT_SCOPE,
): Promise<ActionResult> {
  const boxId = handle.prompts.boxFor(id);
  if (!boxId || !(await boxVisibility(handle, filter)(boxId))) {
    return { ok: false, error: 'no pending approval' };
  }
  // The bool is the claim: several surfaces may race to open the same
  // `open-link`, and only the first one through here gets `ok: true`.
  if (!handle.prompts.resolve(id, answer, cancelled, openedByClient)) {
    return { ok: false, error: 'no pending approval' };
  }
  handle.subscribers.broadcast(boxId, 'prompt-resolved', { id });
  return { ok: true };
}
