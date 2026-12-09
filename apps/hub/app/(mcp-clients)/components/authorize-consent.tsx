'use client';

// The OAuth consent screen for MCP clients (`/oauth/authorize`). A client such
// as `claude mcp add --transport http` opens it in the browser; the person,
// already signed in (the gate sent them through /signin with this URL as the
// return), sees who is asking, where the browser goes back to, and what the
// client may do, and approves or denies. The request is checked by the hub
// (POST /api/v1/mcp-clients/authorize/check), never trusted from the URL.
import { useEffect, useState } from 'react';
import type { McpClientAuthorizeView } from '@agentbox/hub-api';
import { Button } from '@/components/ui/button';
import { hubRpc } from '@/lib/orpc-client';

const SCOPE_TEXT: Record<string, { title: string; detail: string }> = {
  read: {
    title: 'Read',
    detail:
      'Past sessions, agent memory and skills; your boxes, projects, jobs and approvals. It may also propose a memory change or a skill, which waits for a person to approve.',
  },
  'boxes:write': {
    title: 'Run boxes',
    detail: 'Create boxes and start, stop, pause or resume them. Never destroy one.',
  },
};

type Query = Record<string, string>;

export function AuthorizeConsent() {
  const [query, setQuery] = useState<Query | null>(null);
  const [view, setView] = useState<McpClientAuthorizeView | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);

  useEffect(() => {
    const q = Object.fromEntries(new URLSearchParams(window.location.search));
    setQuery(q);
    hubRpc.mcpClients
      .authorizeView(q)
      .then((v) => {
        setView(v);
        if (v.ok) setChosen(v.scopes);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  const answer = async (approve: boolean) => {
    if (!query) return;
    setBusy(true);
    setError(null);
    try {
      const { redirectTo } = await hubRpc.mcpClients.authorize({
        ...query,
        approve,
        ...(approve ? { scopes: chosen as Array<'read' | 'boxes:write'> } : {}),
      });
      setDone(approve ? 'approved' : 'denied');
      window.location.assign(redirectTo);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  if (error && !view) {
    return <div className="font-mono text-xs text-red-400">{error}</div>;
  }
  if (!view) return <div className="text-sm text-muted-foreground">Checking the request…</div>;
  if (!view.ok) {
    return (
      <div className="flex flex-col gap-3 text-[13px]">
        <div className="font-medium">This sign-in request cannot be used.</div>
        <div className="text-muted-foreground">{view.description}</div>
        {view.redirectTo ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => window.location.assign(view.redirectTo!)}
          >
            Return to the app
          </Button>
        ) : null}
      </div>
    );
  }
  if (done) {
    return (
      <div className="text-[13px] text-muted-foreground">
        {done === 'approved'
          ? `${view.clientName} is connected. You can close this tab.`
          : 'Denied. You can close this tab.'}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4 text-[13px]">
      <div>
        <div className="text-[15px] font-semibold">{view.clientName}</div>
        <div className="mt-1 text-muted-foreground">
          wants to use this hub&apos;s MCP server as you, with your role.
        </div>
      </div>
      <div className="rounded-lg border border-border bg-background p-3">
        <div className="text-[11px] uppercase tracking-wide text-[var(--faint)]">Returns to</div>
        <div className="mt-0.5 break-all font-mono text-[12.5px]" title={view.redirectUri}>
          {view.redirectHost}
        </div>
        <div className="mt-1 text-[12px] text-muted-foreground">
          {view.redirectLoopback
            ? 'A program on this computer (the client you just ran).'
            : 'A website. Allow only if you started this from that site.'}
        </div>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-[11px] uppercase tracking-wide text-[var(--faint)]">
          It may
        </legend>
        {view.scopes.map((s) => (
          <label key={s} className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={chosen.includes(s)}
              disabled={busy}
              onChange={(ev) =>
                setChosen((c) => (ev.target.checked ? [...c, s] : c.filter((x) => x !== s)))
              }
            />
            <span>
              <span className="font-medium">{SCOPE_TEXT[s]?.title ?? s}</span>
              <span className="block text-[12px] text-muted-foreground">
                {SCOPE_TEXT[s]?.detail ?? ''}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="text-[12px] text-muted-foreground">
        You can revoke it at any time in Settings &gt; MCP clients.
      </div>
      {error ? <div className="font-mono text-xs text-red-400">{error}</div> : null}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answer(false)}>
          Deny
        </Button>
        <Button size="sm" disabled={busy || chosen.length === 0} onClick={() => void answer(true)}>
          {busy ? 'Connecting…' : 'Allow'}
        </Button>
      </div>
    </div>
  );
}
