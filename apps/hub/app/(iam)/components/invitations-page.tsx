'use client';

// Invitations: the links handed out to join this organization, with their
// expiry. Copy a pending link again, or revoke it so it stops working.

import { useCallback, useEffect, useState } from 'react';
import type { Invitation } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { hubRpc } from '@/lib/orpc-client';
import { EmptyBox } from '@/app/(dashboard)/boxes/components/empty-box';
import { SectionLabel } from '@/app/(dashboard)/boxes/components/section-label';
import { expiryText, InviteDialog, LinkDialog } from './invite-dialog';
import { ErrorLine, errorMessage, FormDialog, RoleBadge, SettingsPage } from './ui';

type Filter = 'pending' | 'accepted' | 'canceled' | 'expired' | 'all';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'pending', label: 'Pending' },
  { id: 'accepted', label: 'Accepted' },
  { id: 'expired', label: 'Expired' },
  { id: 'canceled', label: 'Revoked' },
  { id: 'all', label: 'All' },
];

const STATUS_LABEL: Record<Invitation['status'], string> = {
  pending: 'pending',
  accepted: 'accepted',
  rejected: 'declined',
  canceled: 'revoked',
  expired: 'expired',
};

export default function InvitationsPage() {
  const [filter, setFilter] = useState<Filter>('pending');
  const [items, setItems] = useState<Invitation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [link, setLink] = useState<{ invitation: Invitation; path: string } | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await hubRpc.iam.invitations({ status: filter });
      setItems(res.invitations);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [filter]);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingsPage
      title="Invitations"
      intro="The hub sends no email: each invitation is a link you copy and send. It works once, until it expires."
      action={
        <Button size="sm" onClick={() => setInviting(true)}>
          <Icons.plus /> Invite member
        </Button>
      }
    >
      <SectionLabel
        right={
          <Select
            size="sm"
            aria-label="Show"
            value={filter}
            onChange={(e) => setFilter(e.target.value as Filter)}
          >
            {FILTERS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </Select>
        }
      >
        Invitations
      </SectionLabel>
      {linkError ? (
        <div className="mb-3">
          <ErrorLine>{linkError}</ErrorLine>
        </div>
      ) : null}
      {error ? (
        <EmptyBox>
          <div>Couldn’t load invitations.</div>
          <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
        </EmptyBox>
      ) : !items ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : items.length === 0 ? (
        <EmptyBox>
          <div>{filter === 'pending' ? 'No invitation is waiting.' : 'Nothing to show.'}</div>
        </EmptyBox>
      ) : (
        <Card className="divide-y divide-border/60 overflow-hidden">
          {items.map((inv) => (
            <div key={inv.id} className="flex items-center gap-3 p-4 px-5 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 max-sm:basis-full">
                <div className="truncate text-sm font-medium">{inv.email}</div>
                <div className="mt-0.5 text-[11.5px] text-muted-foreground">
                  {inv.teamName ? `${inv.teamName} · ` : ''}
                  {inv.inviterName ? `invited by ${inv.inviterName} · ` : ''}
                  {inv.status === 'pending'
                    ? `expires ${expiryText(inv.expiresAt)}`
                    : inv.status === 'expired'
                      ? `expired ${expiryText(inv.expiresAt)}`
                      : `sent ${expiryText(inv.createdAt)}`}
                </div>
              </div>
              <RoleBadge role={inv.role} />
              {inv.status !== 'pending' ? <Badge>{STATUS_LABEL[inv.status]}</Badge> : null}
              {inv.status === 'pending' && inv.canManage ? (
                <div className="flex gap-1.5">
                  <Button
                    size="xs"
                    variant="outline"
                    title="The old link stops working"
                    onClick={() => {
                      setLinkError(null);
                      hubRpc.iam
                        .reissueInvitationLink({ id: inv.id })
                        .then((r) => setLink({ invitation: inv, path: r.path }))
                        .catch((e: unknown) => setLinkError(errorMessage(e)));
                    }}
                  >
                    New link
                  </Button>
                  <Button size="xs" variant="destructive" onClick={() => setRevoking(inv)}>
                    Revoke
                  </Button>
                </div>
              ) : null}
            </div>
          ))}
        </Card>
      )}

      {inviting ? (
        <InviteDialog
          onClose={() => setInviting(false)}
          onInvited={() => {
            setFilter('pending');
            void load();
          }}
        />
      ) : null}
      {link ? (
        <LinkDialog invitation={link.invitation} path={link.path} onClose={() => setLink(null)} />
      ) : null}
      {revoking ? (
        <FormDialog
          icon={Icons.x}
          title="Revoke this invitation?"
          description={revoking.email}
          submitLabel="Revoke invitation"
          busyLabel="Revoking…"
          destructive
          onClose={() => setRevoking(null)}
          onSubmit={async () => {
            await hubRpc.iam.revokeInvitation({ id: revoking.id });
            setRevoking(null);
            await load();
          }}
        >
          <div className="text-[13px] text-muted-foreground">
            The link stops working at once. You can invite the same address again.
          </div>
        </FormDialog>
      ) : null}
    </SettingsPage>
  );
}
