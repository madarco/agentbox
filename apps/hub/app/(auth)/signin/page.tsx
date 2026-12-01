'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { signIn } from '@/lib/auth.client';
import { safeReturnPath } from '@/lib/session-gate';

function SignInForm() {
  const router = useRouter();
  const params = useSearchParams();
  // A same-origin path + query only — never an open redirect (see safeReturnPath).
  const returnUrl = safeReturnPath(params.get('returnUrl'));

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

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
    // An account with two-factor on gets a challenge, not a session. Going on to
    // `returnUrl` would only bounce back here.
    if (data && 'twoFactorRedirect' in data && data.twoFactorRedirect) {
      setError('This account has two-factor sign-in on, which this page does not support yet.');
      setBusy(false);
      return;
    }
    router.push(returnUrl);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4">
      <div>
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="username"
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
    </form>
  );
}

export default function SignInPage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <Card className="w-full max-w-[380px]">
        <CardHeader>
          <CardTitle className="flex items-center gap-2.5 font-mono">
            <img src="/logo.svg" alt="" width={22} height={22} className="h-[22px] w-[22px]" />
            AgentBox hub
          </CardTitle>
          <CardDescription>Sign in to continue</CardDescription>
        </CardHeader>
        <CardContent>
          <Suspense fallback={null}>
            <SignInForm />
          </Suspense>
        </CardContent>
      </Card>
    </div>
  );
}
