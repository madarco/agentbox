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
import { readState } from '@agentbox/sandbox-core';
import { recordActivity, type PendingApproval, type RelayServerHandle } from '@agentbox/relay';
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
    ...(p.ev.targets ? { targets: p.ev.targets } : {}),
    ...(p.ev.preferredTarget ? { preferredTarget: p.ev.preferredTarget } : {}),
    ...(p.ev.callback ? { callback: p.ev.callback } : {}),
  };
}

type ApprovalsHandle = Pick<RelayServerHandle, 'prompts' | 'store' | 'subscribers'>;

/**
 * The mailbox holds no organization: an approval belongs to its box's, by the
 * rule of `app/(boxes)/lib/box-scope.ts`. A box the store does not know (already
 * forgotten, or a prompt mirrored from a PC relay) is whose its record says,
 * else the hub's own: the default organization's. A store that cannot
 * answer hides the approval rather than guessing.
 */
async function visibleBoxes(
  handle: ApprovalsHandle,
  boxIds: readonly string[],
  filter: TenantFilter,
): Promise<Set<string>> {
  const org = organizationOf(filter);
  if (org === null || boxIds.length === 0) return new Set(boxIds);
  try {
    const own = new Set((await handle.store.listBoxes(filter)).map((b) => b.boxId));
    const rest = boxIds.filter((id) => !own.has(id));
    if (rest.length === 0) return own;
    const known = new Set((await handle.store.listBoxes(ALL_ORGANIZATIONS)).map((b) => b.boxId));
    const records = new Map((await readState()).boxes.map((b) => [b.id, b.tenant]));
    for (const id of rest) {
      if (known.has(id)) continue;
      if ((records.get(id)?.organizationId ?? DEFAULT_ORGANIZATION_ID) === org) own.add(id);
    }
    return own;
  } catch {
    return new Set();
  }
}

/** A create job's approval names its organization; any other is its box's. */
async function visibleApprovals(
  handle: ApprovalsHandle,
  all: readonly PendingApproval[],
  filter: TenantFilter,
): Promise<PendingApproval[]> {
  const org = organizationOf(filter);
  const boxBound = all.filter((p) => !p.organizationId);
  const visible = await visibleBoxes(handle, [...new Set(boxBound.map((p) => p.boxId))], filter);
  return all.filter((p) =>
    p.organizationId ? org === null || p.organizationId === org : visible.has(p.boxId),
  );
}

export async function listApprovals(
  handle: ApprovalsHandle,
  filter: TenantFilter,
): Promise<Approval[]> {
  return (await visibleApprovals(handle, handle.prompts.all(), filter)).map(mapApproval);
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
  answeredBy?: string | null,
  openIn?: 'host' | 'box',
): Promise<ActionResult> {
  const entry = handle.prompts.all().find((p) => p.id === id);
  if (!entry || (await visibleApprovals(handle, [entry], filter)).length === 0) {
    return { ok: false, error: 'no pending approval' };
  }
  const boxId = entry.boxId;
  // The bool is the claim: several surfaces may race to open the same
  // `open-link`, and only the first one through here gets `ok: true`.
  if (!handle.prompts.resolve(id, answer, cancelled, openedByClient, openIn)) {
    return { ok: false, error: 'no pending approval' };
  }
  handle.subscribers.broadcast(boxId, 'prompt-resolved', {
    id,
    ...(answeredBy ? { answeredBy } : {}),
  });
  // Any member may answer any approval: the ledger says who did.
  void recordActivity({
    type: 'approval.answered',
    id: `approval:${id}`,
    actor: 'human',
    boxId,
    ...(answeredBy ? { actorUserId: answeredBy } : {}),
  });
  return { ok: true };
}
