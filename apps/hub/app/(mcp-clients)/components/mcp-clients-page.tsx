'use client';

// Settings > MCP clients: the MCP clients people connected to this hub over
// OAuth (Claude Code, Codex, OpenClaw, claude.ai connectors), whose they are and
// when they were last used, with Revoke; and how to connect one. Everyone sees
// and revokes their own; an owner everyone's. A pure REST client of the
// mcp-clients contract (lib/orpc-client.ts).
import { useCallback, useEffect, useState } from 'react';
import type { McpClientGrant } from '@agentbox/hub-api';
import { Ago } from '@/components/ago';
import { EmptyBox } from '@/components/empty-box';
import { Icons } from '@/components/icons';
import { SectionLabel } from '@/components/section-label';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { CopyButton } from '@/app/(iam)/components/ui';
import { useIdentity } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

interface ClientHowTo {
  label: string;
  steps: Array<{ text: string; command?: string }>;
}

/** The connect lines for each client, for this hub's MCP URL. */
export function connectInstructions(mcpUrl: string): Record<string, ClientHowTo> {
  return {
    claude: {
      label: 'Claude Code',
      steps: [
        {
          text: 'Add the server, then sign in from `/mcp` in a session (or run the login command).',
          command: `claude mcp add --transport http agentbox ${mcpUrl}`,
        },
        { text: 'Sign in from the terminal:', command: 'claude mcp login agentbox' },
      ],
    },
    codex: {
      label: 'Codex',
      steps: [
        {
          text: 'Add the server; Codex opens the sign-in itself.',
          command: `codex mcp add agentbox --url ${mcpUrl}`,
        },
        {
          text: 'Over SSH, or if the browser did not open:',
          command: 'codex mcp login agentbox --no-browser',
        },
      ],
    },
    openclaw: {
      label: 'OpenClaw',
      steps: [
        {
          text: 'Add the server with OAuth:',
          command: `openclaw mcp set agentbox '${JSON.stringify({ url: mcpUrl, transport: 'streamable-http', auth: 'oauth' })}'`,
        },
        { text: 'Then sign in:', command: 'openclaw mcp login agentbox' },
      ],
    },
    web: {
      label: 'claude.ai or the Claude app',
      steps: [
        {
          text: 'Settings > Connectors > Add custom connector, with this URL. The hub must be reachable from the internet (a control box).',
          command: mcpUrl,
        },
      ],
    },
  };
}

const SCOPE_LABEL: Record<string, string> = { read: 'read', 'boxes:write': 'run boxes' };

