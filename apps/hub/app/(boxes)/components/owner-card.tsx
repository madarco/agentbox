'use client';

// The box page's "Runs as" card: whose box it is, who created it, who attaches,
// and the way to take it. Renders nothing on a hub that names no owners.

import { useState } from 'react';
import { useDenied } from '@/app/(iam)/components/identity';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { Box } from '@/lib/boxes/types';
import { boxControls, firstName } from '../lib/owner-view';
import { AssignModal } from './assign-modal';
import { OwnerChip, useMeId } from './owners';

export function OwnerCard({ box }: { box: Box }) {
  const meId = useMeId();
  const roleDenied = useDenied('manageBoxes');
  const [assigning, setAssigning] = useState(false);
  if (!box.owner && !box.access) return null;
  const controls = boxControls(box, roleDenied, meId);
  const owner = box.owner;
  const mine = owner !== undefined && owner.id === meId;
  const note = !owner
    ? 'Nobody owns this box yet: anyone may attach to it.'
    : mine
      ? 'You attach to it. Everyone in the organization can still start, stop, push and answer its approvals.'
      : `Only ${firstName(owner.name)} attaches to it. Everyone in the organization can still start, stop, push and answer its approvals.`;
  const createdBy = box.createdBy && box.createdBy.id !== owner?.id ? box.createdBy : undefined;
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 p-4 pb-3">
        {owner ? (
          <OwnerChip user={owner} meId={meId} size={34} full className="text-sm font-semibold" />
        ) : (
          <span className="text-sm font-semibold text-muted-foreground">No owner</span>
        )}
        <span className="flex-1" />
        <span className="eyebrow">Runs as</span>
      </div>
      <div className="space-y-2 border-t border-border px-4 py-3 text-[12.5px] text-muted-foreground">
        <p>{note}</p>
        {createdBy ? (
          <p className="flex items-center gap-1.5">
            Created by <OwnerChip user={createdBy} meId={meId} size={16} />
          </p>
        ) : null}
        {box.access && !box.access.attach && owner && !mine ? (
          <p className="flex items-center gap-1.5">
            <Icons.lock className="size-3.5 flex-none" />
            To open a terminal on it, assign it to yourself first.
          </p>
        ) : null}
      </div>
      {controls.assign.show ? (
        <div className="border-t border-border px-4 py-3">
          <Button variant="outline" size="sm" onClick={() => setAssigning(true)}>
            <Icons.user />
            Assign&hellip;
          </Button>
        </div>
      ) : null}
      {assigning ? <AssignModal box={box} onClose={() => setAssigning(false)} /> : null}
    </Card>
  );
}
