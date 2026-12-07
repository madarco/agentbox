'use client';

// One MCP server's detail, opened from its row (or `?server=<name>`): placement,
// secrets (names and set / missing only; a value is typed, never shown), the hub
// login, the tool policy, where it applies, recent calls, and for a `pc` server
// its PC and grant. A pure /api/v1 client.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Ago } from '@/components/ago';
import { Icons } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { useStore } from '@/lib/boxes/store';
import { hubRpc } from '@/lib/orpc-client';
import {
  errText,
  PLACEMENT_HELP,
  type McpCallRecordView,
  type McpCompareView,
  type McpLiveToolView,
  type McpPlacement,
  type McpServerRecordView,
} from './api';
import { Drawer, DrawerSection } from './drawer';
import { authLabel, policyOf, serverTarget, type Decision } from './mcp-sync';

type BindingMode = 'include' | 'exclude';
interface BindingsDoc {
  global?: Record<string, BindingMode>;
  workspace?: Record<string, Record<string, BindingMode>>;
  project?: Record<string, Record<string, BindingMode>>;
  box?: Record<string, Record<string, BindingMode>>;
}

function Notice({ text, bad }: { text: string; bad?: boolean }) {
  return (
    <div className={`mt-2 font-mono text-xs ${bad ? 'text-red-400' : 'text-[var(--green-ink)]'}`}>
      {text}
    </div>
  );
}

export function ServerDrawer({
  rec,
  compare,
  readOnly,
  onChanged,
  onClose,
}: {
  rec: McpServerRecordView;
  /** The page's comparison, for a pc server's grant on that machine. */
  compare: McpCompareView | null;
  readOnly: boolean;
  onChanged: () => void;
  onClose: () => void;
}) {
  const { def } = rec;
  const name = def.name;
  const target =
    def.transport === 'stdio'
      ? [def.command ?? '', ...(def.args ?? [])].join(' ')
      : (def.url ?? '');
  return (
    <Drawer
      title={
        <span className="flex items-center gap-2">
          {name}
          {def.enabled === false ? <Badge variant="outline">off</Badge> : null}
        </span>
      }
      subtitle={serverTarget(def.transport, target)}
      onClose={onClose}
    >
      <PlacementSection rec={rec} readOnly={readOnly} onChanged={onChanged} onRemoved={onClose} />
      {def.placement === 'pc' ? <PcSection rec={rec} compare={compare} /> : null}
      <SecretsSection rec={rec} readOnly={readOnly} onChanged={onChanged} />
      {def.placement === 'hub' ? (
        <ConnectSection rec={rec} readOnly={readOnly} onChanged={onChanged} />
      ) : null}
      <ToolsSection rec={rec} readOnly={readOnly} onChanged={onChanged} />
      <BindingsSection name={name} readOnly={readOnly} />
      <ActivitySection name={name} placement={def.placement} />
    </Drawer>
  );
}

