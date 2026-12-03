'use client';

// The GitHub and commit-identity cards of the profile page. Every change opens
// in a modal: linking GitHub (device sign-in), removing the link, and setting
// the name and email your boxes commit as.

import { useCallback, useEffect, useState } from 'react';
import type { GitHubLink, UserGitIdentity } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { hubRpc } from '@/lib/orpc-client';
import { SectionLabel } from '@/components/section-label';
import {
  CopyButton,
  errorMessage,
  ErrorLine,
  FormDialog,
  InfoDialog,
} from '@/app/(iam)/components/ui';

function untilLabel(iso: string | undefined): string | null {
  if (!iso) return null;
  return new Date(iso).toLocaleString();
}

export function GitHubSection() {
  const [link, setLink] = useState<GitHubLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<'link' | 'unlink' | null>(null);

  const load = useCallback(async () => {
    try {
      setLink(await hubRpc.user.github());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <SectionLabel>GitHub</SectionLabel>
      <Card className="divide-y divide-border/60 overflow-hidden">
        <div className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
          <div className="min-w-0 flex-1 max-sm:basis-full">
            <div className="text-sm font-medium">
              {link?.linked ? `Linked as @${link.login ?? ''}` : 'Not linked'}
            </div>
            <div className="text-[12px] text-muted-foreground">
              {!link
                ? error
                  ? null
                  : 'Loading…'
                : !link.configured
                  ? 'This hub has no GitHub App with a client id, so PRs from your boxes are opened by the hub.'
                  : link.needsReauth
                    ? 'The link expired: link again to keep PRs under your name.'
                    : link.linked
                      ? 'PRs and comments from your boxes are opened as you. Pushes use the App.'
                      : 'Link your account so PRs from your boxes are opened as you.'}
            </div>
            <ErrorLine>{error}</ErrorLine>
          </div>
          {link?.configured ? (
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => setOpen('link')}>
                <Icons.link /> {link.linked ? 'Link again' : 'Link GitHub'}
              </Button>
              {link.linked ? (
                <Button size="sm" variant="ghost" onClick={() => setOpen('unlink')}>
                  Remove
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {link?.linked && !link.needsReauth ? (
          <div className="p-4 px-5 text-[12px] text-muted-foreground">
            <div>
              Commit address when you set none:{' '}
              <span className="font-mono">{link.noreply ?? ''}</span>
            </div>
            {link.refreshTokenExpiresAt ? (
              <div>Link renews automatically until {untilLabel(link.refreshTokenExpiresAt)}.</div>
            ) : null}
            {link.reach ? (
              <div className="mt-2">
                <div className="font-medium text-foreground">Repos you reach through the App</div>
                {link.reach.length === 0 ? (
                  <div>None: the App is not installed where you are a member.</div>
                ) : (
                  <ul className="mt-1 list-disc pl-5">
                    {link.reach.map((i) => (
                      <li key={i.account}>
                        <span className="font-mono">{i.account}</span>
                        {i.all ? ' (all repos)' : ''}: {i.repositories.join(', ') || 'none'}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : link.reachError ? (
              <div className="mt-2 text-red-400">{link.reachError}</div>
            ) : null}
          </div>
        ) : null}
      </Card>
      {open === 'link' ? (
        <LinkGitHubDialog
          onClose={() => {
            setOpen(null);
            void load();
          }}
        />
      ) : null}
      {open === 'unlink' ? (
        <FormDialog
          icon={Icons.trash}
          title="Remove GitHub link"
          description="the hub forgets your tokens"
          submitLabel="Remove link"
          busyLabel="Removing…"
          destructive
          onClose={() => setOpen(null)}
          onSubmit={async () => {
            setLink(await hubRpc.user.unlinkGitHub());
            setOpen(null);
          }}
        >
          <div className="text-sm text-muted-foreground">
            PRs from your boxes will then be opened by the hub&apos;s GitHub App, naming you in the
            body. To end the grant itself, revoke the App on GitHub under Settings, Applications,
            Authorized GitHub Apps.
          </div>
        </FormDialog>
      ) : null}
    </>
  );
}

function LinkGitHubDialog({ onClose }: { onClose: () => void }) {
  const [link, setLink] = useState<GitHubLink | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await hubRpc.user.github();
        if (stop) return;
        setLink(next);
        if (next.pending?.state === 'pending') timer = setTimeout(() => void poll(), 3000);
      } catch (e) {
        if (!stop) setError(errorMessage(e));
      }
    };
    void hubRpc.user
      .linkGitHub()
      .then((started) => {
        if (stop) return;
        setLink(started);
        timer = setTimeout(() => void poll(), 3000);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const pending = link?.pending;
  const state = pending?.state;
  return (
    <InfoDialog
      icon={Icons.link}
      title="Link GitHub"
      description="sign in on GitHub with a one-time code"
      onClose={onClose}
      closeLabel={state === 'linked' ? 'Done' : 'Close'}
    >
      {error ? (
        <ErrorLine>{error}</ErrorLine>
      ) : !pending ? (
        <div className="text-sm text-muted-foreground">Asking GitHub for a code…</div>
      ) : state === 'linked' ? (
        <div className="text-sm">Linked as @{link?.login ?? ''}.</div>
      ) : state === 'pending' ? (
        <>
          <div className="text-sm text-muted-foreground">
            Open the page below, sign in as yourself and enter this code. This window updates when
            GitHub confirms.
          </div>
          <div className="flex items-center gap-3">
            <span className="font-mono text-2xl tracking-widest">{pending.userCode}</span>
            <CopyButton text={pending.userCode} label="Copy code" />
          </div>
          <a
            className="text-sm underline"
            href={pending.verificationUri}
            target="_blank"
            rel="noreferrer"
          >
            {pending.verificationUri}
          </a>
        </>
      ) : (
        <ErrorLine>
          {state === 'denied'
            ? 'GitHub says the sign-in was cancelled.'
            : state === 'expired'
              ? 'The code expired. Close this and try again.'
              : `The sign-in failed${pending.error ? `: ${pending.error}` : ''}.`}
        </ErrorLine>
      )}
    </InfoDialog>
  );
}

export function GitIdentitySection() {
  const [view, setView] = useState<UserGitIdentity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await hubRpc.user.gitIdentity());
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const eff = view?.effective;
  return (
    <>
      <SectionLabel>Commits</SectionLabel>
      <Card className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
        <div className="min-w-0 flex-1 max-sm:basis-full">
          <div className="truncate text-sm font-medium">
            {eff ? `${eff.name} <${eff.email}>` : view ? 'No commit identity' : 'Loading…'}
          </div>
          <div className="text-[12px] text-muted-foreground">
            {view && !eff
              ? 'Boxes you own cannot be created until you set one here or link GitHub.'
              : view?.identity
                ? 'Your boxes commit with this name and email.'
                : 'From your name and GitHub noreply address. Set your own to change it.'}
          </div>
          <ErrorLine>{error}</ErrorLine>
        </div>
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          <Icons.pencil /> Edit
        </Button>
      </Card>
      {open && view ? (
        <GitIdentityDialog
          current={view.identity}
          onClose={() => setOpen(false)}
          onDone={(next) => {
            setView(next);
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

function GitIdentityDialog({
  current,
  onClose,
  onDone,
}: {
  current: UserGitIdentity['identity'];
  onClose: () => void;
  onDone: (v: UserGitIdentity) => void;
}) {
  const [name, setName] = useState(current?.name ?? '');
  const [email, setEmail] = useState(current?.email ?? '');
  const clearing = name.trim() === '' && email.trim() === '';
  return (
    <FormDialog
      icon={Icons.commit}
      title="Commit identity"
      description="author and committer of every commit in your boxes"
      submitLabel={clearing ? 'Clear' : 'Save'}
      busyLabel="Saving…"
      canSubmit={clearing ? current !== null : name.trim().length > 0 && email.includes('@')}
      onClose={onClose}
      onSubmit={async () =>
        onDone(
          await hubRpc.user.setGitIdentity({
            identity: clearing ? null : { name: name.trim(), email: email.trim() },
          }),
        )
      }
    >
      <div>
        <Label htmlFor="git-name">Name</Label>
        <Input
          id="git-name"
          value={name}
          maxLength={256}
          onChange={(e) => setName(e.target.value)}
          autoFocus
        />
      </div>
      <div>
        <Label htmlFor="git-email">Email</Label>
        <Input
          id="git-email"
          type="email"
          value={email}
          maxLength={256}
          onChange={(e) => setEmail(e.target.value)}
        />
        <div className="mt-1 text-[12px] text-muted-foreground">
          GitHub links a commit to you by this address. Leave both empty to use your name and GitHub
          noreply address.
        </div>
      </div>
    </FormDialog>
  );
}
