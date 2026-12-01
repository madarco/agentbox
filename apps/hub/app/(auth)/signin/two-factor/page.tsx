'use client';

// The second step of a sign-in: a code from the authenticator app, or one of
// the backup codes. better-auth holds the pending challenge in a cookie for 10
// minutes; past that, sign in again.

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { twoFactor } from '@/lib/auth.client';
import { safeReturnPath } from '@/lib/session-gate';
import { AuthCard } from '../../components/auth-card';

function TwoFactorForm() {
  const router = useRouter();
  const params = useSearchParams();
  const returnUrl = safeReturnPath(params.get('returnUrl'));
  const [mode, setMode] = useState<'totp' | 'backup'>('totp');
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const res =
      mode === 'totp'
        ? await twoFactor.verifyTotp({ code: code.replace(/\s+/g, ''), trustDevice: trust })
        : await twoFactor.verifyBackupCode({ code: code.trim(), trustDevice: trust });
    if (res.error) {
      const expired = res.error.status === 401 && /cookie|challenge/i.test(res.error.message ?? '');
      setError(
        expired
          ? 'This sign-in took too long. Sign in again.'
          : (res.error.message ?? 'That code didn’t match.'),
      );
      setBusy(false);
      return;
    }
    router.push(returnUrl);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div>
        <Label htmlFor="code">{mode === 'totp' ? 'Code from your app' : 'Backup code'}</Label>
        <Input
          id="code"
          inputMode={mode === 'totp' ? 'numeric' : 'text'}
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value)}
          className="font-mono tracking-widest"
          required
          autoFocus
        />
      </div>
      <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
        <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
        Don’t ask again on this browser for 30 days
      </label>
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      <Button type="submit" disabled={busy || code.trim().length === 0}>
        {busy ? 'Checking…' : 'Continue'}
      </Button>
      <div className="flex justify-between text-[12.5px]">
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-primary underline-offset-4 hover:underline"
          onClick={() => {
            setMode(mode === 'totp' ? 'backup' : 'totp');
            setCode('');
            setError(null);
          }}
        >
          {mode === 'totp' ? 'Use a backup code' : 'Use your authenticator app'}
        </button>
        <a className="text-muted-foreground hover:text-foreground" href="/signin">
          Start over
        </a>
      </div>
    </form>
  );
}

export default function TwoFactorPage() {
  return (
    <AuthCard subtitle="Enter the code from your authenticator app">
      <Suspense fallback={null}>
        <TwoFactorForm />
      </Suspense>
    </AuthCard>
  );
}