export default function McpClientsPage() {
  const [grants, setGrants] = useState<McpClientGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState<McpClientGrant | null>(null);
  const [client, setClient] = useState('claude');
  const [mcpUrl, setMcpUrl] = useState('');
  const identity = useIdentity();
  const me = identity?.user.id ?? null;

  const load = useCallback(async () => {
    try {
      setGrants((await hubRpc.mcpClients.list()).grants);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    setMcpUrl(`${window.location.origin}/api/mcp`);
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  const revoke = async (g: McpClientGrant) => {
    setBusy(true);
    setActionError(null);
    try {
      await hubRpc.mcpClients.revoke({ id: g.id });
      setRevoking(null);
      await load();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const howTo = connectInstructions(mcpUrl)[client]!;
  const active = grants?.filter((g) => !g.revokedAt) ?? [];
  const revoked = grants?.filter((g) => g.revokedAt) ?? [];

  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pb-16 pt-8 max-sm:px-4">
      <h1 className="text-[25px] font-semibold leading-tight tracking-[-0.025em]">MCP clients</h1>
      <div className="mt-1.5 text-sm text-muted-foreground">
        Agents and apps connected to this hub&apos;s MCP server by signing in as you. Each acts with
        your role, on the MCP server only, and stops working the moment you revoke it.
      </div>

      <SectionLabel>Connect a client</SectionLabel>
      <Card className="flex flex-col gap-3 p-4 px-5">
        <div className="flex items-center gap-3 max-sm:flex-wrap">
          <div className="text-[13px] text-muted-foreground">Client</div>
          <Select
            size="sm"
            value={client}
            onChange={(ev) => setClient(ev.target.value)}
            wrapperClassName="w-56"
            aria-label="Client"
          >
            {Object.entries(connectInstructions(mcpUrl)).map(([id, c]) => (
              <option key={id} value={id}>
                {c.label}
              </option>
            ))}
          </Select>
          <div className="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-[var(--faint)]">
            {mcpUrl}
          </div>
        </div>
        {howTo.steps.map((s, i) => (
          <div key={i}>
            <div className="text-[12.5px] text-muted-foreground">{s.text}</div>
            {s.command ? (
              <div className="mt-1.5 flex items-center gap-2">
                <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-md border border-border bg-background px-3 py-1.5 font-mono text-[12px]">
                  {s.command}
                </code>
                <CopyButton text={s.command} label="Copy" size="xs" />
              </div>
            ) : null}
          </div>
        ))}
        <div className="text-[12px] text-muted-foreground">
          The browser opens this hub; sign in, check what the client asks for, and allow it. A PC
          enrolled with `agentbox hub login` can use `agentbox mcp` instead, with no sign-in.
        </div>
      </Card>

      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load MCP clients.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !grants ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          <SectionLabel
            right={
              <span className="font-mono text-[11px] tracking-normal text-[var(--faint)]">
                {active.length}
              </span>
            }
          >
            Connected
          </SectionLabel>
          {active.length === 0 ? (
            <EmptyBox>
              <div>No MCP client is connected.</div>
            </EmptyBox>
          ) : (
            <GrantList grants={active} me={me} onRevoke={(g) => setRevoking(g)} busy={busy} />
          )}
          {revoked.length > 0 ? (
            <>
              <SectionLabel>Revoked</SectionLabel>
              <GrantList grants={revoked} me={me} busy={busy} />
            </>
          ) : null}
        </>
      )}

      {revoking ? (
        <Dialog onClose={busy ? () => {} : () => setRevoking(null)}>
          <DialogHeader>
            <DialogIcon>
              <Icons.key />
            </DialogIcon>
            <div>
              <DialogTitle>Revoke {revoking.clientName}?</DialogTitle>
              <DialogDescription>
                {revoking.redirectHost} · connected <Ago ms={Date.parse(revoking.createdAt)} />
              </DialogDescription>
            </div>
          </DialogHeader>
          <DialogBody className="text-[13px] text-muted-foreground">
            Its next call to this hub is refused, and it cannot refresh its sign-in. To use it
            again, connect it again.
            {actionError ? (
              <div className="mt-2 font-mono text-xs text-red-400">{actionError}</div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setRevoking(null);
                setActionError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void revoke(revoking)}
            >
              {busy ? 'Revoking…' : 'Revoke'}
            </Button>
          </DialogFooter>
        </Dialog>
      ) : null}
    </div>
  );
}

function GrantList({
  grants,
  me,
  busy,
  onRevoke,
}: {
  grants: McpClientGrant[];
  me: string | null;
  busy: boolean;
  onRevoke?: (g: McpClientGrant) => void;
}) {
  return (
    <Card className="divide-y divide-border/60 overflow-hidden">
      {grants.map((g) => (
        <div key={g.id} className="flex items-center gap-4 p-4 px-5 max-sm:flex-wrap">
          <Icons.key className="size-4 flex-none text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-medium">{g.clientName}</div>
            <div className="truncate font-mono text-[11px] text-[var(--faint)]" title={g.clientId}>
              returns to {g.redirectHost} · connected <Ago ms={Date.parse(g.createdAt)} />
            </div>
          </div>
          <div className="flex w-44 flex-wrap gap-1 max-sm:w-auto">
            {g.scopes.map((s) => (
              <Badge key={s} className="px-1.5 py-0 text-[10px] normal-case">
                {SCOPE_LABEL[s] ?? s}
              </Badge>
            ))}
          </div>
          <div className="w-28 truncate text-[12px] text-muted-foreground" title={g.userId ?? ''}>
            {!g.userId ? 'this hub' : g.userId === me ? 'you' : (g.user?.name ?? 'removed user')}
          </div>
          <div className="w-32 text-right text-[12px] text-muted-foreground">
            {g.revokedAt ? (
              <Badge className="px-1.5 py-0 text-[10px] normal-case">
                revoked <Ago ms={Date.parse(g.revokedAt)} />
              </Badge>
            ) : g.lastUsedAt ? (
              <>
                used <Ago ms={Date.parse(g.lastUsedAt)} />
              </>
            ) : (
              'never used'
            )}
          </div>
          {onRevoke ? (
            <Button size="sm" variant="destructive" disabled={busy} onClick={() => onRevoke(g)}>
              Revoke
            </Button>
          ) : null}
        </div>
      ))}
    </Card>
  );
}
