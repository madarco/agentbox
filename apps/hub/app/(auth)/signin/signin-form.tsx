'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { signIn, signOut } from '@/lib/auth.client';
import { safeReturnPath } from '@/lib/session-gate';
import { inviteIdFromReturn } from '../components/auth-card';

export function SignInForm({ passkeys }: { passkeys: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  // A same-origin path + query only — never an open redirect (see safeReturnPath).
  const returnUrl = safeReturnPath(params.get('returnUrl'));
  const reason = params.get('reason');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cleared = useRef(false);

  useEffect(() => {
    // An invitation link that still came through sign-in: its own page takes a
    // signed-out invitee.
    const invite = inviteIdFromReturn(returnUrl);
    if (invite) {
      router.replace(`/invite/${encodeURIComponent(invite)}`);
      return;
    }
    // The shell found the session ended or without an organization: drop the
    // cookies so the gate stops letting them through.
    if (reason === 'signed-out' && !cleared.current) {
      cleared.current = true;
      void signOut();
    }
  }, [params, reason, returnUrl, router]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const { data, error: err } = await signIn.email({ email, password });
    if (err) {
      setError(err.message ?? 'Sign in failed');
      setBusy(false);
      return;
    }
    // An account with two-step sign-in gets a challenge, not a session.
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) {
      router.push(`/signin/two-factor?returnUrl=${encodeURIComponent(returnUrl)}`);
      return;
    }
    router.push(returnUrl);
    router.refresh();
  }

  async function withPasskey() {
    setBusy(true);
    setError(null);
    const res = await signIn.passkey();
    if (res?.error) {
      setError(res.error.message ?? 'Passkey sign-in failed');
      setBusy(false);
      return;
    }
    router.push(returnUrl);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      {reason === 'signed-out' ? (
        <p className="text-[12.5px] text-muted-foreground">
          You were signed out. If you were removed from the organization, ask an owner for a new
          invitation.
        </p>
      ) : null}
      {reason === 'link-invalid' ? (
        <p className="text-[12.5px] text-destructive">
          That sign-in link is not valid: it was already used, it expired, or it was never issued.
          Ask the hub owner for a new one.
        </p>
      ) : null}
      {reason === 'link-refused' ? (
        <p className="text-[12.5px] text-destructive">
          That sign-in link can&apos;t sign this account in: it was removed from the hub, or its
          organization requires two-step sign-in. Sign in another way.
        </p>
      ) : null}
      <div>
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="username webauthn"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </div>
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      <Button type="submit" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
      </Button>
      {passkeys ? (
        <Button type="button" variant="outline" disabled={busy} onClick={() => void withPasskey()}>
          Sign in with a passkey
        </Button>
      ) : null}
    </form>
  );
}
