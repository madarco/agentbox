'use client';

// The MCP servers projects asked for (docs/mcp-servers-plan.md, Phase 4),
// above the Settings > MCP servers table: each pending request with the
// approval buttons. A yes stores the server and binds it to the project; a
// deny is remembered until the request changes; "Not now" leaves it pending.
// Self-contained against the API: it loads its own list and refreshes it.
import { useCallback, useEffect, useState, useTransition } from 'react';
import type { McpRequestView } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

const REFRESH_MS = 15_000;

export function McpRequests() {
  const [requests, setRequests] = useState<McpRequestView[] | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, startTransition] = useTransition();
  const denied = useDenied('answerApprovals');

  const load = useCallback(async () => {
    try {
      setRequests((await hubRpc.mcp.requests({})).requests);
    } catch {
      setRequests((prev) => prev ?? []);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  const answer = (r: McpRequestView, approve: boolean, remember = true) => {
    startTransition(async () => {
      try {
        const res = await hubRpc.mcp.requestAnswer({
          params: { id: r.id },
          body: { approve, ...(remember ? {} : { remember: false }) },
        });
        if (approve && res.missingSecrets.length > 0) {
          setNotes((n) => ({
            ...n,
            [r.name]: `${r.name} is bound to ${r.projectLabel ?? r.project}. Set its keys in the server's Secrets: ${res.missingSecrets.join(', ')}.`,
          }));
        }
      } catch (e) {
        window.alert(`Failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      await load();
    });
  };

  const noteList = Object.values(notes);
  if (!requests || (requests.length === 0 && noteList.length === 0)) return null;

  return (
    <section className="mb-5 rounded-lg border border-[var(--amber-line)] bg-[var(--amber-soft)] p-3">
      <h2 className="mb-2 text-[13px] font-semibold">
        {requests.length > 0
          ? `${String(requests.length)} MCP server request${requests.length === 1 ? '' : 's'} from projects`
          : 'MCP server requests'}
      </h2>
      <ul className="flex flex-col gap-2">
        {requests.map((r) => (
          <li
            key={r.id}
            className="flex flex-wrap items-start justify-between gap-3 rounded-md border bg-background px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="text-[13px]">
                <span className="font-medium">{r.projectLabel ?? r.project}</span> asks for{' '}
                <span className="font-mono">{r.name}</span>
                {r.changed ? (
                  <span className="ml-2 text-[11.5px] text-muted-foreground">changed</span>
                ) : null}
              </div>
              <div className="truncate font-mono text-[12px] text-muted-foreground">
                {r.summary}
              </div>
              <div className="text-[11.5px] text-muted-foreground">
                {r.project} · from {r.origin}
                {r.secretKeys.length > 0 ? ` · keys to set after: ${r.secretKeys.join(', ')}` : ''}
              </div>
              {r.conflict ? (
                <div className="text-[11.5px] text-[var(--red)]">
                  A yes is refused: {r.conflict}
                </div>
              ) : null}
            </div>
            {denied ? (
              <span className="text-[12px] text-muted-foreground">{denied} to answer</span>
            ) : (
              <div className="flex justify-end gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => answer(r, false, false)}
                >
                  <Icons.clock />
                  Not now
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  className="hover:border-[var(--red-line)] hover:bg-[var(--red-soft)] hover:text-[var(--red)]"
                  onClick={() => answer(r, false)}
                >
                  <Icons.x />
                  Deny
                </Button>
                <Button
                  size="sm"
                  disabled={busy || r.conflict !== undefined}
                  onClick={() => answer(r, true)}
                >
                  <Icons.check />
                  Approve
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {noteList.map((n) => (
        <p key={n} className="mt-2 text-[12px] text-muted-foreground">
          {n}
        </p>
      ))}
    </section>
  );
}

export default McpRequests;
