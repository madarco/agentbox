'use client';

// Settings > MCP servers (docs/mcp-servers-plan.md, "Web: Settings > MCP
// servers"). PURE REST CLIENT over /api/v1: the library (`/mcp/servers`) next to
// one machine's agent configs (`/mcp/machines/{id}/compare`), Pull to Hub and
// Send to <machine> run on that machine by its relay, Add server, and a drawer
// per server. No secret value is ever read here: secrets come back as names
// with set / missing, the comparison as statuses.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { EmptyBox } from '@/components/empty-box';
import { DeniedNote, useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';
import {
  errText,
  type McpCompareRowView,
  type McpCompareView,
  type McpInstallTargetView,
  type McpListingView,
  type McpServerRecordView,
} from './api';
import { AddServerDialog } from './add-server-dialog';
import {
  authLabel,
  defaultTargets,
  mcpSyncPlan,
  pullLine,
  rowAction,
  sendFailed,
  sendLine,
  serverTarget,
  statusLabel,
} from './mcp-sync';
import { MCP_COUNT_EVENT } from './api';
import { McpRequests } from './requests';
import { SendDialog } from './send-dialog';
import { ServerDrawer } from './server-drawer';

interface Machine {
  id: string;
  label: string;
  self: boolean;
  online: boolean;
}

type Modal =
  | { kind: 'add' }
  | { kind: 'send'; names: string[]; targets: McpInstallTargetView[]; replace: boolean }
  | null;

interface Row {
  name: string;
  rec?: McpServerRecordView;
  cmp?: McpCompareRowView;
}

const PLACEMENT_LABEL = { box: 'Box', hub: 'Hub', pc: 'PC' } as const;

export default function McpPage() {
  const denied = useDenied('manageMcp');
  const machinesDenied = useDenied('actOnMachines');
  const [listing, setListing] = useState<McpListingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [open, setOpen] = useState<string | null>(null);
  // `?server=<name>` (the tray's "MCP needs login" rows) opens that drawer.
  useEffect(() => {
    const name = new URLSearchParams(window.location.search).get('server');
    if (name) setOpen(name);
  }, []);

  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [machineId, setMachineId] = useState<string | null>(null);
  const [compare, setCompare] = useState<McpCompareView | null>(null);
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState('');
  const [placement, setPlacement] = useState('');

  const compareSeq = useRef(0);
  const loadCompare = useCallback(async (id: string | null) => {
    const seq = ++compareSeq.current;
    if (!id) {
      setCompare(null);
      return;
    }
    let next: McpCompareView;
    try {
      next = await hubRpc.mcp.machineCompare({ id });
    } catch (err) {
      next = {
        machine: { id, label: id, self: false, online: false },
        error: errText(err),
        rows: [],
        outOfSync: 0,
        skipped: [],
      };
    }
    if (seq !== compareSeq.current) return;
    setCompare(next);
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await hubRpc.mcp.list();
      setListing(next);
      setError(null);
      // The sidebar's count reads the library on its own: tell it the size.
      window.dispatchEvent(new CustomEvent(MCP_COUNT_EVENT, { detail: next.servers.length }));
    } catch (err) {
      setError(errText(err));
    }
    await loadCompare(machineId);
  }, [loadCompare, machineId]);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (machinesDenied) {
      setMachines([]);
      return;
    }
    void hubRpc.skills
      .machines()
      .then((r) => {
        setMachines(r.machines);
        setMachineId((cur) => cur ?? r.defaultId);
      })
      .catch(() => setMachines([]));
  }, [machinesDenied]);

  const run = async (key: string, fn: () => Promise<{ text: string; bad?: boolean } | null>) => {
    setBusy(key);
    setNotice(null);
    try {
      const n = await fn();
      if (n) setNotice(n);
      await loadRef.current();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  const current = compare && compare.machine.id === machineId ? compare : null;
  const machine = current?.machine ?? machines?.find((m) => m.id === machineId) ?? null;
  const machineLabel = machine?.label ?? 'this machine';
  const pcOnline = Boolean(machine?.online) && current !== null && !current.error;

  const waiting = () => {
    if (machine && !machine.self) {
      setNotice({
        text: `Waiting for confirm on ${machineLabel} (also in Approvals). An unanswered confirm counts as a no after two minutes.`,
      });
    }
  };

  const pull = (names: string[]) =>
    run(`pull:${names.length === 1 ? names[0]! : '*'}`, async () => {
      if (!machineId) return null;
      waiting();
      const r = await hubRpc.mcp.machinePull({ id: machineId, names });
      return {
        text: r.results.map(pullLine).join(' · '),
        bad: r.results.some((x) => x.status === 'failed'),
      };
    });

  const send = (names: string[], targets: McpInstallTargetView[], overwrite: boolean) =>
    run(`send:${names.length === 1 ? names[0]! : '*'}`, async () => {
      if (!machineId) return null;
      waiting();
      const r = await hubRpc.mcp.machineSend({
        id: machineId,
        names,
        targets,
        ...(overwrite ? { overwrite: true } : {}),
      });
      return {
        text: r.results.map((x) => sendLine(x, machineLabel)).join(' · '),
        bad: r.results.some(sendFailed),
      };
    });

  const pullOne = (row: McpCompareRowView) => {
    if (
      row.status === 'differs' &&
      !window.confirm(
        `Replace the Hub's ${row.name} with the one on ${machineLabel}? Its placement, tool policy and on/off stay as set on the Hub.`,
      )
    ) {
      return;
    }
    void pull([row.name]);
  };

  const sendOne = (row: McpCompareRowView) =>
    setModal({
      kind: 'send',
      names: [row.name],
      targets: defaultTargets(row.agents),
      replace: row.status === 'differs' || Boolean(row.pcUnreadable),
    });

  const byName = useMemo(
    () => new Map((listing?.servers ?? []).map((s) => [s.def.name, s] as const)),
    [listing],
  );

  const syncAll = () => {
    if (!current) return;
    const missing = new Set(
      (listing?.servers ?? []).filter((s) => authLabel(s) === 'Key missing').map((s) => s.def.name),
    );
    const plan = mcpSyncPlan(current.rows, missing);
    if (plan.pull.length + plan.send.length === 0) {
      setNotice({
        text: `Nothing to sync automatically: ${plan.skipped.map((x) => `${x.name} (${x.reason})`).join(', ')}`,
        bad: true,
      });
      return;
    }
    const parts = [
      plan.pull.length ? `pull ${plan.pull.join(', ')} to the Hub` : '',
      plan.send.length
        ? `send ${plan.send.map((s) => `${s.name} (${s.targets.join(', ')})`).join(', ')} to ${machineLabel}`
        : '',
      plan.skipped.length
        ? `and leave ${plan.skipped.map((x) => `${x.name} (${x.reason})`).join(', ')}`
        : '',
    ].filter(Boolean);
    if (!window.confirm(`Sync all: ${parts.join(' ')}?`)) return;
    void run('sync-all', async () => {
      if (!machineId) return null;
      waiting();
      const lines: string[] = [];
      let bad = false;
      if (plan.pull.length) {
        const r = await hubRpc.mcp.machinePull({ id: machineId, names: plan.pull });
        lines.push(...r.results.map(pullLine));
        bad ||= r.results.some((x) => x.status === 'failed');
      }
      for (const s of plan.send) {
        const r = await hubRpc.mcp.machineSend({
          id: machineId,
          names: [s.name],
          targets: s.targets,
        });
        lines.push(...r.results.map((x) => sendLine(x, machineLabel)));
        bad ||= r.results.some(sendFailed);
      }
      return { text: lines.join(' · '), bad };
    });
  };

  const rows = useMemo(() => {
    const out: Row[] = (listing?.servers ?? []).map((rec) => {
      const cmp = current?.rows.find((r) => r.name === rec.def.name);
      return { name: rec.def.name, rec, ...(cmp ? { cmp } : {}) };
    });
    for (const r of current?.rows ?? []) {
      if (!byName.has(r.name)) out.push({ name: r.name, cmp: r });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }, [listing, current, byName]);
  const agentsOf = (r: Row): string[] => r.cmp?.agents ?? r.rec?.def.agents ?? [];
  const placementOf = (r: Row): string => r.rec?.def.placement ?? r.cmp?.pc?.placement ?? 'box';
  const agents = useMemo(() => [...new Set(rows.flatMap(agentsOf))].sort(), [rows]);
  const q = query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      (!agent || agentsOf(r).includes(agent)) &&
      (!placement || placementOf(r) === placement) &&
      (!q ||
        r.name.includes(q) ||
        (r.rec?.def.url ?? r.rec?.def.command ?? r.cmp?.pc?.target ?? '')
          .toLowerCase()
          .includes(q)),
  );
  const outOfSync = current && !current.error ? current.outOfSync : 0;
  const openRec = open ? byName.get(open) : undefined;

  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pb-16 pt-8 max-sm:px-4">
      <div className="flex items-start gap-4 max-md:flex-col">
        <div className="min-w-0">
          <h1 className="text-[25px] font-semibold leading-tight tracking-[-0.025em]">
            MCP servers
          </h1>
          <div className="mt-1.5 text-sm text-muted-foreground">
            The MCP servers boxes on this hub get, next to the ones in one of your machines&apos;
            agent configs. A box receives a server&apos;s key only in Box placement; in Hub or PC
            placement the key stays out of the box.
          </div>
          <DeniedNote permission="manageMcp" className="mt-2" />
        </div>
        {denied ? null : (
          <div className="ml-auto flex flex-none gap-2 max-md:ml-0">
            <Button onClick={() => setModal({ kind: 'add' })}>
              <Icons.plus /> Add server
            </Button>
          </div>
        )}
      </div>

      <McpRequests />

      {error ? (
        <div className="mt-6">
          <EmptyBox>
            <div>Couldn’t load the MCP library.</div>
            <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
          </EmptyBox>
        </div>
      ) : !listing ? (
        <div className="mt-8 text-sm text-muted-foreground">Loading…</div>
      ) : (
        <>
          {notice ? (
            <div
              className={`mt-4 font-mono text-xs ${notice.bad ? 'text-red-400' : 'text-[var(--green-ink)]'}`}
            >
              {notice.text}
            </div>
          ) : null}
          <div className="mt-6 flex flex-wrap items-center gap-2">
            {machinesDenied ? (
              <span className="text-[12.5px] text-muted-foreground">
                {machinesDenied} to compare with a machine.
              </span>
            ) : (
              <Select
                aria-label="Machine"
                title="The machine whose agent configs the library is compared with"
                value={machineId ?? ''}
                disabled={!machines || machines.length === 0 || busy !== null}
                onChange={(e) => {
                  setMachineId(e.target.value || null);
                  setNotice(null);
                }}
                wrapperClassName="min-w-[200px]"
              >
                {!machines || machines.length === 0 ? (
                  <option value="">No machine to compare with</option>
                ) : (
                  machines.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                      {m.self ? ' (this hub)' : m.online ? '' : ' (offline)'}
                    </option>
                  ))
                )}
              </Select>
            )}
            <Select
              aria-label="Agent"
              value={agent}
              onChange={(e) => setAgent(e.target.value)}
              wrapperClassName="min-w-[140px]"
            >
              <option value="">All agents</option>
              {agents.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </Select>
            <Select
              aria-label="Placement"
              value={placement}
              onChange={(e) => setPlacement(e.target.value)}
              wrapperClassName="min-w-[140px]"
            >
              <option value="">All placements</option>
              <option value="box">Box</option>
              <option value="hub">Hub</option>
              <option value="pc">PC</option>
            </Select>
            <div className="relative min-w-[200px] flex-1">
              <Icons.search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search MCP servers"
                placeholder="Search servers"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-8"
              />
            </div>
            <span className="font-mono text-[11px] text-[var(--faint)]">
              {listing.servers.length} on Hub
            </span>
          </div>

          {machine && !current ? (
            <div className="mt-3 rounded-lg border border-border bg-card px-3 py-2 text-[12.5px] text-muted-foreground">
              Checking {machineLabel}’s MCP servers…
            </div>
          ) : machine && !pcOnline ? (
            <div className="mt-3 flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-[12.5px] text-muted-foreground">
              <Icons.warn className="size-4 flex-none" />
              <span>
                {machine.online
                  ? `Couldn’t read ${machineLabel}’s MCP servers`
                  : `${machineLabel} offline`}
                {current?.error ? ` — ${current.error}` : ''}. Pull and Send are off until it
                answers.
              </span>
            </div>
          ) : outOfSync > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--amber-line)] bg-[var(--amber-soft)] px-3 py-2">
              <Icons.warn className="size-4 flex-none text-[var(--amber)]" />
              <span className="text-[13px] font-medium">
                {outOfSync} MCP server{outOfSync === 1 ? '' : 's'} not in sync with the Hub
              </span>
              <span className="text-[12.5px] text-muted-foreground">on {machineLabel}</span>
              {machinesDenied ? null : (
                <Button size="sm" className="ml-auto" disabled={busy !== null} onClick={syncAll}>
                  {busy === 'sync-all' ? 'Syncing…' : 'Sync all'}
                </Button>
              )}
            </div>
          ) : null}

          {rows.length === 0 ? (
            <div className="mt-4">
              <EmptyBox>
                <div>
                  {listing.seeded
                    ? 'The library is empty.'
                    : 'No MCP servers yet. The first PC that creates a box against this hub seeds it.'}
                </div>
                <div className="mt-1.5 font-mono text-xs text-muted-foreground">
                  Add one above, or upload from a PC with{' '}
                  <span className="text-secondary-foreground">agentbox mcp</span>
                </div>
              </EmptyBox>
            </div>
          ) : (
            <Card className="mt-4 overflow-hidden">
              <div className="grid grid-cols-[minmax(0,1fr)_110px_120px_110px_170px_150px] gap-3 border-b border-border/60 px-5 py-2 font-mono text-[10.5px] uppercase tracking-[0.06em] text-[var(--faint)] max-lg:hidden">
                <span>Server</span>
                <span>Placement</span>
                <span>Agents</span>
                <span>Auth</span>
                <span>Status</span>
                <span className="text-right">Action</span>
              </div>
              <div className="divide-y divide-border/60">
                {visible.length === 0 ? (
                  <div className="px-5 py-6 text-sm text-muted-foreground">
                    No server matches the filter.
                  </div>
                ) : (
                  visible.map((r) => (
                    <ServerRow
                      key={r.name}
                      row={r}
                      agents={agentsOf(r)}
                      machine={machineLabel}
                      pcOnline={pcOnline && !machinesDenied}
                      comparing={Boolean(machine) && !current && !machinesDenied}
                      busy={busy}
                      readOnly={Boolean(denied)}
                      onOpen={() => r.rec && setOpen(r.name)}
                      onPull={() => r.cmp && pullOne(r.cmp)}
                      onSend={() => r.cmp && sendOne(r.cmp)}
                    />
                  ))
                )}
              </div>
            </Card>
          )}
          {current && current.skipped.length > 0 ? (
            <details className="mt-3 text-xs text-muted-foreground">
              <summary className="cursor-pointer">
                {current.skipped.length} entr{current.skipped.length === 1 ? 'y' : 'ies'} on{' '}
                {machineLabel} can’t be pulled as written
              </summary>
              <ul className="mt-1.5 grid gap-1 pl-4">
                {current.skipped.map((s, i) => (
                  <li key={i}>
                    <span className="font-mono">{s.name}</span> ({s.file}): {s.reason}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}

      {modal?.kind === 'add' ? (
        <AddServerDialog
          existing={new Set(byName.keys())}
          onClose={() => setModal(null)}
          onSaved={(name) => {
            setNotice({ text: `Added ${name}. Bound boxes get it at their next sync.` });
            void load();
          }}
        />
      ) : null}
      {modal?.kind === 'send' ? (
        <SendDialog
          names={modal.names}
          machine={machineLabel}
          self={Boolean(machine?.self)}
          initial={modal.targets}
          replace={modal.replace}
          onClose={() => setModal(null)}
          onSend={(targets) => {
            setModal(null);
            void send(modal.names, targets, modal.replace);
          }}
        />
      ) : null}
      {openRec ? (
        <ServerDrawer
          rec={openRec}
          compare={current}
          readOnly={Boolean(denied)}
          onChanged={() => void load()}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}

function statusTone(status: McpCompareRowView['status'] | undefined): string {
  if (status === 'same') return 'text-[var(--green-ink)]';
  if (status === 'differs' || status === 'local-only' || status === 'hub-only')
    return 'text-[var(--amber)]';
  return 'text-muted-foreground';
}

function authTone(label: string): string {
  if (label === 'Key set' || label === 'Connected') return 'text-[var(--green-ink)]';
  if (label === 'Key missing' || label === 'Login needed' || label === 'Expired')
    return 'text-[var(--amber)]';
  return 'text-muted-foreground';
}

function ServerRow({
  row,
  agents,
  machine,
  pcOnline,
  comparing,
  busy,
  readOnly,
  onOpen,
  onPull,
  onSend,
}: {
  row: Row;
  agents: string[];
  machine: string;
  pcOnline: boolean;
  comparing: boolean;
  busy: string | null;
  readOnly: boolean;
  onOpen: () => void;
  onPull: () => void;
  onSend: () => void;
}) {
  const { rec, cmp } = row;
  const def = rec?.def;
  const transport = def?.transport ?? cmp?.pc?.transport ?? 'stdio';
  const target =
    def !== undefined
      ? def.transport === 'stdio'
        ? [def.command ?? '', ...(def.args ?? [])].join(' ')
        : (def.url ?? '')
      : (cmp?.pc?.target ?? '');
  const placement = (def?.placement ?? cmp?.pc?.placement ?? 'box') as keyof typeof PLACEMENT_LABEL;
  const pcLabel =
    placement === 'pc' ? (rec?.pcHost?.label ?? (def?.pcHostId ? def.pcHostId : 'origin')) : '';
  const pcOffline = placement === 'pc' && rec?.pcHost !== undefined && !rec.pcHost.online;
  const auth = authLabel(rec);
  const action = rowAction(cmp, rec, pcOnline);
  const status = rec || cmp ? statusLabel(cmp, machine, pcOnline || !comparing) : '';
  const moving = busy === `pull:${row.name}` || busy === `send:${row.name}`;
  return (
    <div
      className={`grid grid-cols-[minmax(0,1fr)_110px_120px_110px_170px_150px] items-center gap-3 px-5 py-2.5 max-lg:grid-cols-1 max-lg:gap-1 ${rec ? 'cursor-pointer hover:bg-secondary/40' : ''}`}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        onOpen();
      }}
    >
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13.5px] font-medium">{row.name}</span>
          {def?.enabled === false ? <Badge variant="outline">off</Badge> : null}
        </div>
        <div className="truncate font-mono text-[11px] text-muted-foreground">
          {serverTarget(transport, target)}
        </div>
      </div>
      <div>
        <span
          className={`inline-flex rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] ${pcOffline ? 'text-muted-foreground' : ''}`}
          title={pcOffline ? `${pcLabel} offline` : undefined}
        >
          {PLACEMENT_LABEL[placement]}
          {placement === 'pc' ? ` ${pcLabel}` : ''}
        </span>
        {pcOffline ? (
          <div className="mt-0.5 text-[11px] text-muted-foreground">{pcLabel} offline</div>
        ) : null}
      </div>
      <div className="truncate text-xs text-muted-foreground">{agents.join(', ')}</div>
      <div className={`text-xs ${authTone(auth)}`}>
        {auth || (rec ? '' : cmp?.pc?.secretKeys.length ? 'key on PC' : '')}
      </div>
      <div className={`text-xs ${statusTone(cmp?.status)}`}>{comparing ? 'checking…' : status}</div>
      <div className="flex justify-end gap-1.5">
        {readOnly ? null : action === 'pull' ? (
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onPull}>
            {moving ? 'Pulling…' : 'Pull to Hub'}
          </Button>
        ) : action === 'send' ? (
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onSend}>
            {moving
              ? 'Sending…'
              : cmp?.pcUnreadable
                ? `Replace on ${machine}`
                : `Send to ${machine}`}
          </Button>
        ) : action === 'connect' ? (
          <Button size="sm" onClick={onOpen}>
            Connect
          </Button>
        ) : action === 'set-key' ? (
          <Button size="sm" onClick={onOpen}>
            Set key
          </Button>
        ) : null}
        {!readOnly && cmp?.status === 'differs' && pcOnline && action !== 'pull' ? (
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onPull}>
            Pull
          </Button>
        ) : null}
        {!readOnly && cmp?.status === 'differs' && pcOnline ? (
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onSend}>
            Send
          </Button>
        ) : null}
      </div>
    </div>
  );
}
