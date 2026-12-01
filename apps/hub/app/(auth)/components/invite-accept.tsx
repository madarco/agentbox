'use client';

// Accepting an invitation. Signed out, a new person chooses their name and
// password, which creates their account (sign-up is otherwise off), and someone
// with an account enters its password; both are then signed in. Signed in, the
// person whose address was invited joins in one click.

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { InvitationPreview } from '@agentbox/hub-api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { signIn, signOut } from '@/lib/auth.client';
import { formProblem, nameInput, newPasswordInput } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';
import { getRoleDisplayName } from '@/lib/permissions';

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function Summary({ inv }: { inv: InvitationPreview }) {
  return (
    <div className="rounded-lg border border-border bg-background p-3 text-[13px]">
      <div>
        {inv.inviterName ? `${inv.inviterName} invited` : 'You are invited:'}{' '}
        <span className="font-medium">{inv.email}</span> to join{' '}
        <span className="font-medium">{inv.organizationName}</span>
        {inv.teamName ? ` (${inv.teamName})` : ''} as {getRoleDisplayName(inv.role).toLowerCase()}.
      </div>
      <div className="mt-1 text-[12px] text-muted-foreground">
        The link works until {new Date(inv.expiresAt).toLocaleString()}.
      </div>
    </div>
  );
}

export function InviteAccept({
  token,
  signedInEmail,
}: {
  token: string;
  /** The signed-in user's address, or null on the signed-out page. */
  signedInEmail: string | null;
}) {
  const router = useRouter();
  const [inv, setInv] = useState<InvitationPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    hubRpc.iam
      .previewInvitation({ token })
      .then((r) => setInv(r.invitation))
      .catch((e: unknown) => setLoadError(message(e)));
  }, [token]);

  if (loadError) {
    return (
      <div className="flex flex-col gap-4">
        <p className="text-[13px] text-destructive">{loadError}</p>
        <Button variant="outline" onClick={() => router.push('/signin')}>
          Go to sign-in
        </Button>
      </div>
    );
  }
  if (!inv) return <div className="text-[13px] text-muted-foreground">Loading…</div>;

  if (signedInEmail !== null) {
    if (signedInEmail.toLowerCase() !== inv.email.toLowerCase()) {
      return (
        <div className="flex flex-col gap-4">
          <Summary inv={inv} />
          <p className="text-[13px] text-muted-foreground">
            You are signed in as {signedInEmail}. Sign out to accept it as {inv.email}.
          </p>
          <Button
            variant="outline"
            onClick={() => {
              void signOut().then(() => {
                window.location.assign(`/signin/invite/${encodeURIComponent(token)}`);
              });
            }}
          >
            Sign out and continue
          </Button>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-4">
        <Summary inv={inv} />
        {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
        <Button
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            hubRpc.iam
              .acceptInvitation({ token })
              .then(() => {
                window.location.assign('/');
              })
              .catch((e: unknown) => {
                setError(message(e));
                setBusy(false);
              });
          }}
        >
          {busy ? 'Joining…' : `Join ${inv.organizationName}`}
        </Button>
      </div>
    );
  }

  if (inv.accountExists) {
    return (
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!password || busy) return;
          setBusy(true);
          setError(null);
          void (async () => {
            try {
              await hubRpc.iam.acceptInvitation({ token, password });
              const res = await signIn.email({ email: inv.email, password });
              if (res.error) throw new Error(res.error.message ?? 'Sign in failed');
              if (res.data && 'twoFactorRedirect' in res.data && res.data.twoFactorRedirect) {
                window.location.assign('/signin/two-factor?returnUrl=%2F');
                return;
              }
              window.location.assign('/');
            } catch (err) {
              setError(message(err));
              setBusy(false);
            }
          })();
        }}
      >
        <Summary inv={inv} />
        <p className="text-[13px] text-muted-foreground">
          {inv.email} already has an account. Enter its password to join.
        </p>
        <div>
          <Label htmlFor="invite-existing-password">Password</Label>
          <Input
            id="invite-existing-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoFocus
          />
        </div>
        {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
        <Button type="submit" disabled={busy || !password}>
          {busy ? 'Joining…' : `Join ${inv.organizationName}`}
        </Button>
      </form>
    );
  }

  const mismatch = confirm.length > 0 && confirm !== password;
  const ready =
    formProblem(nameInput, name) === null &&
    formProblem(newPasswordInput, password) === null &&
    password === confirm;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || busy) return;
        setBusy(true);
        setError(null);
        void (async () => {
          try {
            const { email } = await hubRpc.iam.registerInvitation({
              token,
              name: name.trim(),
              password,
            });
            const res = await signIn.email({ email, password });
            if (res.error) throw new Error(res.error.message ?? 'Sign in failed');
            window.location.assign('/');
          } catch (err) {
            setError(message(err));
            setBusy(false);
          }
        })();
      }}
    >
      <Summary inv={inv} />
      <div>
        <Label htmlFor="invite-name">Your name</Label>
        <Input
          id="invite-name"
          autoComplete="name"
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          required
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="invite-password">Password</Label>
        <Input
          id="invite-password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        {password.length > 128 ? (
          <div className="mt-1 text-[12px] text-red-400">
            {formProblem(newPasswordInput, password)}
          </div>
        ) : (
          <div className="mt-1 text-[12px] text-muted-foreground">At least 8 characters.</div>
        )}
      </div>
      <div>
        <Label htmlFor="invite-confirm">Repeat password</Label>
        <Input
          id="invite-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
        {mismatch ? (
          <div className="mt-1 text-[12px] text-red-400">The passwords don’t match.</div>
        ) : null}
      </div>
      {error ? <p className="text-[12.5px] text-destructive">{error}</p> : null}
      <Button type="submit" disabled={busy || !ready}>
        {busy ? 'Creating account…' : 'Create account and join'}
      </Button>
    </form>
  );
}
