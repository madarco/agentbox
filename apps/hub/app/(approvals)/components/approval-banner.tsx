'use client';

import Link from 'next/link';
import { Icons } from '@/components/icons';
import { useStore } from '@/lib/boxes/store';
import { OwnerChip, useMeId } from '@/app/(boxes)/components/owners';
import { approvalGroups } from '@/app/(boxes)/lib/owner-view';
import { ApprovalActions } from './approval-actions';

// Top-of-dashboard banner surfacing the oldest pending host-action approval with
// its Deny/Approve buttons. Answering resolves the box's parked RPC; the SSE
// `change` refresh then re-reads state.approvals so the banner advances to the
// next-oldest (or self-hides when none remain) — no local queue needed.
export function ApprovalBanner() {
  const { state, box: getBox } = useStore();
  const meId = useMeId();
  if (state.approvals.length === 0) return null;

  const approvals = [...state.approvals].sort((a, b) => a.createdAt - b.createdAt);
  // The viewer's own boxes first; a teammate's when nothing of theirs waits.
  const groups = approvalGroups(approvals);
  const a = groups.mine[0] ?? groups.teammates[0] ?? groups.unowned[0]!;
  const box = getBox(a.boxId);

  return (
    <div className="mb-6 flex items-start gap-3 rounded-xl border border-[var(--amber-line)] bg-[var(--amber-soft)] p-4">
      <Icons.shield className="mt-0.5 size-4 flex-none text-[var(--amber)]" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {a.owner && a.mine === false ? (
            <span className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground">
              <OwnerChip user={a.owner} meId={meId} size={16} />
              &rsquo;s box ·
            </span>
          ) : null}
          {box ? (
            <Link
              className="text-[13.5px] font-semibold hover:text-[var(--green-ink)]"
              href={'/boxes/' + box.id}
            >
              {box.task}
            </Link>
          ) : (
            <span className="text-[13.5px] font-semibold">{a.boxId}</span>
          )}
          <span className="truncate font-mono text-[12.5px] text-secondary-foreground">
            {a.command ?? a.message}
          </span>
        </div>
        {a.detail ? (
          <div className="mt-0.5 truncate text-[11.5px] text-muted-foreground">{a.detail}</div>
        ) : null}
        {a.cwd ? (
          <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--faint)]">{a.cwd}</div>
        ) : null}
      </div>
      <div className="flex flex-none items-center gap-3">
        {approvals.length > 1 ? (
          <div className="hidden items-center gap-2 sm:flex">
            <span className="font-mono text-[11.5px] text-[var(--amber)]">
              {approvals.length} pending
            </span>
            <Link
              className="font-mono text-[11.5px] text-muted-foreground hover:text-[var(--green-ink)]"
              href="/approvals"
            >
              View all
            </Link>
          </div>
        ) : null}
        <ApprovalActions id={a.id} url={a.url} />
      </div>
    </div>
  );
}
