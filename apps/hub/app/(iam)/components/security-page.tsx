'use client';

// Settings > Security: the signed-in person's second factors. An
// authenticator app (with backup codes) and, on a hub reached over https,
// passkeys. Turning the app on and adding a passkey talk to better-auth
// directly; turning the app off and replacing the codes go through the hub,
// which checks a current code first.

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import type { SecurityOverview } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { passkey } from '@/lib/auth.client';
import {
  currentPasswordInput,
  formProblem,
  parseForm,
  totpCodeInput,
} from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { EmptyBox } from '@/app/(dashboard)/boxes/components/empty-box';
import { SectionLabel } from '@/app/(dashboard)/boxes/components/section-label';
import { BackupCodesPanel } from './backup-codes';
import { TwoFactorEnrollDialog } from './two-factor-enroll-dialog';
import { errorMessage, FormDialog, InfoDialog, SettingsPage } from './ui';

type Open =
  | 'enroll'
  | 'disable'
  | 'codes'
  | 'add-passkey'
  | { kind: 'delete-passkey'; id: string; name: string }
  | { kind: 'new-codes'; codes: string[] }
  | null;

function SecurityInner() {
  const router = useRouter();
  const params = useSearchParams();
  const [data, setData] = useState<SecurityOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);

  const load = useCallback(async () => {
    try {
      setData(await hubRpc.iam.security());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // The shell's two-factor gate reads its state on the server: refresh it too.
  const changed = async () => {
    setOpen(null);
    await load();
    router.refresh();
  };

  const required = params.get('setup') === 'required' || data?.setupRequired;

  return (
    <SettingsPage
      title="Security"
      intro="A second step at sign-in keeps your account safe if your password leaks."
    >
      {required && data?.setupRequired ? (
        <div
          role="status"
          className="mt-6 rounded-lg border border-[var(--amber-line,var(--border))] bg-[var(--amber-soft)] p-3 px-4 text-[13px] text-[var(--amber-ink)]"
        >
          Your organization requires two-step sign-in. Set up an authenticator app
          {data.passkeysAvailable ? ' or a passkey' : ''} to keep making changes.
        </div>
      ) : null}

      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load your security settings.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !data ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <SectionLabel>Authenticator app</SectionLabel>
          <Card className="p-4 px-5">
            <div className="flex items-start gap-4 max-sm:flex-wrap">
              <div className="min-w-0 flex-1 max-sm:basis-full">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {data.twoFactorEnabled ? 'On' : 'Off'}
                  {data.twoFactorEnabled ? <Badge variant="secondary">TOTP</Badge> : null}
                </div>
                <div className="mt-1 text-[13px] text-muted-foreground">
                  {data.twoFactorEnabled
                    ? 'You enter a 6-digit code from your app after your password.'
                    : 'Use an app like 1Password, Authy or Google Authenticator to make 6-digit codes.'}
                </div>
                {data.twoFactorEnabled ? (
                  <div className="mt-1.5 text-[12px] text-muted-foreground">
                    {data.backupCodes.state === 'counted'
                      ? `${String(data.backupCodes.remaining)} backup ${data.backupCodes.remaining === 1 ? 'code' : 'codes'} left`
                      : data.backupCodes.state === 'unreadable'
                        ? 'Backup codes could not be counted'
                        : 'No backup codes'}
                  </div>
                ) : null}
              </div>
              {data.twoFactorEnabled ? (
                <div className="flex gap-1.5">
                  <Button size="sm" variant="outline" onClick={() => setOpen('codes')}>
                    Replace backup codes
                  </Button>
                  {!data.organizationRequiresTwoFactor ? (
                    <Button size="sm" variant="destructive" onClick={() => setOpen('disable')}>
                      Turn off
                    </Button>
                  ) : null}
                </div>
              ) : (
                <Button size="sm" onClick={() => setOpen('enroll')}>
                  <Icons.lock /> Set up authenticator app
                </Button>
              )}
            </div>
            {data.twoFactorEnabled && data.organizationRequiresTwoFactor ? (
              <div className="mt-3 text-[12px] text-muted-foreground">
                Your organization requires it, so it can’t be turned off here.
              </div>
            ) : null}
          </Card>

          <SectionLabel>Passkeys</SectionLabel>
          {data.passkeysAvailable ? (
            <Card className="overflow-hidden">
              <div className="flex items-start gap-4 p-4 px-5 max-sm:flex-wrap">
                <div className="min-w-0 flex-1 text-[13px] text-muted-foreground max-sm:basis-full">
                  A passkey signs you in with your fingerprint, face or device PIN. It counts as
                  both steps.
                </div>
                <Button size="sm" variant="outline" onClick={() => setOpen('add-passkey')}>
                  <Icons.key /> Add passkey
                </Button>
              </div>
              {data.passkeys.length > 0 ? (
                <div className="divide-y divide-border/60 border-t border-border/60">
                  {data.passkeys.map((k) => (
                    <div key={k.id} className="flex items-center gap-3 px-5 py-3">
                      <Icons.key className="size-4 text-muted-foreground" />
                      <div className="min-w-0 flex-1 max-sm:basis-full">
                        <div className="truncate text-[13px] font-medium">
                          {k.name || 'Passkey'}
                        </div>
                        <div className="text-[11.5px] text-muted-foreground">
                          {k.backedUp ? 'Synced' : 'This device only'}
                          {k.createdAt
                            ? ` · added ${new Date(k.createdAt).toLocaleDateString()}`
                            : ''}
                        </div>
                      </div>
                      <Button
                        size="xs"
                        variant="destructive"
                        onClick={() =>
                          setOpen({ kind: 'delete-passkey', id: k.id, name: k.name || 'Passkey' })
                        }
                      >
                        Delete
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </Card>
          ) : (
            <Card className="p-4 px-5 text-[13px] text-muted-foreground">
              Passkeys need the hub to be reached over https, with{' '}
              <code className="font-mono text-[12px]">BETTER_AUTH_URL</code> set to that address.
            </Card>
          )}
        </>
      )}

      {open === 'enroll' ? (
        <TwoFactorEnrollDialog onClose={() => setOpen(null)} onEnrolled={changed} />
      ) : null}
      {open === 'disable' ? (
        <CodePasswordDialog
          title="Turn off the authenticator app?"
          submitLabel="Turn off"
          destructive
          note="Signing in will need only your password."
          onClose={() => setOpen(null)}
          onSubmit={async (code, password) => {
            await hubRpc.iam.disableTwoFactor(confirmation(code, password));
            await changed();
          }}
        />
      ) : null}
      {open === 'codes' ? (
        <CodePasswordDialog
          title="Replace backup codes"
          submitLabel="Replace codes"
          note="Your old backup codes stop working."
          onClose={() => setOpen(null)}
          onSubmit={async (code, password) => {
            const res = await hubRpc.iam.regenerateBackupCodes(confirmation(code, password));
            setOpen({ kind: 'new-codes', codes: res.backupCodes });
            await load();
          }}
        />
      ) : null}
      {open && typeof open === 'object' && open.kind === 'new-codes' ? (
        <InfoDialog
          icon={Icons.key}
          title="Your new backup codes"
          description="shown once"
          onClose={() => setOpen(null)}
        >
          <BackupCodesPanel codes={open.codes} />
        </InfoDialog>
      ) : null}
      {open === 'add-passkey' ? (
        <AddPasskeyDialog
          needsCode={Boolean(data?.twoFactorEnabled)}
          onClose={() => setOpen(null)}
          onAdded={changed}
        />
      ) : null}
      {open && typeof open === 'object' && open.kind === 'delete-passkey' ? (
        <FormDialog
          icon={Icons.trash}
          title={`Delete ${open.name}?`}
          submitLabel="Delete passkey"
          busyLabel="Deleting…"
          destructive
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            const { error: err } = await passkey.deletePasskey({ id: open.id });
            if (err) throw new Error(err.message ?? 'The passkey was not deleted.');
            await changed();
          }}
        >
          <div className="text-[13px] text-muted-foreground">
            You can’t sign in with it anymore. Remove it from your device too.
          </div>
        </FormDialog>
      ) : null}
    </SettingsPage>
  );
}

export default function SecurityPage() {
  return (
    <Suspense fallback={null}>
      <SecurityInner />
    </Suspense>
  );
}

function confirmation(code: string, password: string) {
  return {
    code: parseForm(totpCodeInput, code),
    password: parseForm(currentPasswordInput, password),
  };
}

function CodePasswordDialog({
  title,
  submitLabel,
  note,
  destructive,
  onClose,
  onSubmit,
}: {
  title: string;
  submitLabel: string;
  note: string;
  destructive?: boolean;
  onClose: () => void;
  onSubmit: (code: string, password: string) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  return (
    <FormDialog
      icon={Icons.lock}
      title={title}
      description="confirm it's you"
      submitLabel={submitLabel}
      destructive={destructive}
      canSubmit={formProblem(totpCodeInput, code) === null && password.length > 0}
      onClose={onClose}
      onSubmit={() => onSubmit(code, password)}
    >
      <div className="text-[13px] text-muted-foreground">{note}</div>
      <div>
        <Label htmlFor="cp-code">Code from your app</Label>
        <Input
          id="cp-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          className="font-mono tracking-widest"
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="cp-password">Password</Label>
        <Input
          id="cp-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
    </FormDialog>
  );
}

function AddPasskeyDialog({
  needsCode,
  onClose,
  onAdded,
}: {
  needsCode: boolean;
  onClose: () => void;
  onAdded: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const ready = password.length > 0 && (!needsCode || formProblem(totpCodeInput, code) === null);
  return (
    <FormDialog
      icon={Icons.key}
      title="Add passkey"
      description="confirm it's you, then your browser asks for your device"
      submitLabel="Add passkey"
      busyLabel="Waiting for your device…"
      canSubmit={ready}
      onClose={onClose}
      onSubmit={async () => {
        await hubRpc.iam.authorizePasskey({
          password: parseForm(currentPasswordInput, password),
          ...(needsCode ? { code: parseForm(totpCodeInput, code) } : {}),
        });
        const res = await passkey.addPasskey({ name: name.trim() || undefined });
        if (res?.error) throw new Error(res.error.message ?? 'The passkey was not added.');
        await onAdded();
      }}
    >
      <div>
        <Label htmlFor="pk-password">Password</Label>
        <Input
          id="pk-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
      </div>
      {needsCode ? (
        <div>
          <Label htmlFor="pk-code">Code from your app</Label>
          <Input
            id="pk-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className="font-mono tracking-widest"
          />
        </div>
      ) : null}
      <div>
        <Label htmlFor="pk-name">Name</Label>
        <Input
          id="pk-name"
          placeholder="MacBook Touch ID"
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
    </FormDialog>
  );
}
