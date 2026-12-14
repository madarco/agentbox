'use client';

// Reassign a box: make it yours (or another member's). The box then runs in
// that person's context and only they attach; whoever had it is detached.

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { useIdentity } from '@/app/(iam)/components/identity';
import type { Box } from '@/lib/boxes/types';
import { hubRpc } from '@/lib/orpc-client';
import { cn } from '@/lib/utils';

type AssignJob = Awaited<ReturnType<typeof hubRpc.boxes.assign>>;

const POLL_MS = 500;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function AssignModal({ box, onClose }: { box: Box; onClose: () => void }) {
  const router = useRouter();
  const me = useIdentity();
  const [members, setMembers] = useState<{ userId: string; name: string }[] | null>(null);
  // A reassign that did not finish is resumed by sending it to the same person,
  // its owner now: the one choice that is not a no-op then.
  const resume = box.assignIncomplete?.to.id;
  const current = resume ? undefined : box.owner?.id;
  // Me, unless the box is mine already: then whoever comes first once the list loads.
  const [to, setTo] = useState<string>(resume ?? (me && me.user.id !== current ? me.user.id : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<AssignJob | null>(null);

  useEffect(() => {
    let live = true;
    hubRpc.iam
      .members()
      .then((res) => {
        if (!live) return;
        const list = res.members.map((m) => ({ userId: m.userId, name: m.name }));
        setMembers(list);
        setTo((cur) => cur || list.find((m) => m.userId !== current)?.userId || '');
      })
      .catch((e: unknown) => live && setError(errText(e)));
    return () => {
      live = false;
    };
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      let j = await hubRpc.boxes.assign({ params: { id: box.id }, body: { userId: to } });
      setJob(j);
      while (j.status === 'running') {
        await new Promise((r) => setTimeout(r, POLL_MS));
        j = await hubRpc.boxes.assignStatus({ params: { id: box.id } });
        setJob(j);
      }
      router.refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const ownerName = box.owner?.name;
  const label = box.displayName ?? box.name ?? box.id;
  return (
    <Dialog onClose={onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.user className="size-4" />
        </DialogIcon>
        <div>
          <DialogTitle>Assign {label}</DialogTitle>
          <DialogDescription>
            {box.assignIncomplete ? (
              <>
                Its reassign to {box.assignIncomplete.to.name} did not finish; assigning it to them
                again runs the steps that failed.{' '}
              </>
            ) : ownerName ? (
              <>It is {ownerName}&rsquo;s now. </>
            ) : null}
            The box moves to the person you pick: only they attach to it, and anyone attached now is
            detached. Everyone in the organization can still see and use it.
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody>
        {job ? (
          <ul className="space-y-1 text-[12.5px]">
            {job.steps.map((s) => (
              <li key={s.name} className="flex items-center gap-2">
                {s.ok ? (
                  <Icons.check className="size-3.5 text-[var(--green)]" />
                ) : (
                  <Icons.x className="size-3.5 text-[var(--red)]" />
                )}
                <span className="font-medium">{s.name}</span>
                {s.note ? <span className="text-muted-foreground">{s.note}</span> : null}
              </li>
            ))}
            {job.status === 'running' ? (
              <li className="text-muted-foreground">Working&hellip;</li>
            ) : job.status === 'done' ? (
              <li className="pt-1">Assigned to {job.to.name}.</li>
            ) : null}
          </ul>
        ) : (
          <>
            <Label htmlFor="assign-to">Assign to</Label>
            <Select
              id="assign-to"
              value={to}
              disabled={!members}
              wrapperClassName="w-full"
              onChange={(e) => setTo(e.target.value)}
            >
              {(members ?? []).map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.name}
                  {m.userId === me?.user.id ? ' (me)' : ''}
                  {m.userId === box.owner?.id ? ' (owner now)' : ''}
                </option>
              ))}
            </Select>
          </>
        )}
        {error ? (
          <div
            className={cn(
              'mt-3 rounded-lg border border-[var(--red-line)] bg-[var(--red-soft)] p-3',
              'text-[12.5px] leading-relaxed text-[var(--red)]',
            )}
          >
            {error}
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          {job && job.status !== 'running' ? 'Close' : 'Cancel'}
        </Button>
        {job ? null : (
          <Button size="sm" disabled={busy || !to || to === current} onClick={() => void submit()}>
            {busy ? <span className="spin" style={{ width: 12, height: 12 }} /> : <Icons.user />}
            Assign
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  );
}
