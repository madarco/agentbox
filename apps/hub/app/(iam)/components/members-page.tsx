'use client';

// Members of the organization: who is in it, their role, teams and second
// factor. Owners change roles; owners and admins invite and remove. Anyone
// can leave, except the last owner.

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { Member, MemberRoleName, Removal } from '@agentbox/hub-api';
import { Ago } from '@/components/ago';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { signOut } from '@/lib/auth.client';
import { useStore } from '@/lib/boxes/store';
import { hubRpc } from '@/lib/orpc-client';
import { getRoleDescription, getRoleDisplayName, hasPermission } from '@/lib/permissions';
import { EmptyBox } from '@/components/empty-box';
import { SectionLabel } from '@/components/section-label';
import { loginOf, useIdentity } from './identity';
import { InviteDialog } from './invite-dialog';
import { RemovalDialog } from './removal-dialog';
import { errorMessage, FormDialog, RoleBadge, SettingsPage } from './ui';

type Open =
  | { kind: 'invite' }
  | { kind: 'role'; member: Member }
  | { kind: 'remove'; member: { id: string; name: string; email: string }; started?: boolean }
  | { kind: 'leave' }
  | null;

export default function MembersPage() {
  const identity = useIdentity();
  const router = useRouter();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [assignable, setAssignable] = useState<MemberRoleName[]>([]);
  const [removals, setRemovals] = useState<Removal[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const { state } = useStore();
  const boxCount = (userId: string): string => {
    const owned = state.boxes.filter((b) => b.owner?.id === userId && !b.id.startsWith('job:'));
    const running = owned.filter((b) => b.status === 'running').length;
    if (owned.length === 0) return 'no boxes';
    return `${String(owned.length)} ${owned.length === 1 ? 'box' : 'boxes'}, ${String(running)} running`;
  };

  const load = useCallback(async () => {
    try {
      const res = await hubRpc.iam.members();
      setMembers(res.members);
      setAssignable(res.assignableRoles);
      setRemovals(res.removals ?? []);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const canInvite = identity ? hasPermission(identity.role, 'inviteMembers') : false;
  const canEditRoles = identity ? hasPermission(identity.role, 'editMemberRole') : false;

  return (
    <SettingsPage
      title="Members"
      intro="Everyone who can sign in to this hub, and what their role lets them do."
      action={
        canInvite ? (
          <Button size="sm" onClick={() => setOpen({ kind: 'invite' })}>
            <Icons.plus /> Invite member
          </Button>
        ) : null
      }
    >
      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load members.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !members ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <SectionLabel
            right={
              <span className="font-mono text-[11px] tracking-normal text-[var(--faint)]">
                {members.length}
              </span>
            }
          >
            In this organization
          </SectionLabel>
          <Card className="divide-y divide-border/60 overflow-hidden">
            {members.map((m) => (
              <div key={m.id} className="flex items-center gap-3 p-4 px-5 max-sm:flex-wrap">
                <PixelAvatar login={loginOf(m.email)} name={m.name} size={32} />
                <div className="min-w-0 flex-1 max-sm:basis-[calc(100%-44px)]">
                  <div className="flex items-center gap-2">
                    <Link
                      href={`/members/${encodeURIComponent(m.userId)}`}
                      className="truncate text-sm font-medium hover:text-primary"
                      title={`Open ${m.name}'s page`}
                    >
                      {m.name}
                    </Link>
                    {m.isSelf ? (
                      <span className="text-[12px] text-muted-foreground">(you)</span>
                    ) : null}
                  </div>
                  <div className="truncate font-mono text-[11.5px] text-muted-foreground">
                    {m.email}
                    {m.teams.length > 0 ? ` · ${m.teams.map((t) => t.name).join(', ')}` : ''}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-muted-foreground">
                    Joined <Ago ms={Date.parse(m.createdAt)} /> · {boxCount(m.userId)} ·{' '}
                    {m.hasSecondFactor ? (
                      <span>Two-step sign-in on</span>
                    ) : (
                      <span className="text-[var(--amber-ink)]">No two-step sign-in</span>
                    )}
                  </div>
                </div>
                <RoleBadge role={m.role} />
                <div className="flex gap-1.5">
                  {m.canManage && canEditRoles ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => setOpen({ kind: 'role', member: m })}
                    >
                      Change role
                    </Button>
                  ) : null}
                  {m.canManage ? (
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => setOpen({ kind: 'remove', member: m })}
                    >
                      Remove
                    </Button>
                  ) : null}
                  {m.isSelf ? (
                    <Button size="xs" variant="ghost" onClick={() => setOpen({ kind: 'leave' })}>
                      Leave
                    </Button>
                  ) : null}
                </div>
              </div>
            ))}
          </Card>
        </>
      )}

      {removals.length > 0 ? (
        <>
          <SectionLabel className="mt-6">Removing</SectionLabel>
          <Card className="divide-y divide-border/60 overflow-hidden">
            {removals.map((r) => (
              <div key={r.userId} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{r.name}</div>
                  <div className="truncate text-[11.5px] text-muted-foreground">
                    {r.status === 'awaiting-rotation'
                      ? 'Waiting for the hub keys to be rotated'
                      : r.status === 'retry'
                        ? 'Something could not be reached yet; retried every 10 minutes'
                        : 'Running'}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    setOpen({
                      kind: 'remove',
                      member: { id: r.memberId, name: r.name, email: r.email },
                      started: true,
                    })
                  }
                >
                  Open
                </Button>
              </div>
            ))}
          </Card>
        </>
      ) : null}

      {open?.kind === 'invite' ? (
        <InviteDialog
          onClose={() => setOpen(null)}
          onInvited={() => router.push('/settings/invitations')}
        />
      ) : null}
      {open?.kind === 'role' ? (
        <RoleDialog
          member={open.member}
          roles={assignable}
          onClose={() => setOpen(null)}
          onDone={async () => {
            setOpen(null);
            await load();
          }}
        />
      ) : null}
      {open?.kind === 'remove' ? (
        <RemovalDialog
          memberId={open.member.id}
          name={open.member.name}
          email={open.member.email}
          {...(open.started ? { started: true } : {})}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
        />
      ) : null}
      {open?.kind === 'leave' ? (
        <FormDialog
          icon={Icons.logout}
          title="Leave the organization?"
          submitLabel="Leave organization"
          busyLabel="Leaving…"
          destructive
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            await hubRpc.iam.leaveOrganization();
            await signOut();
            window.location.assign('/signin');
          }}
        >
          <div className="text-[13px] text-muted-foreground">
            You are signed out and need a new invitation to come back. Your subscriptions on this
            hub are deleted, and your boxes and managers are stopped and left for someone to take
            (never destroyed). Your history stays.
          </div>
        </FormDialog>
      ) : null}
    </SettingsPage>
  );
}

function RoleDialog({
  member,
  roles,
  onClose,
  onDone,
}: {
  member: Member;
  roles: MemberRoleName[];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [role, setRole] = useState<MemberRoleName>(member.role);
  return (
    <FormDialog
      icon={Icons.shield}
      title={`Change ${member.name}'s role`}
      description={member.email}
      submitLabel="Save role"
      busyLabel="Saving…"
      canSubmit={role !== member.role}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.iam.updateMember({ id: member.id, role });
        await onDone();
      }}
    >
      <div>
        <Label htmlFor="member-role">Role</Label>
        <Select
          id="member-role"
          wrapperClassName="w-full"
          value={role}
          onChange={(e) => setRole(e.target.value as MemberRoleName)}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {getRoleDisplayName(r)}
            </option>
          ))}
        </Select>
        <div className="mt-1 text-[12px] text-muted-foreground">{getRoleDescription(role)}</div>
      </div>
    </FormDialog>
  );
}
