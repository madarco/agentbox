'use client';

// Removing a member: the dialog first lists what the removal will do (every
// step and what it touches), then runs it and follows the job: what could not
// be reached and is retried, the boxes left unassigned, and the key rotation
// it ends waiting for.

import { useCallback, useEffect, useState } from 'react';
import type { Removal, RemovalStep } from '@agentbox/hub-api';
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
import { hubRpc } from '@/lib/orpc-client';
import { cn } from '@/lib/utils';
import { ErrorLine, errorMessage } from './ui';

const STATUS_LINE: Record<Removal['status'], string> = {
  preview: 'Nothing has run yet.',
  running: 'Running…',
  retry: 'Something could not be reached. The hub retries it every 10 minutes.',
  'awaiting-rotation': 'Done, except the key rotation.',
  done: 'Done.',
};

export function RemovalDialog({
  memberId,
  name,
  email,
  started,
  onClose,
  onChanged,
}: {
  memberId: string;
  name: string;
  email: string;
  /** Open on a removal that already started (the members page's "Removing" list). */
  started?: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [wake, setWake] = useState(false);

  const load = useCallback(async () => {
    try {
      setRemoval((await hubRpc.iam.memberRemoval({ id: memberId })).removal);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [memberId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Follow a running job.
  const running = removal?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [running, load]);

  const act = async (fn: () => Promise<Removal | undefined>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (next) setRemoval(next);
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const preview = removal?.status === 'preview';
  return (
    <Dialog onClose={busy ? () => {} : onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.trash />
        </DialogIcon>
        <div className="min-w-0 pr-6">
          <DialogTitle>
            {preview || (!removal && !started) ? `Remove ${name}?` : `Removing ${name}`}
          </DialogTitle>
          <DialogDescription>{email}</DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
        {!removal && !error ? (
          <div className="text-[13px] text-muted-foreground">Listing what the removal does…</div>
        ) : null}
        {removal ? (
          <>
            <div className="text-[13px] text-muted-foreground">
              {preview
                ? 'Their account is deactivated, never deleted: history, activity and commits keep their name. Nothing is destroyed.'
                : STATUS_LINE[removal.status]}
            </div>
            {removal.steps.map((s) => (
              <StepRows key={s.name} step={s} preview={preview} />
            ))}
            {removal.notes.length > 0 ? (
              <ul className="list-disc pl-5 text-[12px] text-muted-foreground">
                {removal.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            ) : null}
            {removal.status === 'awaiting-rotation' && removal.rotateCommand ? (
              <div className="flex flex-col gap-1.5 text-[12.5px]">
                <div>
                  Rotate the shared hub keys on the PC that deployed this hub, then confirm:
                </div>
                <code className="rounded bg-muted px-2 py-1 font-mono text-xs">
                  {removal.rotateCommand}
                </code>
              </div>
            ) : null}
            {removal.status === 'retry' ? (
              <label className="flex items-center gap-2 text-[12.5px]">
                <input type="checkbox" checked={wake} onChange={(e) => setWake(e.target.checked)} />
                Start stopped cloud boxes to delete the login on their disk now
              </label>
            ) : null}
          </>
        ) : null}
        <ErrorLine>{error}</ErrorLine>
      </DialogBody>
      <DialogFooter>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
          {preview ? 'Cancel' : 'Close'}
        </Button>
        {preview ? (
          <Button
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() =>
              void act(async () => (await hubRpc.iam.removeMember({ id: memberId })).removal)
            }
          >
            {busy ? 'Removing…' : 'Remove member'}
          </Button>
        ) : null}
        {removal?.status === 'retry' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void act(
                async () =>
                  (
                    await hubRpc.iam.retryMemberRemoval({
                      id: memberId,
                      ...(wake ? { wake: true } : {}),
                    })
                  ).removal,
              )
            }
          >
            Retry now
          </Button>
        ) : null}
        {removal?.status === 'awaiting-rotation' ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void act(
                async () =>
                  (await hubRpc.iam.confirmMemberRemovalRotation({ id: memberId })).removal,
              )
            }
          >
            The keys are rotated
          </Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  );
}

const ITEM_TONE: Record<string, string> = {
  done: 'text-muted-foreground',
  pending: '',
  retry: 'text-[var(--amber-ink)]',
  skipped: 'text-muted-foreground italic',
};

function StepRows({ step, preview }: { step: RemovalStep; preview: boolean }) {
  if (step.items.length === 0 && !step.note) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="text-[12px] font-medium uppercase tracking-wide text-muted-foreground">
        {step.title}
        {!preview && step.status !== 'notice' ? ` · ${step.status}` : ''}
      </div>
      {step.note ? <div className="text-[12px] text-[var(--amber-ink)]">{step.note}</div> : null}
      <ul className="flex flex-col gap-0.5 text-[12.5px]">
        {step.items.map((i) => (
          <li key={i.id} className={cn(ITEM_TONE[i.status])}>
            {i.label}
            {i.note ? <span className="text-muted-foreground"> — {i.note}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
