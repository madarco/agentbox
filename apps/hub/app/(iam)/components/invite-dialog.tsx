'use client';

// Invite someone: email, role, team and how long the link works. The hub
// sends no email, so the result is a link to copy and hand over.

import { useEffect, useState } from 'react';
import type { Invitation, Team } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { emailInput, parseForm } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { getAssignableRoles, getRoleDescription, getRoleDisplayName } from '@/lib/permissions';
import { useIdentity } from './identity';
import { CopyButton, FormDialog, InfoDialog } from './ui';

export function invitationUrl(path: string): string {
  return typeof window === 'undefined' ? path : `${window.location.origin}${path}`;
}

export function expiryText(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function InviteDialog({
  onClose,
  onInvited,
}: {
  onClose: () => void;
  onInvited: () => void;
}) {
  const identity = useIdentity();
  const roles = identity ? getAssignableRoles(identity.role) : [];
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'owner' | 'admin' | 'member'>('member');
  const [teamId, setTeamId] = useState('');
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [teams, setTeams] = useState<Team[]>([]);
  const [created, setCreated] = useState<{ invitation: Invitation; path: string } | null>(null);

  useEffect(() => {
    void hubRpc.iam
      .teams()
      .then((r) => setTeams(r.teams))
      .catch(() => setTeams([]));
  }, []);

  if (created) {
    return (
      <LinkDialog
        invitation={created.invitation}
        path={created.path}
        onClose={() => {
          onInvited();
          onClose();
        }}
      />
    );
  }

  return (
    <FormDialog
      icon={Icons.mail}
      title="Invite someone"
      description="they get a link to set a password"
      submitLabel="Create invitation"
      busyLabel="Creating…"
      canSubmit={email.trim().length > 3}
      onClose={onClose}
      onSubmit={async () => {
        const res = await hubRpc.iam.createInvitation({
          email: parseForm(emailInput, email.trim()),
          role,
          ...(teamId ? { teamId } : {}),
          expiresInDays: days,
        });
        setCreated(res);
      }}
    >
      <div>
        <Label htmlFor="invite-email">Email</Label>
        <Input
          id="invite-email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="off"
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="invite-role">Role</Label>
        <Select
          id="invite-role"
          wrapperClassName="w-full"
          value={role}
          onChange={(e) => setRole(e.target.value as typeof role)}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {getRoleDisplayName(r)}
            </option>
          ))}
        </Select>
        <div className="mt-1 text-[12px] text-muted-foreground">{getRoleDescription(role)}</div>
      </div>
      <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
        <div>
          <Label htmlFor="invite-team">Team</Label>
          <Select
            id="invite-team"
            wrapperClassName="w-full"
            value={teamId}
            onChange={(e) => setTeamId(e.target.value)}
          >
            <option value="">Default team</option>
            {teams
              .filter((t) => !t.isDefault)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
          </Select>
        </div>
        <div>
          <Label htmlFor="invite-expiry">Link works for</Label>
          <Select
            id="invite-expiry"
            wrapperClassName="w-full"
            value={String(days)}
            onChange={(e) => setDays(Number(e.target.value) as 1 | 7 | 30)}
          >
            <option value="1">1 day</option>
            <option value="7">7 days</option>
            <option value="30">30 days</option>
          </Select>
        </div>
      </div>
    </FormDialog>
  );
}

/** The invitation link, shown once: the hub keeps only its hash. */
export function LinkDialog({
  invitation,
  path,
  onClose,
}: {
  invitation: Invitation;
  path: string;
  onClose: () => void;
}) {
  const url = invitationUrl(path);
  return (
    <InfoDialog
      icon={Icons.link}
      title="Share the invitation link"
      description={invitation.email}
      onClose={onClose}
    >
      <div className="text-[13px] text-muted-foreground">
        The hub sends no email. Send this link to {invitation.email} yourself. It works once, until{' '}
        {expiryText(invitation.expiresAt)}. Copy it now: it isn’t shown again. You can make a new
        one from Invitations.
      </div>
      <div className="flex items-center gap-2">
        <Input
          readOnly
          value={url}
          className="font-mono text-xs"
          onFocus={(e) => e.target.select()}
        />
        <CopyButton text={url} label="Copy link" />
      </div>
    </InfoDialog>
  );
}
