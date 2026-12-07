'use client';

// A box's library MCP servers (docs/mcp-servers-plan.md, Phase 5): what the box
// holds against what its bindings give it now, the box's last call to each,
// "Sync now", and a per-box on/off/inherit (a box-scope MCP binding, which
// outranks the project, workspace and global ones and the create flags).
// Calls boxes.mcp.* and skills.putBindings with kind=mcp.

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { BoxMcpStateView, BoxMcpStatusView } from '@agentbox/hub-api';
import { Ago } from '@/components/ago';
import { Icons } from '@/components/icons';
import { SectionLabel } from '@/components/section-label';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

type Choice = 'inherit' | 'include' | 'exclude';

const PLACEMENT_LABEL: Record<BoxMcpStateView['placement'], string> = {
  box: 'Box',
  hub: 'Hub',
  pc: 'PC',
};

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function McpPanel({ id, running }: { id: string; running: boolean }) {
  // A synthetic `job:` row (a create in flight or failed) has no servers and
  // is not a binding scope.
  if (id.startsWith('job:')) return null;
  return <BoxMcp id={id} running={running} />;
}

/** The row's state, in words: what the next sync does to it, or what it is. */
function stateText(s: BoxMcpStateView): string {
  if (s.held && !s.wanted)
    return s.current ? 'removed at next sync' : 'deleted · removed at next sync';
  if (!s.held && s.wanted) return 'added at next sync';
  if (s.behind) return 'changed · updated at next sync';
  if (s.held) return 'in box';
  return s.enabled ? 'not in box' : 'off in the library';
}

function LastCall({ call }: { call: NonNullable<BoxMcpStateView['lastCall']> }) {
  const refused = call.decision === 'denied' || call.decision === 'refused';
  return (
    <span
      className={cn(
        'font-mono text-[11px]',
        refused ? 'text-[var(--amber)]' : 'text-[var(--faint)]',
      )}
      title={call.error ?? `${call.decision}, ${String(call.durationMs)} ms`}
    >
      {call.tool} · {call.decision} · <Ago ms={Date.parse(call.at)} />
    </span>
  );
}

function BoxMcp({ id, running }: { id: string; running: boolean }) {
  const [data, setData] = useState<BoxMcpStatusView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const denied = useDenied('manageSkills');

  const load = useCallback(async () => {
    try {
      setData(await hubRpc.boxes.mcp.status({ params: { id } }));
      setError(null);
    } catch (err) {
      setError(errText(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const sync = async () => {
    setBusy('sync');
    setNotice(null);
    try {
      const r = await hubRpc.boxes.mcp.sync({ params: { id } });
      setNotice({
        text:
          r.status === 'synced'
            ? `Synced${r.detail ? `: ${r.detail}` : ''}.`
            : r.status === 'not-running'
              ? 'The box is not running; it syncs when it is started or resumed.'
              : `Sync failed: ${r.detail ?? ''}`,
        bad: r.status === 'failed',
      });
      await load();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  const bind = async (name: string, choice: Choice) => {
    setBusy(`bind:${name}`);
    setNotice(null);
    try {
      await hubRpc.skills.putBindings({
        query: { kind: 'mcp', scope: 'box', scopeId: id },
        body: { bindings: { [name]: choice === 'inherit' ? null : choice } },
      });
      setNotice({
        text: `Saved. ${running ? 'Sync now to apply it to the running box.' : 'The box applies it when it starts.'}`,
      });
      await load();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  // A hub with custody off (or an older hub) has no MCP library: hide the section.
  if (error && !data) {
    if (/custody is not enabled|not found|404/i.test(error)) return null;
    return (
      <>
        <SectionLabel>MCP servers</SectionLabel>
        <div className="font-mono text-xs text-red-400">{error}</div>
      </>
    );
  }
  if (!data) return null;
  if (!data.library && data.servers.length === 0) return null;

  const held = data.servers.filter((s) => s.held).length;
  const behind = data.servers.filter((s) => s.behind).length;

  return (
    <>
      <SectionLabel
        right={
          <span className="font-mono text-[11px] tracking-normal text-[var(--faint)]">
            {held} in box
            {behind > 0 ? <span className="text-[var(--amber)]"> · {behind} behind</span> : null}
          </span>
        }
      >
        MCP servers
      </SectionLabel>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 border-b border-border/60 px-4 py-2.5">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">
            {data.recordedAt
              ? 'Library servers this box was served. On/off here overrides the project, workspace and global choices.'
              : 'This box has not read its MCP servers from this hub yet.'}{' '}
            <Link href="/settings/mcp" className="text-primary hover:underline">
              Library
            </Link>
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy !== null || !running}
            onClick={() => void sync()}
            title={
              running
                ? 'Run agentbox-ctl mcp sync in the box: running agents refresh their tool lists'
                : 'The box syncs when it is started or resumed'
            }
          >
            <Icons.refresh /> {busy === 'sync' ? 'Syncing…' : 'Sync now'}
          </Button>
        </div>
        {notice ? (
          <div
            className={cn(
              'border-b border-border/60 px-4 py-2 font-mono text-xs',
              notice.bad ? 'text-red-400' : 'text-[var(--green-ink)]',
            )}
          >
            {notice.text}
          </div>
        ) : null}
        <div className="divide-y divide-border/60">
          {data.servers.length === 0 ? (
            <div className="px-4 py-3 text-xs text-muted-foreground">The library is empty.</div>
          ) : (
            data.servers.map((s) => {
              const choice: Choice = s.binding ?? 'inherit';
              return (
                <div
                  key={s.name}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
                >
                  <span
                    className={cn(
                      'badge-dot',
                      s.behind ? 'bg-[var(--amber)]' : s.held ? 'bg-[var(--green)]' : 'bg-border',
                    )}
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-secondary-foreground">
                    {s.name}
                  </span>
                  <span
                    className="rounded border border-border px-1.5 py-px font-mono text-[10px] uppercase tracking-wide text-muted-foreground"
                    title={
                      s.placement === 'box'
                        ? 'Runs in the box, with its key there'
                        : s.placement === 'hub'
                          ? 'Called by the hub with the real credentials; the box holds none'
                          : 'Runs on a PC; the box holds no credential'
                    }
                  >
                    {PLACEMENT_LABEL[s.placement]}
                  </span>
                  {s.lastCall ? <LastCall call={s.lastCall} /> : null}
                  <span
                    className={cn(
                      'font-mono text-[11px]',
                      s.behind ? 'text-[var(--amber)]' : 'text-[var(--faint)]',
                    )}
                  >
                    {stateText(s)}
                  </span>
                  {s.current !== undefined ? (
                    <Select
                      aria-label={`${s.name} in this box`}
                      value={choice}
                      disabled={busy !== null || Boolean(denied)}
                      title={denied ? `${denied} to change this` : undefined}
                      onChange={(e) => void bind(s.name, e.target.value as Choice)}
                      size="sm"
                      className="bg-card text-secondary-foreground"
                    >
                      <option value="inherit">inherit</option>
                      <option value="include">on</option>
                      <option value="exclude">off</option>
                    </Select>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      </Card>
    </>
  );
}
