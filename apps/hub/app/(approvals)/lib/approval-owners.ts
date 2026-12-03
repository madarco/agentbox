// Approvals as the caller sees them: each names its box's owner, and the
// caller's own come first. Any member answers any of them.
import { readState } from '@/lib/api-state';
import type { Approval } from '@/lib/boxes/types';
import type { HubRpcContext } from '@/lib/orpc';
import { withOwnerViews } from '../../(boxes)/lib/box-owner';
import { readApprovals } from './approvals-source';

export async function approvalsForCaller(context: Pick<HubRpcContext, 'tenant' | 'userId'>) {
  const approvals = await readApprovals(context.tenant);
  if (approvals.length === 0) return approvals;
  // Owners are a hint for ordering: approvals still list when the boxes cannot be read.
  const boxes = await readState({ tenant: context.tenant })
    .then((s) => s.boxes)
    .catch(() => []);
  const owners = new Map(boxes.map((b) => [b.id, b.ownerUserId]));
  const rows: Array<Approval & { ownerUserId?: string }> = approvals.map((a) => {
    const ownerUserId = owners.get(a.boxId);
    return ownerUserId ? { ...a, ownerUserId } : a;
  });
  const views = await withOwnerViews(rows, context);
  const withMine: Array<(typeof views)[number] & { mine?: boolean }> = views.map((a) =>
    a.owner && context.userId ? { ...a, mine: a.owner.id === context.userId } : a,
  );
  // Stable: the caller's own first, each group in the order the hub listed them.
  return [...withMine.filter((a) => a.mine), ...withMine.filter((a) => !a.mine)];
}