function PlacementSection({
  rec,
  readOnly,
  onChanged,
  onRemoved,
}: {
  rec: McpServerRecordView;
  readOnly: boolean;
  onChanged: () => void;
  onRemoved: () => void;
}) {
  const { def } = rec;
  const [devices, setDevices] = useState<{ id: string; label: string; online: boolean }[]>([]);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (def.placement !== 'pc') return;
    void hubRpc.skills
      .machines()
      .then((r) => setDevices(r.machines))
      .catch(() => setDevices([]));
  }, [def.placement]);

  const patch = async (body: Record<string, unknown>, done: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await hubRpc.mcp.patch({ params: { name: def.name }, body });
      setNotice({ text: done });
      onChanged();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (
      !window.confirm(
        `Remove ${def.name} from the hub? Its secrets, hub login and bindings go too; boxes drop it at their next sync. PCs keep their own configs.`,
      )
    ) {
      return;
    }
    setBusy(true);
    try {
      await hubRpc.mcp.remove({ name: def.name });
      onChanged();
      onRemoved();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
      setBusy(false);
    }
  };

  return (
    <DrawerSection title="Placement">
      <div className="flex flex-wrap items-center gap-2">
        <Select
          aria-label="Placement"
          size="sm"
          value={def.placement}
          disabled={readOnly || busy}
          onChange={(e) =>
            void patch(
              { placement: e.target.value, ...(e.target.value !== 'pc' ? { pcHostId: null } : {}) },
              `Placement is ${e.target.value} now; boxes pick it up at their next sync.`,
            )
          }
          wrapperClassName="w-[120px]"
        >
          <option value="box">Box</option>
          <option value="hub">Hub</option>
          <option value="pc">PC</option>
        </Select>
        {def.placement === 'pc' ? (
          <Select
            aria-label="PC"
            size="sm"
            value={def.pcHostId ?? ''}
            disabled={readOnly || busy}
            onChange={(e) =>
              void patch(
                { pcHostId: e.target.value || null },
                e.target.value ? 'Pinned to that PC.' : "Runs on each box's own PC.",
              )
            }
            wrapperClassName="min-w-[200px]"
          >
            <option value="">The box&apos;s own PC</option>
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
                {d.online ? '' : ' (offline)'}
              </option>
            ))}
            {def.pcHostId && !devices.some((d) => d.id === def.pcHostId) ? (
              <option value={def.pcHostId}>{rec.pcHost?.label ?? def.pcHostId} (unknown)</option>
            ) : null}
          </Select>
        ) : null}
        <label className="ml-1 flex cursor-pointer items-center gap-1.5 text-[13px]">
          <input
            type="checkbox"
            checked={def.enabled !== false}
            disabled={readOnly || busy}
            onChange={(e) =>
              void patch(
                { enabled: e.target.checked },
                e.target.checked ? 'On: bound boxes get it.' : 'Off: no box gets it.',
              )
            }
          />
          On
        </label>
        {readOnly ? null : (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto text-red-400"
            disabled={busy}
            onClick={() => void remove()}
          >
            <Icons.trash /> Remove
          </Button>
        )}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        {PLACEMENT_HELP[def.placement as McpPlacement]}
      </p>
      {notice ? <Notice {...notice} /> : null}
    </DrawerSection>
  );
}

function PcSection({ rec, compare }: { rec: McpServerRecordView; compare: McpCompareView | null }) {
  const { def, pcHost } = rec;
  const pinned = def.pcHostId;
  // The grant state is known for the machine the page compared with.
  const sameMachine = compare && (pinned ? compare.machine.id === pinned : true);
  const grant = sameMachine ? compare?.grants?.find((g) => g.name === def.name) : undefined;
  const command = `agentbox mcp grant ${def.name}`;
  return (
    <DrawerSection title="PC">
      <div className="text-[13px]">
        {pinned ? (
          <>
            Runs on <span className="font-medium">{pcHost?.label ?? pinned}</span>{' '}
            <span className={pcHost?.online ? 'text-[var(--green-ink)]' : 'text-muted-foreground'}>
              (
              {pcHost?.known === false
                ? 'not an enrolled PC'
                : pcHost?.online
                  ? 'online'
                  : 'offline'}
              )
            </span>
          </>
        ) : (
          'Runs on the PC each box was created from.'
        )}
      </div>
      <div className="mt-1.5 text-[13px]">
        {!sameMachine || !compare ? (
          <span className="text-muted-foreground">
            Select {pcHost?.label ?? 'that PC'} in the machine list to see its grant.
          </span>
        ) : compare.grantsError ? (
          <span className="text-red-400">
            {compare.machine.label}: {compare.grantsError}
          </span>
        ) : !grant ? (
          <span className="text-muted-foreground">
            {compare.machine.label} did not report its grants.
          </span>
        ) : grant.state === 'granted' ? (
          <span className="text-[var(--green-ink)]">Granted on {compare.machine.label}.</span>
        ) : grant.state === 'changed' ? (
          <span className="text-[var(--amber)]">
            Granted on {compare.machine.label} for an older definition (
            {grant.differences?.join(', ')}): grant it again.
          </span>
        ) : (
          <span className="text-[var(--amber)]">
            No global grant on {compare.machine.label} (a project grant is not visible here).
          </span>
        )}
      </div>
      <div className="mt-2 text-xs text-muted-foreground">
        Grant it on that PC, in the project&apos;s folder for that project&apos;s boxes, or for
        every project:
      </div>
      <code className="mt-1 block rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs">
        {command}
        <br />
        {command} --global
      </code>
    </DrawerSection>
  );
}

