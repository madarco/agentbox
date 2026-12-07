'use client';

// "Send to <machine>": pick the agent configs on that machine the servers are
// written into. The machine's own confirm (mirrored to Approvals) then lists
// exactly these files; on the hub's own machine the click here is the yes.

import { useState } from 'react';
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
import { ALL_TARGETS, TARGET_LABEL, type McpInstallTargetView } from './api';

export function SendDialog({
  names,
  machine,
  self,
  initial,
  replace,
  onClose,
  onSend,
}: {
  names: string[];
  machine: string;
  self: boolean;
  initial: McpInstallTargetView[];
  /** The machine has a different entry of that name: the send replaces it. */
  replace: boolean;
  onClose: () => void;
  onSend: (targets: McpInstallTargetView[]) => void;
}) {
  const [picked, setPicked] = useState<Set<McpInstallTargetView>>(new Set(initial));
  const toggle = (t: McpInstallTargetView) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  return (
    <Dialog onClose={onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.share />
        </DialogIcon>
        <div className="min-w-0">
          <DialogTitle>
            Send {names.length === 1 ? names[0] : `${String(names.length)} servers`} to {machine}
          </DialogTitle>
          <DialogDescription>
            {replace ? 'replaces the entry of that name' : 'adds an entry'} in each config you tick
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="grid gap-2">
        {ALL_TARGETS.map((t) => (
          <label key={t} className="flex cursor-pointer items-center gap-2.5 text-[13px]">
            <input
              type="checkbox"
              checked={picked.has(t)}
              onChange={() => toggle(t)}
              className="size-4 accent-[var(--primary)]"
            />
            {TARGET_LABEL[t]}
          </label>
        ))}
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
          The server&apos;s keys are written into these files in plain text, as the agents read
          them. A file that does not parse, has comments, or would not survive a rewrite unchanged
          is left alone and named; one whose layout is rewritten (whitespace only) says so. A server
          that is off on the Hub is written switched off where the agent has a switch (codex,
          OpenCode) and not at all elsewhere.
          {self
            ? ''
            : ` ${machine} asks before writing (also in Approvals); an unanswered confirm counts as a no after two minutes.`}
        </p>
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button disabled={picked.size === 0} onClick={() => onSend([...picked])}>
          Send
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
