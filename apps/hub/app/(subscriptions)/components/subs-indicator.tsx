'use client';

// The top bar's subscription meter (hub settings 3b; design:
// control-shadcn/views-env.jsx SubsIndicator). The two in-use subscriptions
// closest to a limit, one thin bar per window (at most two), the highest
// percent or "limit" in red, and "+n" for the rest. Hover, focus or click
// opens the card with every in-use subscription's windows. "Quota" when no box
// uses one. A subscription with no limit data shows no bar: never a 0%.

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Icons } from '@/components/icons';
import {
  SubMark,
  SubMeters,
  TierBadge,
  subGlyph,
  subName,
  toneOf,
} from '@/app/(subscriptions)/components/subscription-meters';
import {
  rankInUse,
  topPct,
  useAccounts,
  type Account,
} from '@/app/(subscriptions)/lib/accounts-client';
import { useIdentity } from '@/app/(iam)/components/identity';
import { subscriptionKey } from '@/lib/subscriptions';
import { cn } from '@/lib/utils';

function say(a: Account, meId: string | undefined): string {
  if (!a.limits) return `${subName(a, meId)}: no limit data`;
  return `${subName(a, meId)}: ${a.limits.atLimit ? 'at limit' : `${String(Math.round(topPct(a)))}% used`}`;
}

export function SubsIndicator() {
  const { accounts } = useAccounts();
  const meId = useIdentity()?.user.id;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const closeT = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const show = (): void => {
    clearTimeout(closeT.current);
    setOpen(true);
  };
  const hide = (): void => {
    clearTimeout(closeT.current);
    closeT.current = setTimeout(() => setOpen(false), 160);
  };
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  useEffect(() => () => clearTimeout(closeT.current), []);

  if (!accounts) return null;
  const ranked = rankInUse(accounts);
  const shown = ranked.slice(0, 2);
  // Subscriptions that could show limits but no box uses (API keys have none).
  const idle = accounts.filter((a) => a.kind !== 'api-key' && a.boxes.length === 0).length;

  return (
    <div className="relative" ref={ref} onMouseEnter={show} onMouseLeave={hide}>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Subscriptions: ${shown.length ? shown.map((a) => say(a, meId)).join('; ') : 'none in use'}`}
        className={cn(
          'inline-flex h-9 cursor-pointer items-center gap-3.5 rounded-lg max-sm:px-1.5 border border-transparent bg-transparent px-2.5 transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
          open && 'bg-secondary',
        )}
        // Opens only: hover has usually opened it already, and a toggle would
        // shut it under the click. Escape, a click outside or leaving closes it.
        onClick={show}
        onFocus={show}
      >
        {/* On a phone: the closest subscription's glyph and percent only. */}
        {shown.map((a, i) => {
          const Icon = subGlyph(a);
          const full = a.limits?.atLimit === true;
          const pct = Math.min(100, topPct(a));
          // The highest windows, so the one the percent is read from is drawn.
          const windows = [...(a.limits?.windows ?? [])].sort((x, y) => y.pct - x.pct).slice(0, 2);
          return (
            <span
              key={subscriptionKey(a)}
              className={cn('flex items-center gap-2', i > 0 && 'max-sm:hidden')}
            >
              <Icon className="size-[13px] flex-none text-secondary-foreground" />
              {windows.length ? (
                <span className="flex w-11 flex-col gap-[3px] max-sm:hidden" aria-hidden="true">
                  {windows.map((w) => (
                    <span
                      key={w.id}
                      className="block h-[3px] overflow-hidden rounded-full bg-border"
                    >
                      <span
                        className={cn('block h-full rounded-full', toneOf(w.pct))}
                        style={{ width: `${String(Math.min(100, Math.max(0, w.pct)))}%` }}
                      />
                    </span>
                  ))}
                </span>
              ) : null}
              <span
                className={cn(
                  'min-w-[30px] font-mono text-[11.5px]',
                  full
                    ? 'font-medium text-[var(--red)]'
                    : pct >= 80
                      ? 'text-[var(--amber-ink)]'
                      : 'text-secondary-foreground',
                )}
              >
                {!a.limits ? '—' : full ? 'limit' : `${String(Math.round(pct))}%`}
              </span>
            </span>
          );
        })}
        {ranked.length > shown.length ? (
          <span className="font-mono text-[11px] text-muted-foreground max-sm:hidden">
            +{ranked.length - shown.length}
          </span>
        ) : null}
        {!shown.length ? (
          <span className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
            <Icons.gauge className="size-[13px]" />
            <span className="max-sm:hidden">Quota</span>
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label="Subscriptions in use"
          className="absolute right-0 top-[calc(100%+6px)] z-40 w-[340px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-card shadow-[0_18px_40px_-18px_rgba(20,24,30,.35)]"
        >
          <div className="flex items-center border-b border-border/60 px-3.5 py-2.5 text-[13px] font-medium">
            Subscriptions in use
            <Link
              href="/settings/subscriptions"
              className="ml-auto font-mono text-[11px] font-normal text-primary hover:underline"
              onClick={() => setOpen(false)}
            >
              Manage
            </Link>
          </div>
          {ranked.map((a) => {
            const n = a.boxes.length;
            const full = a.limits?.atLimit === true;
            return (
              <div
                key={subscriptionKey(a)}
                className={cn(
                  'border-b border-border/60 px-3.5 py-3 last:border-b-0',
                  full && 'bg-[var(--amber-soft)]',
                )}
              >
                <div className="mb-2.5 flex items-center gap-2 text-[13px] font-medium">
                  <SubMark account={a} className="size-6 rounded-md [&_svg]:size-3.5" />
                  <span className="truncate">{subName(a, meId)}</span>
                  <TierBadge account={a} />
                  <span className="ml-auto flex-none font-mono text-[11px] font-normal text-muted-foreground">
                    {n} {n === 1 ? 'box' : 'boxes'}
                  </span>
                </div>
                <SubMeters account={a} compact />
                {full ? (
                  <div className="mt-2.5 flex items-start gap-1.5 text-[11.5px] text-[var(--amber-ink)]">
                    <Icons.warn className="mt-px size-3 flex-none" />
                    <span>At its limit: its boxes wait until a window resets.</span>
                  </div>
                ) : null}
              </div>
            );
          })}
          {!ranked.length ? (
            <div className="px-3.5 py-4 text-[13px] text-muted-foreground">
              No box is using a subscription right now.
            </div>
          ) : null}
          {idle > 0 ? (
            <div className="border-t border-border/60 px-3.5 py-2 font-mono text-[11px] text-muted-foreground">
              {idle} more {idle === 1 ? 'subscription' : 'subscriptions'} with no boxes
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