function SecretsSection({
  rec,
  readOnly,
  onChanged,
}: {
  rec: McpServerRecordView;
  readOnly: boolean;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const write = async (key: string, v: string | null) => {
    setBusy(true);
    setNotice(null);
    try {
      await hubRpc.mcp.putSecrets({ params: { name: rec.def.name }, body: { [key]: v } });
      setEditing(null);
      setValue('');
      setNotice({
        text:
          v === null
            ? `${key} removed.`
            : `${key} saved. Boxes pick it up at their next start of the server.`,
      });
      onChanged();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <DrawerSection title="Secrets">
      {rec.secrets.length === 0 ? (
        <div className="text-[13px] text-muted-foreground">
          {rec.def.placement === 'hub' ? 'None: it uses no key (or a hub login, below).' : 'None.'}
        </div>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border">
          {rec.secrets.map((s) => (
            <div key={s.key} className="px-3 py-2">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs">{s.key}</span>
                {s.set ? (
                  <span className="text-xs text-[var(--green-ink)]">set</span>
                ) : (
                  <span className="text-xs text-[var(--amber)]">missing</span>
                )}
                {s.updatedAt ? (
                  <span className="text-xs text-[var(--faint)]">
                    <Ago ms={Date.parse(s.updatedAt)} />
                  </span>
                ) : null}
                {readOnly ? null : (
                  <span className="ml-auto flex gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setEditing(s.key);
                        setValue('');
                      }}
                    >
                      {s.set ? 'Replace' : 'Set'}
                    </Button>
                    {s.set ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void write(s.key, null)}
                      >
                        Remove
                      </Button>
                    ) : null}
                  </span>
                )}
              </div>
              {editing === s.key ? (
                <form
                  className="mt-2 flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (value) void write(s.key, value);
                  }}
                >
                  <Input
                    aria-label={`New value for ${s.key}`}
                    type="password"
                    autoComplete="off"
                    autoFocus
                    className="font-mono text-xs"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                  />
                  <Button size="sm" type="submit" disabled={!value || busy}>
                    Save
                  </Button>
                  <Button size="sm" variant="ghost" type="button" onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                </form>
              ) : null}
            </div>
          ))}
        </div>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        Values are written here and never shown again.
        {rec.def.placement === 'pc'
          ? " A pc server takes its keys from that PC's environment, not these."
          : ''}
      </p>
      {notice ? <Notice {...notice} /> : null}
    </DrawerSection>
  );
}

