'use client';

// Set up an authenticator app: confirm the password, scan the QR code (or type
// the key), prove it works with one code, then save the backup codes. Talks to
// better-auth directly: only it ever holds the secret.

import { useMemo, useState, type FormEvent } from 'react';
import { renderSVG } from 'uqr';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { twoFactor } from '@/lib/auth.client';
import { BackupCodesPanel } from './backup-codes';
import { CopyButton, ErrorLine, errorMessage } from './ui';

type Step =
  | { kind: 'password' }
  | { kind: 'scan'; uri: string; backupCodes: string[] }
  | { kind: 'codes'; backupCodes: string[] };

function secretOf(uri: string): string {
  try {
    return new URL(uri).searchParams.get('secret') ?? '';
  } catch {
    return '';
  }
}

/** The key grouped in fours, the way authenticator apps show it. */
function grouped(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function TwoFactorEnrollDialog({
  onClose,
  onEnrolled,
}: {
  onClose: () => void;
  onEnrolled: () => Promise<void>;
}) {
  const [step, setStep] = useState<Step>({ kind: 'password' });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const qr = useMemo(
    () => (step.kind === 'scan' ? renderSVG(step.uri, { border: 2 }) : ''),
    [step],
  );

  const run = async (ev: FormEvent, fn: () => Promise<void>) => {
    ev.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const finish = () => void onEnrolled();
  // Closing after the app is verified still counts: it is on.
  const close = step.kind === 'codes' ? finish : onClose;

  return (
    <Dialog onClose={busy ? () => {} : close}>
      <DialogHeader>
        <DialogIcon>
          <Icons.lock />
        </DialogIcon>
        <div className="min-w-0 pr-6">
          <DialogTitle>Set up authenticator app</DialogTitle>
          <DialogDescription>
            {step.kind === 'password'
              ? 'step 1 of 3: confirm your password'
              : step.kind === 'scan'
                ? 'step 2 of 3: scan and enter a code'
                : 'step 3 of 3: save your backup codes'}
          </DialogDescription>
        </div>
      </DialogHeader>

      {step.kind === 'password' ? (
        <form
          onSubmit={(ev) =>
            void run(ev, async () => {
              const { data, error: err } = await twoFactor.enable({ password });
              if (err || !data || !('totpURI' in data)) {
                throw new Error(err?.message ?? 'That password isn’t right.');
              }
              setStep({ kind: 'scan', uri: data.totpURI, backupCodes: data.backupCodes });
            })
          }
        >
          <DialogBody className="flex flex-col gap-3">
            <div>
              <Label htmlFor="enroll-password">Password</Label>
              <Input
                id="enroll-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoFocus
              />
            </div>
            <ErrorLine>{error}</ErrorLine>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy || !password}>
              {busy ? 'Checking…' : 'Continue'}
            </Button>
          </DialogFooter>
        </form>
      ) : step.kind === 'scan' ? (
        <form
          onSubmit={(ev) =>
            void run(ev, async () => {
              const { error: err } = await twoFactor.verifyTotp({
                code: code.replace(/\s+/g, ''),
              });
              if (err) throw new Error(err.message ?? 'That code didn’t match.');
              setStep({ kind: 'codes', backupCodes: step.backupCodes });
            })
          }
        >
          <DialogBody className="flex flex-col gap-3">
            <div className="text-[13px] text-muted-foreground">
              Scan this with your authenticator app, or type the key in.
            </div>
            <div
              className="mx-auto size-44 rounded-lg bg-white p-1 [&_svg]:size-full"
              role="img"
              aria-label="QR code for your authenticator app"
              // uqr renders a plain SVG of black modules; nothing user-provided reaches it but the URI.
              dangerouslySetInnerHTML={{ __html: qr }}
            />
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-[12px]">
                {grouped(secretOf(step.uri))}
              </code>
              <CopyButton text={secretOf(step.uri)} label="Copy key" size="xs" />
            </div>
            <div>
              <Label htmlFor="enroll-code">6-digit code</Label>
              <Input
                id="enroll-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                className="font-mono tracking-widest"
                autoFocus
              />
            </div>
            <ErrorLine>{error}</ErrorLine>
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={busy || code.replace(/\s+/g, '').length !== 6}
            >
              {busy ? 'Checking…' : 'Turn on'}
            </Button>
          </DialogFooter>
        </form>
      ) : (
        <>
          <DialogBody>
            <BackupCodesPanel codes={step.backupCodes} />
          </DialogBody>
          <DialogFooter>
            <Button type="button" size="sm" onClick={finish}>
              I saved my codes
            </Button>
          </DialogFooter>
        </>
      )}
    </Dialog>
  );
}
