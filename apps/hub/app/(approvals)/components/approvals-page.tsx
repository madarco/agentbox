'use client';

import Link from 'next/link';
import { Ago } from '@/components/ago';
import { Icons } from '@/components/icons';
import { Px } from '@/components/pixel';
import { Card } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useStore } from '@/lib/boxes/store';
import { EmptyBox } from '@/components/empty-box';
import { SectionLabel } from '@/components/section-label';
import type { Approval, Box } from '@/lib/boxes/types';
import { OwnerChip, useMeId } from '@/app/(boxes)/components/owners';
import { approvalGroups, firstName } from '@/app/(boxes)/lib/owner-view';
import { ApprovalActions } from './approval-actions';

export default function ApprovalsPage() {
  const { state, box: getBox } = useStore();
  const approvals = [...state.approvals].sort((a, b) => a.createdAt - b.createdAt);
  const meId = useMeId();
  // Yours first, then the boxes of the rest of the organization. Anyone may
  // answer either: only the order and the labels say whose box it is.
  const groups = approvalGroups(approvals);

  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pb-16 pt-8 max-sm:px-4">
      <div className="flex items-end gap-4">
        <Px name="shield" u={4} className="self-center max-sm:hidden" />
        <div className="min-w-0">
          <h1 className="text-[25px] font-semibold leading-tight tracking-[-0.025em]">Approvals</h1>
          <div className="mt-1.5 text-sm text-muted-foreground">
            Host actions a box is waiting on —{' '}
            <span className="font-mono text-secondary-foreground">{approvals.length}</span> pending.
            Approving unblocks the box; denying returns an error to it.
          </div>
        </div>
      </div>

      <SectionLabel>{groups.split ? 'Your boxes' : 'Pending'}</SectionLabel>
      {approvals.length === 0 ? (
        <EmptyBox px="bot">
          <div className="font-medium text-foreground">You&apos;re all caught up</div>
          <div className="mt-1.5 font-mono text-xs text-muted-foreground">
            Host actions (git push, file copy, downloads) appear here when a box requests one.
          </div>
        </EmptyBox>
      ) : (
        <>
          {groups.mine.length ? (
            <ApprovalTable approvals={groups.mine} getBox={getBox} meId={meId} />
          ) : (
            <div className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">
              Nothing is waiting on your boxes.
            </div>
          )}
          {groups.teammates.length ? (
            <>
              <SectionLabel>Waiting on teammates</SectionLabel>
              <ApprovalTable approvals={groups.teammates} getBox={getBox} meId={meId} />
            </>
          ) : null}
          {groups.unowned.length ? (
            <>
              <SectionLabel>Boxes with no owner</SectionLabel>
              <ApprovalTable approvals={groups.unowned} getBox={getBox} meId={meId} />
            </>
          ) : null}
        </>
      )}
    </div>
  );
}

/** One table of pending approvals; `getBox` names the box each one is for. */
export function ApprovalTable({
  approvals,
  getBox,
  meId,
}: {
  approvals: readonly Approval[];
  getBox: (id: string) => Box | undefined;
  meId: string | undefined;
}) {
  return (
    <Card className="overflow-hidden">
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-[24%]">Box</TableHead>
            <TableHead className="w-[40%]">Action</TableHead>
            <TableHead className="max-md:hidden">Requested</TableHead>
            <TableHead className="text-right">Answer</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {approvals.map((a) => {
            const box = getBox(a.boxId);
            return (
              <TableRow key={a.id} className="hover:bg-transparent">
                <TableCell>
                  {box ? (
                    <Link
                      className="text-[13.5px] font-medium hover:text-[var(--green-ink)]"
                      href={'/boxes/' + box.id}
                    >
                      {box.task}
                    </Link>
                  ) : (
                    <div className="text-[13.5px] font-medium">{a.boxId}</div>
                  )}
                  <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-[var(--faint)]">
                    {a.owner && !a.mine ? (
                      <>
                        <OwnerChip user={a.owner} meId={meId} size={14} suffix="’s box" />
                        <span>·</span>
                      </>
                    ) : null}
                    <span className="truncate">
                      {box ? (box.projectName ?? box.repo) : a.boxId}
                    </span>
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex items-start gap-1.5 text-[13px]">
                    <Icons.shield className="mt-0.5 size-3.5 flex-none text-muted-foreground" />
                    <div className="min-w-0">
                      <div className="truncate font-mono text-secondary-foreground">
                        {a.command ?? a.message}
                      </div>
                      {a.detail ? (
                        <div className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
                          {a.detail}
                        </div>
                      ) : null}
                      {a.cwd ? (
                        <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--faint)]">
                          {a.cwd}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="max-md:hidden">
                  <span className="font-mono text-xs text-muted-foreground">
                    <Ago ms={a.createdAt} />
                  </span>
                </TableCell>
                <TableCell className="text-right">
                  <ApprovalActions id={a.id} url={a.url} link={a} />
                  {a.owner && a.mine === false ? (
                    <div className="mt-1 text-[11px] text-muted-foreground">
                      Answering for {firstName(a.owner.name)}&rsquo;s box
                    </div>
                  ) : null}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Card>
  );
}