function ConnectSection({
  rec,
  readOnly,
  onChanged,
}: {
  rec: McpServerRecordView;
  readOnly: boolean;
  onChanged: () => void;
}) {
  const name = rec.def.name;
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const auth = authLabel(rec);

  const connect = async () => {
    setBusy('connect');
    setNotice(null);
    try {
      const start = await hubRpc.mcp.oauthStart({ name });
      window.open(start.authorizeUrl, '_blank', 'noopener');
      setNotice({ text: 'Finish the login in the new tab; this updates when the hub gets it.' });
      const until = Date.parse(start.expiresAt) || Date.now() + 10 * 60_000;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 2000));
        const flow = await hubRpc.mcp.oauthFlow({ state: start.state });
        if (flow.status === 'connected') {
          setNotice({ text: 'Connected.' });
          onChanged();
          return;
        }
        if (flow.status !== 'waiting') {
          setNotice({
            text: `Login ${flow.status}${flow.error ? `: ${flow.error}` : ''}`,
            bad: true,
          });
          return;
        }
      }
      setNotice({ text: 'The login expired before it finished.', bad: true });
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setNotice(null);
    try {
      const r = await hubRpc.mcp.test({ name });
      setNotice(
        r.ok
          ? { text: `OK: ${String(r.toolCount ?? 0)} tools` }
          : { text: `Test failed: ${r.error ?? 'no reason given'}`, bad: true },
      );
      onChanged();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  const logout = async () => {
    setBusy('logout');
    try {
      await hubRpc.mcp.oauthLogout({ name });
      setNotice({ text: 'The hub login is gone.' });
      onChanged();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(null);
    }
  };

  return (
    <DrawerSection title="Hub login">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span>
          {rec.auth?.kind === 'oauth'
            ? `${auth}${rec.auth.connectedAt ? ' ' : ''}`
            : 'No login asked for yet (a server that wants one says so on Test).'}
          {rec.auth?.connectedAt ? <Ago ms={Date.parse(rec.auth.connectedAt)} /> : null}
        </span>
        {readOnly ? null : (
          <span className="ml-auto flex gap-1">
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void test()}
            >
              {busy === 'test' ? 'Testing…' : 'Test'}
            </Button>
            <Button size="sm" disabled={busy !== null} onClick={() => void connect()}>
              {busy === 'connect' ? 'Waiting…' : auth === 'Connected' ? 'Reconnect' : 'Connect'}
            </Button>
            {rec.auth?.state === 'connected' || rec.auth?.state === 'expired' ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void logout()}
              >
                Forget
              </Button>
            ) : null}
          </span>
        )}
      </div>
      {notice ? <Notice {...notice} /> : null}
    </DrawerSection>
  );
}

