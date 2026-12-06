'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import type { Approval } from '@/lib/boxes/types';

// Approve / Deny for one pending host-action approval. Answering resolves the
// parked in-box RPC on the relay; the SSE `change` refresh then drops the row.
//
// An `open-link` approval (`url` set) is not a question: the box wants the link
// opened on the human's machine, and the relay can't do that when it lives on a
// control box. So the primary button is a real anchor — a fetch-then-
// `window.open` would lose the user-activation token across the await and be
// popup-blocked (same reason `boxes/components/access.tsx` uses one) — and the
// click also claims the approval with `openedByClient`, telling the relay this
// surface opened it so it must not open a second copy host-side.
//
// A box with a desktop adds "Open in box" (`targets`), which asks the hub to
// open the link in the box's own browser; `preferredTarget` (`box.openLinksIn`)
// picks the primary button. A login whose callback is the box's loopback says
// whether "open here" can complete it (`callback.forwarded`).
type LinkFacts = Pick<Approval, 'targets' | 'preferredTarget' | 'callback'>;

export function ApprovalActions({
  id,
  url,
  link,
}: {
  id: string;
  url?: string;
  link?: LinkFacts;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const denied = useDenied('answerApprovals');
  // After mount, so the server render and the first client render agree.
  const [remoteBrowser, setRemoteBrowser] = useState(false);
  useEffect(() => setRemoteBrowser(!isLoopbackHost(window.location.hostname)), []);

  const answer = (a: 'y' | 'n', openIn?: 'box') => {
    startTransition(async () => {
      try {
        await hubRpc.approvals.answer({ id, answer: a, ...(openIn ? { openIn } : {}) });
      } catch (e) {
        window.alert(`Failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      router.refresh();
    });
  };

  // Fire-and-forget beside the anchor's own navigation. A 404 here means
  // another surface claimed the link first — harmless, the tab is already
  // opening and this row is about to disappear.
  const claim = () => {
    void hubRpc.approvals
      .answer({ id, answer: 'y', openedByClient: true })
      .catch(() => undefined)
      .finally(() => {
        router.refresh();
      });
  };

  if (denied) {
    return <span className="text-[12px] text-muted-foreground">{denied} to answer</span>;
  }

  if (url) {
    const inBox = link?.targets?.includes('box') === true;
    const boxFirst = inBox && link?.preferredTarget === 'box';
    const hint = callbackHint(link?.callback, inBox, remoteBrowser);
    const boxButton = inBox ? (
      <Button
        size="sm"
        variant={boxFirst ? 'default' : 'outline'}
        disabled={pending}
        onClick={() => answer('y', 'box')}
      >
        <Icons.ext />
        Open in box
      </Button>
    ) : null;
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="flex justify-end gap-1.5">
          <Button
            variant="outline"
            size="sm"
            disabled={pending}
            className="hover:border-[var(--red-line)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]"
            onClick={() => answer('n')}
          >
            <Icons.x />
            Dismiss
          </Button>
          {boxFirst ? null : boxButton}
          <Button
            size="sm"
            variant={boxFirst ? 'outline' : 'default'}
            href={url}
            target="_blank"
            rel="noreferrer"
            onClick={claim}
          >
            <Icons.ext />
            {inBox ? 'Open here' : 'Open link'}
          </Button>
          {boxFirst ? boxButton : null}
        </div>
        {hint ? <span className="text-[11.5px] text-muted-foreground">{hint}</span> : null}
      </div>
    );
  }

  return (
    <div className="flex justify-end gap-1.5">
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        className="hover:border-[var(--red-line)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]"
        onClick={() => answer('n')}
      >
        <Icons.x />
        Deny
      </Button>
      <Button size="sm" disabled={pending} onClick={() => answer('y')}>
        <Icons.check />
        Approve
      </Button>
    </div>
  );
}

/**
 * One line on whether "open here" completes a login. The forward listens on
 * the hub's own machine, so it only helps a browser on that machine.
 */
function callbackHint(
  cb: LinkFacts['callback'],
  inBox: boolean,
  remoteBrowser: boolean,
): string | null {
  if (!cb) return null;
  const port = `localhost:${String(cb.port)}`;
  if (cb.forwarded) {
    return remoteBrowser ? `Login callback (${port}) is forwarded on the hub's machine only.` : null;
  }
  const why =
    cb.reason === 'port-in-use'
      ? `${port} is in use on the hub's machine`
      : cb.reason === 'remote-hub'
        ? 'the hub is not on your machine'
        : "this box's provider cannot forward it yet";
  return inBox
    ? `Login callback goes to the box's ${port} (${why}): open it in the box.`
    : `Login callback goes to the box's ${port} (${why}): it will not complete here.`;
}

function isLoopbackHost(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost');
}
