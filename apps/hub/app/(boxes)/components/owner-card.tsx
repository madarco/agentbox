'use client';

// The box page's "Running as" card: whose context the box runs in (its owner,
// the subscription each agent runs on, the identity its commits and PRs carry),
// who created it, who attaches, and the way to take it. Renders nothing on a hub
// that names no owners.

import Link from 'next/link';
import { useState } from 'react';
import type { MemberProfile } from '@agentbox/hub-api';
import { loginOf, useDenied } from '@/app/(iam)/components/identity';
import { memberHref, useMemberProfile } from '@/app/(user)/components/use-profile';
import { CommitsAs, GitHubAs } from '@/app/(user)/components/profile-facts';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { Box } from '@/lib/boxes/types';
import { subscriptionText } from '@/lib/subscriptions';
import { boxControls, firstName } from '../lib/owner-view';
import { AssignModal } from './assign-modal';
import { OwnerChip, useMeId } from './owners';

export function OwnerCard({ box }: { box: Box }) {
  const meId = useMeId();
  const roleDenied = useDenied('manageBoxes');
  const [assigning, setAssigning] = useState(false);
  const named = Boolean(box.owner || box.access);
  const { profile, error } = useMemberProfile(named ? box.owner?.id : undefined);
  if (!named) return null;
  const controls = boxControls(box, roleDenied, meId);
  return (
    <>
      <RunningAsView
        box={box}
        meId={meId}
        profile={profile}
        profileError={error}
        onAssign={controls.assign.show ? () => setAssigning(true) : undefined}
      />
      {assigning ? <AssignModal box={box} onClose={() => setAssigning(false)} /> : null}
    </>
  );
}

/** Each agent's subscription key, `<agent>/<account>`, from what the box reports. */
export function boxSubscriptions(
  box: Pick<Box, 'subscriptions' | 'accounts'>,
): Array<[string, string]> {
  const subs = box.subscriptions
    ? Object.entries(box.subscriptions)
    : Object.entries(box.accounts ?? {}).map(([agent, id]): [string, string] => [
        agent,
        `${agent}/${id}`,
      ]);
  return subs.sort(([a], [b]) => a.localeCompare(b));
}

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[92px_minmax(0,1fr)] items-baseline gap-2 px-4 py-2">
      <span className="text-[12px] text-muted-foreground">{k}</span>
      <span className="min-w-0 text-[12.5px]">{children}</span>
    </div>
  );
}

/** The card itself, from data: the page and its tests share it. */
export function RunningAsView({
  box,
  meId,
  profile,
  profileError,
  onAssign,
}: {
  box: Box;
  meId: string | undefined;
  profile: MemberProfile | null;
  profileError?: string | null;
  onAssign?: () => void;
}) {
  const owner = box.owner;
  const mine = owner !== undefined && owner.id === meId;
  const note = !owner
    ? 'Nobody owns this box yet: anyone may attach to it.'
    : mine
      ? 'You attach to it. Everyone in the organization can still start, stop, push and answer its approvals.'
      : `Only ${firstName(owner.name)} attaches to it. Everyone in the organization can still start, stop, push and answer its approvals.`;
  const createdBy = box.createdBy && box.createdBy.id !== owner?.id ? box.createdBy : undefined;
  const triggeredBy =
    box.triggeredBy && box.triggeredBy.id !== box.createdBy?.id ? box.triggeredBy : undefined;
  const subs = boxSubscriptions(box);
  const who = owner ? (mine ? 'you' : firstName(owner.name)) : '';
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-3 p-4 pb-3">
        {owner ? (
          <>
            <PixelAvatar
              // The member pages seed it from the email: the same person, the same sprite.
              login={profile ? loginOf(profile.user.email) : owner.name}
              name={owner.name}
              size={34}
              className="flex-none"
            />
            <div className="min-w-0 flex-1">
              <div className="eyebrow">Running as</div>
              <Link
                href={memberHref(owner.id)}
                className="block truncate text-sm font-semibold hover:text-primary"
                title={`Open ${owner.name}'s page`}
              >
                {owner.name}
                {mine ? ' (you)' : ''}
              </Link>
            </div>
            {profile?.deactivatedAt ? (
              <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                removed
              </span>
            ) : null}
          </>
        ) : (
          <div className="min-w-0 flex-1">
            <div className="eyebrow">Running as</div>
            <span className="text-sm font-semibold text-muted-foreground">No owner</span>
          </div>
        )}
      </div>
      {owner ? (
        <div className="divide-y divide-border/60 border-t border-border">
          {subs.length > 0 ? (
            <Fact k="Subscription">
              <span className="flex flex-col gap-0.5">
                {subs.map(([agent, sub]) => (
                  <span
                    key={agent}
                    className="truncate font-mono"
                    title={`${agent} runs on ${subscriptionText(sub)}`}
                  >
                    {subscriptionText(sub)}
                  </span>
                ))}
              </span>
            </Fact>
          ) : null}
          <Fact k="Git identity">
            <CommitsAs profile={profile} error={profileError} who={who} />
          </Fact>
          <Fact k="GitHub">
            <GitHubAs profile={profile} error={profileError} who={who} />
          </Fact>
        </div>
      ) : null}
      <div className="space-y-2 border-t border-border px-4 py-3 text-[12.5px] text-muted-foreground">
        {box.assignIncomplete ? (
          <p className="flex items-start gap-1.5 text-destructive">
            <Icons.lock className="mt-0.5 size-3.5 flex-none" />
            <span>
              The reassign to {box.assignIncomplete.to.name} did not finish (
              {box.assignIncomplete.step ? `${box.assignIncomplete.step}: ` : ''}
              {box.assignIncomplete.error}), so the box may still run on the previous owner&apos;s
              subscriptions. Nobody attaches until it does: fix the cause and reassign it to{' '}
              {firstName(box.assignIncomplete.to.name)} again.
            </span>
          </p>
        ) : null}
        <p>{note}</p>
        {createdBy ? (
          <p className="flex items-center gap-1.5">
            Created by <OwnerChip user={createdBy} meId={meId} size={16} />
          </p>
        ) : null}
        {triggeredBy ? (
          <p className="flex items-center gap-1.5">
            For a task from <OwnerChip user={triggeredBy} meId={meId} size={16} />
          </p>
        ) : null}
        {box.access && !box.access.attach && owner && !mine ? (
          <p className="flex items-center gap-1.5">
            <Icons.lock className="size-3.5 flex-none" />
            To open a terminal on it, assign it to yourself first.
          </p>
        ) : null}
      </div>
      {onAssign ? (
        <div className="border-t border-border px-4 py-3">
          <Button variant="outline" size="sm" onClick={onAssign}>
            <Icons.user />
            Assign&hellip;
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
