'use client';

// My profile: your name, your password, and where you are a member.

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { Me } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { PixelAvatar } from '@/components/pixel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { changePassword, signOut } from '@/lib/auth.client';
import { nameInput, newPasswordInput, parseForm } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { EmptyBox } from '@/components/empty-box';
import { SectionLabel } from '@/components/section-label';
import { loginOf } from '@/app/(iam)/components/identity';
import { errorMessage, FormDialog, RoleBadge, SettingsPage } from '@/app/(iam)/components/ui';
import { GitHubSection, GitIdentitySection } from './github-cards';

export default function ProfilePage() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<'name' | 'password' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMe(await hubRpc.user.me());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <SettingsPage title="My profile" intro="How you appear to the rest of your organization.">
      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load your profile.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !me ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <SectionLabel>Account</SectionLabel>
          <Card className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
            <PixelAvatar login={loginOf(me.user.email)} name={me.user.name} size={48} />
            <div className="min-w-0 flex-1 max-sm:basis-full">
              <div className="truncate text-base font-semibold">{me.user.name}</div>
              <div className="truncate font-mono text-[12px] text-muted-foreground">
                {me.user.email}
              </div>
            </div>
            <Button size="sm" variant="outline" onClick={() => setOpen('name')}>
              <Icons.pencil /> Edit name
            </Button>
          </Card>

          <SectionLabel>Organization</SectionLabel>
          <Card className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
            <div className="min-w-0 flex-1 max-sm:basis-full">
              <div className="truncate text-sm font-medium">{me.organization.name}</div>
              <div className="text-[12px] text-muted-foreground">
                Member since {new Date(me.user.createdAt).toLocaleDateString()}
              </div>
            </div>
            <RoleBadge role={me.role} />
          </Card>

          <GitHubSection />
          <GitIdentitySection />

          <SectionLabel>Sign-in</SectionLabel>
          <Card className="divide-y divide-border/60 overflow-hidden">
            <div className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 max-sm:basis-full">
                <div className="text-sm font-medium">Password</div>
                {notice ? <div className="text-[12px] text-muted-foreground">{notice}</div> : null}
              </div>
              <Button size="sm" variant="outline" onClick={() => setOpen('password')}>
                Change password
              </Button>
            </div>
            <div className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 max-sm:basis-full">
                <div className="text-sm font-medium">Two-step sign-in</div>
                <div className="text-[12px] text-muted-foreground">
                  {me.twoFactorEnabled ? 'Authenticator app on' : 'Authenticator app off'}
                </div>
              </div>
              <Button size="sm" variant="outline" onClick={() => router.push('/settings/security')}>
                Open security
              </Button>
            </div>
            <div className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 text-sm font-medium">This browser</div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  void signOut().then(() => {
                    router.push('/signin');
                    router.refresh();
                  });
                }}
              >
                <Icons.logout /> Sign out
              </Button>
            </div>
          </Card>
        </>
      )}

      {open === 'name' && me ? (
        <NameDialog
          name={me.user.name}
          onClose={() => setOpen(null)}
          onDone={async (next) => {
            setMe(next);
            setOpen(null);
            router.refresh();
          }}
        />
      ) : null}
      {open === 'password' ? (
        <PasswordDialog
          onClose={() => setOpen(null)}
          onDone={() => {
            setOpen(null);
            setNotice('Password changed. Your other sessions were signed out.');
          }}
        />
      ) : null}
    </SettingsPage>
  );
}

function NameDialog({
  name,
  onClose,
  onDone,
}: {
  name: string;
  onClose: () => void;
  onDone: (me: Me) => Promise<void>;
}) {
  const [value, setValue] = useState(name);
  const next = value.trim();
  return (
    <FormDialog
      icon={Icons.pencil}
      title="Edit name"
      submitLabel="Save name"
      busyLabel="Saving…"
      canSubmit={next.length > 0 && next !== name}
      onClose={onClose}
      onSubmit={async () =>
        onDone(await hubRpc.user.updateMe({ name: parseForm(nameInput, next) }))
      }
    >
      <div>
        <Label htmlFor="profile-name">Name</Label>
        <Input
          id="profile-name"
          value={value}
          maxLength={64}
          onChange={(e) => setValue(e.target.value)}
          autoComplete="name"
          autoFocus
        />
      </div>
    </FormDialog>
  );
}

function PasswordDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const mismatch = confirm.length > 0 && confirm !== next;
  return (
    <FormDialog
      icon={Icons.lock}
      title="Change password"
      description="other sessions are signed out"
      submitLabel="Change password"
      busyLabel="Changing…"
      canSubmit={current.length > 0 && next.length >= 8 && next === confirm}
      onClose={onClose}
      onSubmit={async () => {
        const { error } = await changePassword({
          currentPassword: current,
          newPassword: parseForm(newPasswordInput, next),
          revokeOtherSessions: true,
        });
        if (error) throw new Error(error.message ?? 'The password was not changed.');
        onDone();
      }}
    >
      <div>
        <Label htmlFor="pw-current">Current password</Label>
        <Input
          id="pw-current"
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="pw-new">New password</Label>
        <Input
          id="pw-new"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <div className="mt-1 text-[12px] text-muted-foreground">At least 8 characters.</div>
      </div>
      <div>
        <Label htmlFor="pw-confirm">Repeat new password</Label>
        <Input
          id="pw-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
        {mismatch ? (
          <div className="mt-1 text-[12px] text-red-400">The passwords don’t match.</div>
        ) : null}
      </div>
    </FormDialog>
  );
}