function ToolsSection({
  rec,
  readOnly,
  onChanged,
}: {
  rec: McpServerRecordView;
  readOnly: boolean;
  onChanged: () => void;
}) {
  const name = rec.def.name;
  const placement = rec.def.placement;
  const [tools, setTools] = useState<McpLiveToolView[] | null>(null);
  const [fetchedAt, setFetchedAt] = useState<string | undefined>();
  const [choices, setChoices] = useState<Record<string, Decision>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (live: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const r = await hubRpc.mcp.tools({ name, ...(live ? { live: '1' as const } : {}) });
        setTools(r.tools);
        setFetchedAt(r.fetchedAt);
        setChoices(Object.fromEntries(r.tools.map((t) => [t.name, t.policy.decision])));
      } catch (err) {
        setError(errText(err));
      } finally {
        setBusy(false);
      }
    },
    [name],
  );
  // A new login (or a lost one) changes what the hub can list.
  const authState = rec.auth?.state;
  useEffect(() => {
    if (placement === 'hub') void load(false);
  }, [placement, load, authState]);

  const dirty = useMemo(
    () => (tools ?? []).some((t) => choices[t.name] !== t.policy.decision),
    [tools, choices],
  );

  if (placement === 'box') {
    return (
      <DrawerSection title="Tools">
        <div className="text-[13px] text-muted-foreground">
          Not gated: a box-placement server runs inside the box, so its calls never pass the hub.
          Move it to Hub to review each tool.
        </div>
      </DrawerSection>
    );
  }
  if (placement === 'pc') {
    return (
      <DrawerSection title="Tools">
        <div className="text-[13px] text-muted-foreground">
          The PC that runs it applies this server&apos;s tool policy and lists its tools: run{' '}
          <code className="font-mono text-xs">agentbox mcp test {name}</code> there.
        </div>
      </DrawerSection>
    );
  }

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await hubRpc.mcp.patch({ params: { name }, body: { tools: policyOf(choices) } });
      setNotice({ text: 'Saved. A tool the server adds later is refused until you set it here.' });
      onChanged();
      await load(false);
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <DrawerSection
      title="Tools"
      action={
        readOnly ? null : (
          <button
            className="cursor-pointer border-0 bg-transparent p-0 text-xs text-primary hover:underline disabled:opacity-50"
            disabled={busy}
            onClick={() => void load(true)}
          >
            {busy ? 'loading…' : 'load live'}
          </button>
        )
      }
    >
      {error ? (
        <div className="text-[13px] text-muted-foreground">{error}</div>
      ) : !tools ? (
        <div className="text-[13px] text-muted-foreground">Loading…</div>
      ) : tools.length === 0 ? (
        <div className="text-[13px] text-muted-foreground">The server lists no tools.</div>
      ) : (
        <>
          <div className="divide-y divide-border/60 rounded-lg border border-border">
            {tools.map((t) => (
              <div key={t.name} className="flex items-center gap-2 px-3 py-1.5">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-xs">{t.name}</div>
                  <div className="flex gap-1.5 text-[11px] text-muted-foreground">
                    {t.policy.readOnly ? <span>read-only</span> : null}
                    {(t.annotations as { destructiveHint?: unknown } | undefined)
                      ?.destructiveHint === true ? (
                      <span className="text-[var(--amber)]">destructive</span>
                    ) : null}
                    {t.description ? <span className="truncate">{t.description}</span> : null}
                  </div>
                </div>
                <Select
                  aria-label={`Policy for ${t.name}`}
                  size="sm"
                  value={choices[t.name] ?? t.policy.decision}
                  disabled={readOnly}
                  onChange={(e) =>
                    setChoices((c) => ({ ...c, [t.name]: e.target.value as Decision }))
                  }
                  wrapperClassName="w-[96px]"
                >
                  <option value="allow">Allow</option>
                  <option value="ask">Ask</option>
                  <option value="deny">Deny</option>
                </Select>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            {fetchedAt ? (
              <span>
                listed <Ago ms={Date.parse(fetchedAt)} />
              </span>
            ) : null}
            {readOnly ? null : (
              <Button
                size="sm"
                className="ml-auto"
                disabled={!dirty || busy}
                onClick={() => void save()}
              >
                Save policy
              </Button>
            )}
          </div>
        </>
      )}
      {notice ? <Notice {...notice} /> : null}
    </DrawerSection>
  );
}

function BindingsSection({ name, readOnly }: { name: string; readOnly: boolean }) {
  const { state } = useStore();
  const [doc, setDoc] = useState<BindingsDoc | null>(null);
  const [notice, setNotice] = useState<{ text: string; bad?: boolean } | null>(null);
  const load = useCallback(async () => {
    try {
      setDoc((await hubRpc.skills.bindings({ kind: 'mcp' })) as BindingsDoc);
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const put = async (scope: string, scopeId: string | undefined, mode: BindingMode | null) => {
    setNotice(null);
    try {
      await hubRpc.skills.putBindings({
        query: { kind: 'mcp', scope, ...(scopeId ? { scopeId } : {}) },
        body: { bindings: { [name]: mode } },
      });
      setNotice({ text: 'Saved. Running boxes apply it at their next MCP sync.' });
      await load();
    } catch (err) {
      setNotice({ text: errText(err), bad: true });
    }
  };

  const label = (scope: string, id: string): string => {
    if (scope === 'box') return `box ${state.boxes.find((b) => b.id === id)?.task ?? id}`;
    if (scope === 'workspace')
      return `workspace ${state.workspaces.find((w) => w.id === id)?.name ?? id}`;
    return `project ${id}`;
  };
  const scoped: { scope: string; id: string; mode: BindingMode }[] = [];
  for (const scope of ['workspace', 'project', 'box'] as const) {
    for (const [id, m] of Object.entries(doc?.[scope] ?? {})) {
      const mode = m[name];
      if (mode) scoped.push({ scope, id, mode });
    }
  }
  const global = doc?.global?.[name];

  return (
    <DrawerSection title="Where it applies">
      <div className="flex items-center gap-2 text-[13px]">
        <span className="flex-1">Every box (global)</span>
        <Select
          aria-label="Global binding"
          size="sm"
          value={global ?? 'inherit'}
          disabled={readOnly || !doc}
          onChange={(e) =>
            void put(
              'global',
              undefined,
              e.target.value === 'inherit' ? null : (e.target.value as BindingMode),
            )
          }
          wrapperClassName="w-[150px]"
        >
          <option value="inherit">on (default)</option>
          <option value="include">on</option>
          <option value="exclude">off</option>
        </Select>
      </div>
      {scoped.length > 0 ? (
        <div className="mt-2 divide-y divide-border/60 rounded-lg border border-border">
          {scoped.map((b) => (
            <div
              key={`${b.scope}:${b.id}`}
              className="flex items-center gap-2 px-3 py-1.5 text-[13px]"
            >
              <span className="min-w-0 flex-1 truncate">{label(b.scope, b.id)}</span>
              <span
                className={
                  b.mode === 'include' ? 'text-[var(--green-ink)]' : 'text-muted-foreground'
                }
              >
                {b.mode === 'include' ? 'on' : 'off'}
              </span>
              {readOnly ? null : (
                <button
                  className="cursor-pointer border-0 bg-transparent p-0 text-xs text-primary hover:underline"
                  onClick={() => void put(b.scope, b.id, null)}
                >
                  clear
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}
      <p className="mt-2 text-xs text-muted-foreground">
        The most specific binding wins: box, then project, then workspace, then global. A box&apos;s
        own page sets its binding.
      </p>
      {notice ? <Notice {...notice} /> : null}
    </DrawerSection>
  );
}

function ActivitySection({ name, placement }: { name: string; placement: string }) {
  const [calls, setCalls] = useState<McpCallRecordView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void hubRpc.mcp
      .calls({ name, limit: 50 })
      .then((r) => setCalls(r.calls))
      .catch((err: unknown) => setError(errText(err)));
  }, [name]);
  if (placement === 'box') return null;
  const asked =
    calls?.filter((c) => c.decision === 'approved' || c.decision === 'refused').length ?? 0;
  const denied =
    calls?.filter((c) => c.decision === 'denied' || c.decision === 'refused').length ?? 0;
  return (
    <DrawerSection
      title="Activity"
      action={
        calls && calls.length > 0 ? (
          <span className="font-mono text-[11px] text-[var(--faint)]">
            {asked} asked · {denied} denied or refused
          </span>
        ) : null
      }
    >
      {error ? (
        <div className="text-[13px] text-muted-foreground">{error}</div>
      ) : !calls ? (
        <div className="text-[13px] text-muted-foreground">Loading…</div>
      ) : calls.length === 0 ? (
        <div className="text-[13px] text-muted-foreground">No calls since the hub started.</div>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border">
          {calls.slice(0, 20).map((c, i) => (
            <div
              key={i}
              className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-3 py-1.5 text-xs"
            >
              <span className="min-w-0 truncate">
                <span className="font-mono">{c.tool}</span>
                <span className="text-muted-foreground"> · {c.boxName}</span>
              </span>
              <span
                className={
                  c.decision === 'allowed' || c.decision === 'approved'
                    ? 'text-[var(--green-ink)]'
                    : 'text-red-400'
                }
                title={c.error ?? c.why}
              >
                {c.decision}
              </span>
              <span className="font-mono text-[var(--faint)]">
                {String(c.durationMs)} ms · <Ago ms={Date.parse(c.at)} />
              </span>
            </div>
          ))}
        </div>
      )}
    </DrawerSection>
  );
}
