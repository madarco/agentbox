'use client';

// Who a box belongs to, on the web: the Mine/Team scope of the box lists, the
// owner's chip, and the viewer's id. A hub without users (or an older one)
// names no owners, and none of this renders.

import { useEffect, useState } from 'react';
import { useIdentity } from '@/app/(iam)/components/identity';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Tabs } from '@/components/ui/tabs';
import type { UserRef } from '@/lib/boxes/types';
import { cn } from '@/lib/utils';
import { BOX_SCOPE_KEY, personLabel, type BoxScope } from '../lib/owner-view';

/** The signed-in viewer's user id; undefined on a hub without users. */
export function useMeId(): string | undefined {
  return useIdentity()?.user.id;
}

/** The box lists' scope, remembered per viewer in this browser. Team until read. */
export function useBoxScope(): [BoxScope, (s: BoxScope) => void] {
  const meId = useMeId();
  // Per person: two people signing in on one browser keep their own choice.
  const key = `${BOX_SCOPE_KEY}:${meId ?? ''}`;
  const [scope, setScope] = useState<BoxScope>('team');
  useEffect(() => {
    try {
      setScope(localStorage.getItem(key) === 'mine' ? 'mine' : 'team');
    } catch {
      // storage blocked: Team for this page view
    }
  }, [key]);
  const pick = (s: BoxScope) => {
    setScope(s);
    try {
      localStorage.setItem(key, s);
    } catch {
      // storage blocked: the choice holds for this page view
    }
  };
  return [scope, pick];
}

export function ScopeToggle({
  value,
  onChange,
  className,
}: {
  value: BoxScope;
  onChange: (s: BoxScope) => void;
  className?: string;
}) {
  return (
    <Tabs<BoxScope>
      value={value}
      onChange={onChange}
      className={cn('h-8', className)}
      label="Whose boxes"
      items={[
        { id: 'mine', label: 'Mine', icon: Icons.box },
        { id: 'team', label: 'Team', icon: Icons.users },
      ]}
    />
  );
}

/** A person as a row names them: their avatar and first name ("you" for the viewer). */
export function OwnerChip({
  user,
  meId,
  size = 18,
  full,
  suffix,
  className,
}: {
  user: UserRef;
  meId: string | undefined;
  size?: number;
  /** The whole name instead of the first one. */
  full?: boolean;
  /** Text right after the name ("'s box"). */
  suffix?: string;
  className?: string;
}) {
  const label =
    (full ? `${user.name}${user.id === meId ? ' (you)' : ''}` : personLabel(user, meId)) +
    (suffix ?? '');
  return (
    <span
      className={cn('inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap', className)}
      title={user.name}
    >
      <PixelAvatar login={user.name} name={user.name} size={size} className="flex-none" />
      <span className="truncate">{label}</span>
    </span>
  );
}

/** One line saying why a section's controls are off, when the box (not the role) says so. */
export function ReasonNote({ reason, className }: { reason: string; className?: string }) {
  return (
    <div className={cn('flex items-center gap-1.5 text-[12.5px] text-muted-foreground', className)}>
      <Icons.lock className="size-3.5 flex-none" />
      <span>{reason}</span>
    </div>
  );
}
