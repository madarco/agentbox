'use client';

// Organization settings: its name, and whether everyone must sign in with a
// second step. Owners and admins rename; only an owner changes the requirement.

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { Member, Organization } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { nameInput, parseForm } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { EmptyBox } from '@/app/(dashboard)/boxes/components/empty-box';
import { SectionLabel } from '@/app/(dashboard)/boxes/components/section-label';
import { loginOf, useCan } from './identity';
import { errorMessage, FormDialog, RoleBadge, SettingsPage } from './ui';

export default function OrganizationPage() {
  const router = useRouter();
  const canRequire = useCan('manageOrganization');
  const [org, setOrg] = useState<Organization | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<'rename' | 'require' | null>(null);

  const load = useCallback(async () => {
    try {
      const [o, m] = await Promise.all([hubRpc.iam.organization(), hubRpc.iam.members()]);
      setOrg(o.organization);
      setMembers(m.members);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const without = members.filter((m) => !m.hasSecondFactor);

  return (
    <SettingsPage title="Organization" intro="Settings that apply to everyone on this hub.">
      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load the organization.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !org ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <SectionLabel>General</SectionLabel>
          <Card className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
            <div className="min-w-0 flex-1 max-sm:basis-full">
              <div className="text-[13px] text-muted-foreground">Name</div>
              <div className="truncate text-sm font-medium">{org.name}</div>
            </div>
            <Button size="sm" variant="outline" onClick={() => setOpen('rename')}>
              <Icons.pencil /> Rename organization
            </Button>
          </Card>

          <SectionLabel>Two-step sign-in</SectionLabel>
          <Card className="p-4 px-5">
            <div className="flex items-start gap-4 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 max-sm:basis-full">
                <div className="text-sm font-medium">
                  {org.requireTwoFactor ? 'Required for everyone' : 'Not required'}
                </div>
                <div className="mt-1 text-[13px] text-muted-foreground">
                  {org.requireTwoFactor
                    ? 'Members without an authenticator app or a passkey can read but not change anything until they set one up.'
                    : 'When required, members without an authenticator app or a passkey can read but not change anything until they set one up.'}
                </div>
              </div>
              {canRequire ? (
                <Button
                  size="sm"
                  variant={org.requireTwoFactor ? 'outline' : 'default'}
                  onClick={() => setOpen('require')}
                >
                  <Icons.lock />
                  {org.requireTwoFactor ? 'Stop requiring' : 'Require two-step sign-in'}
                </Button>
              ) : null}
            </div>
            {without.length > 0 ? (
              <div className="mt-4 border-t border-border/60 pt-3">
                <div className="mb-2 text-[12px] text-muted-foreground">
                  {without.length} {without.length === 1 ? 'member has' : 'members have'} no second
                  step yet
                </div>
                <div className="flex flex-col gap-2">
                  {without.map((m) => (
                    <div key={m.id} className="flex items-center gap-2.5">
                      <PixelAvatar login={loginOf(m.email)} name={m.name} size={24} />
                      <span className="min-w-0 flex-1 truncate text-[13px]">
                        {m.name}{' '}
                        <span className="font-mono text-[11.5px] text-muted-foreground">
                          {m.email}
                        </span>
                      </span>
                      <RoleBadge role={m.role} />
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="mt-3 text-[12px] text-muted-foreground">
                Everyone has a second step set up.
              </div>
            )}
          </Card>
        </>
      )}

      {open === 'rename' && org ? (
        <RenameDialog
          org={org}
          onClose={() => setOpen(null)}
          onDone={async () => {
            setOpen(null);
            await load();
            router.refresh();
          }}
        />
      ) : null}
      {open === 'require' && org ? (
        <FormDialog
          icon={Icons.lock}
          title={
            org.requireTwoFactor ? 'Stop requiring two-step sign-in?' : 'Require two-step sign-in?'
          }
          submitLabel={org.requireTwoFactor ? 'Stop requiring' : 'Require it'}
          busyLabel="Saving…"
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            await hubRpc.iam.updateOrganization({ requireTwoFactor: !org.requireTwoFactor });
            setOpen(null);
            await load();
            router.refresh();
          }}
        >
          <div className="text-[13px] text-muted-foreground">
            {org.requireTwoFactor
              ? 'Members can turn their second step off again.'
              : without.length > 0
                ? `${String(without.length)} ${without.length === 1 ? 'member' : 'members'} will be sent to set it up and can't change anything until they do. Nobody is signed out.`
                : 'Everyone already has it. New members will have to set it up before they can change anything.'}
          </div>
        </FormDialog>
      ) : null}
    </SettingsPage>
  );
}

function RenameDialog({
  org,
  onClose,
  onDone,
}: {
  org: Organization;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [name, setName] = useState(org.name);
  const next = name.trim();
  return (
    <FormDialog
      icon={Icons.pencil}
      title="Rename organization"
      submitLabel="Save name"
      busyLabel="Saving…"
      canSubmit={next.length > 0 && next !== org.name}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.iam.updateOrganization({ name: parseForm(nameInput, next) });
        await onDone();
      }}
    >
      <div>
        <Label htmlFor="org-name">Name</Label>
        <Input
          id="org-name"
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
          autoFocus
        />
      </div>
    </FormDialog>
  );
}
