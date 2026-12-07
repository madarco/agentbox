'use client';

// Add server: paste a JSON entry (claude / .mcp.json shape) or fill the form.
// A value marked secret is sent once with the definition and never shown again;
// the hub refuses a credential in a plain field (command, args, url, a value not
// marked secret) and that error is shown here. Test, for hub and pc placement,
// stores the server switched off first, so no box gets it before Save.

import { useEffect, useState } from 'react';
import { Icons } from '@/components/icons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogIcon,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { hubRpc } from '@/lib/orpc-client';
import { errText, PLACEMENT_HELP, type McpTestResultView, type McpTransport } from './api';

import {
  bodyOf,
  EMPTY,
  NAME_RE,
  parsePastedEntry,
  type FormState,
  type ValueRow,
} from './add-server-form';

export function AddServerDialog({
  existing,
  onClose,
  onSaved,
}: {
  /** Names the library holds already. */
  existing: ReadonlySet<string>;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [mode, setMode] = useState<'form' | 'json'>('form');
  const [f, setF] = useState<FormState>(EMPTY);
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [test, setTest] = useState<McpTestResultView | null>(null);
  /** Switched-off drafts Test stored under names that did not exist before: Cancel removes them. */
  const [drafts, setDrafts] = useState<string[]>([]);
  const [devices, setDevices] = useState<{ id: string; label: string; online: boolean }[]>([]);

  useEffect(() => {
    void hubRpc.skills
      .machines()
      .then((r) => setDevices(r.machines))
      .catch(() => setDevices([]));
  }, []);

  const set = (patch: Partial<FormState>) => {
    setF((cur) => ({ ...cur, ...patch }));
    setTest(null);
  };
  const setRow = (i: number, patch: Partial<ValueRow>) =>
    set({ rows: f.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });

  const nameProblem = !f.name
    ? 'a name is required'
    : !NAME_RE.test(f.name) || f.name.includes('__')
      ? 'lowercase letters, digits, - and _ (no __), at most 64'
      : ['agentbox', 'servers'].includes(f.name)
        ? 'that name is reserved'
        : existing.has(f.name) && !drafts.includes(f.name)
          ? 'a server of that name exists: open it from the table'
          : null;
  const remote = f.transport !== 'stdio';
  const incomplete =
    nameProblem ??
    (remote
      ? !f.url.trim()
        ? 'a url is required'
        : null
      : !f.command.trim()
        ? 'a command is required'
        : null);

  const put = async (enabled: boolean) => {
    await hubRpc.mcp.put({ params: { name: f.name }, body: bodyOf(f, enabled) as never });
  };

  const runTest = async () => {
    setBusy('test');
    setError(null);
    setTest(null);
    try {
      await put(false);
      if (!existing.has(f.name)) setDrafts((d) => (d.includes(f.name) ? d : [...d, f.name]));
      setTest(await hubRpc.mcp.test({ name: f.name }));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy('save');
    setError(null);
    try {
      await put(true);
      // Drafts tested under an earlier name are not what was saved.
      for (const d of drafts) {
        if (d !== f.name) void hubRpc.mcp.remove({ name: d }).catch(() => undefined);
      }
      onSaved(f.name);
      onClose();
    } catch (err) {
      setError(errText(err));
      setBusy(null);
    }
  };

  const cancel = () => {
    for (const d of drafts) void hubRpc.mcp.remove({ name: d }).catch(() => undefined);
    onClose();
  };

  const parse = () => {
    try {
      setF(parsePastedEntry(json, f.name));
      setMode('form');
      setError(null);
    } catch (err) {
      setError(`Couldn't read the entry: ${errText(err)}`);
    }
  };

  return (
    <Dialog onClose={cancel} className="max-w-[640px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.plus />
        </DialogIcon>
        <div className="min-w-0">
          <DialogTitle>Add MCP server</DialogTitle>
          <DialogDescription>
            to the hub&apos;s library; boxes get it at their next sync
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="grid gap-3.5">
        <div className="flex gap-1.5">
          <Button
            size="sm"
            variant={mode === 'form' ? 'default' : 'outline'}
            onClick={() => setMode('form')}
          >
            Form
          </Button>
          <Button
            size="sm"
            variant={mode === 'json' ? 'default' : 'outline'}
            onClick={() => setMode('json')}
          >
            Paste JSON
          </Button>
        </div>
        {mode === 'json' ? (
          <>
            <Textarea
              aria-label="JSON entry"
              rows={9}
              className="font-mono text-xs"
              placeholder={
                '{\n  "linear": {\n    "command": "npx",\n    "args": ["-y", "@linear/mcp"],\n    "env": { "LINEAR_API_KEY": "..." }\n  }\n}'
              }
              value={json}
              onChange={(e) => setJson(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              A claude or .mcp.json entry. It fills the form; review which values are secret before
              saving.
            </p>
            <div>
              <Button size="sm" onClick={parse} disabled={!json.trim()}>
                Fill the form
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="grid grid-cols-[1fr_140px] gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-name">Name</Label>
                <Input
                  id="mcp-name"
                  value={f.name}
                  onChange={(e) => set({ name: e.target.value.trim() })}
                  placeholder="linear"
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-transport">Transport</Label>
                <Select
                  id="mcp-transport"
                  value={f.transport}
                  onChange={(e) => set({ transport: e.target.value as McpTransport })}
                >
                  <option value="stdio">stdio</option>
                  <option value="http">http</option>
                  <option value="sse">sse</option>
                </Select>
              </div>
            </div>
            {remote ? (
              <div className="grid gap-1.5">
                <Label htmlFor="mcp-url">URL</Label>
                <Input
                  id="mcp-url"
                  value={f.url}
                  onChange={(e) => set({ url: e.target.value })}
                  placeholder="https://mcp.linear.app/mcp"
                />
              </div>
            ) : (
              <div className="grid grid-cols-[1fr_1fr] gap-3">
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-command">Command</Label>
                  <Input
                    id="mcp-command"
                    value={f.command}
                    onChange={(e) => set({ command: e.target.value })}
                    placeholder="npx"
                  />
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="mcp-args">Arguments, one per line</Label>
                  <Textarea
                    id="mcp-args"
                    rows={2}
                    className="font-mono text-xs"
                    value={f.args}
                    onChange={(e) => set({ args: e.target.value })}
                    placeholder={'-y\n@linear/mcp'}
                  />
                </div>
              </div>
            )}
            <div className="grid gap-1.5">
              <div className="flex items-center">
                <Label>{remote ? 'Headers' : 'Environment'}</Label>
                <button
                  className="ml-auto cursor-pointer border-0 bg-transparent p-0 text-xs text-primary hover:underline"
                  onClick={() => set({ rows: [...f.rows, { key: '', value: '', secret: true }] })}
                >
                  + add
                </button>
              </div>
              {f.rows.length === 0 ? (
                <div className="text-xs text-muted-foreground">None.</div>
              ) : (
                f.rows.map((r, i) => (
                  <div key={i} className="grid grid-cols-[150px_1fr_auto_auto] items-center gap-2">
                    <Input
                      aria-label="Key"
                      className="font-mono text-xs"
                      value={r.key}
                      onChange={(e) => setRow(i, { key: e.target.value })}
                      placeholder={remote ? 'Authorization' : 'API_KEY'}
                    />
                    <Input
                      aria-label="Value"
                      className="font-mono text-xs"
                      type={r.secret ? 'password' : 'text'}
                      autoComplete="off"
                      value={r.value}
                      onChange={(e) => setRow(i, { value: e.target.value })}
                    />
                    <label
                      className="flex cursor-pointer items-center gap-1.5 text-xs"
                      title="Stored as a secret, never shown again"
                    >
                      <input
                        type="checkbox"
                        checked={r.secret}
                        onChange={(e) => setRow(i, { secret: e.target.checked })}
                      />
                      secret
                    </label>
                    <button
                      aria-label="Remove"
                      className="cursor-pointer border-0 bg-transparent p-1 text-[var(--faint)] hover:text-foreground"
                      onClick={() => set({ rows: f.rows.filter((_, j) => j !== i) })}
                    >
                      <Icons.x className="size-3.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
            <div className="grid gap-1.5">
              <Label>Placement</Label>
              <div className="grid gap-1.5">
                {(['box', 'hub', 'pc'] as const).map((p) => (
                  <label key={p} className="flex cursor-pointer items-start gap-2 text-[13px]">
                    <input
                      type="radio"
                      name="mcp-placement"
                      className="mt-1"
                      checked={f.placement === p}
                      onChange={() => set({ placement: p })}
                    />
                    <span>
                      <span className="font-medium">
                        {p === 'pc' ? 'PC' : p === 'hub' ? 'Hub' : 'Box'}
                      </span>
                      <span className="text-muted-foreground"> — {PLACEMENT_HELP[p]}</span>
                    </span>
                  </label>
                ))}
              </div>
              {f.placement === 'pc' ? (
                <Select
                  aria-label="PC"
                  value={f.pcHostId}
                  onChange={(e) => set({ pcHostId: e.target.value })}
                  wrapperClassName="mt-1 max-w-[320px]"
                >
                  <option value="">The box&apos;s own PC (where it was created)</option>
                  {devices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label}
                      {d.online ? '' : ' (offline)'}
                    </option>
                  ))}
                </Select>
              ) : null}
            </div>
            {test ? (
              <div
                className={`rounded-lg border px-3 py-2 font-mono text-xs ${test.ok ? 'border-[var(--green-line)] text-[var(--green-ink)]' : 'border-border text-red-400'}`}
              >
                {test.ok
                  ? `OK: ${String((test.serverInfo as { name?: unknown } | undefined)?.name ?? 'server')} answered with ${String(test.toolCount ?? 0)} tools`
                  : `Test failed: ${test.error ?? 'no reason given'}${test.needsAuth === 'login' ? ' (save it, then Connect from its row)' : ''}`}
              </div>
            ) : null}
          </>
        )}
        {error ? <div className="font-mono text-xs text-red-400">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        {mode === 'form' && f.placement !== 'box' ? (
          <Button
            variant="outline"
            className="mr-auto"
            disabled={incomplete !== null || busy !== null}
            title="Stores it switched off, then initialize + tools/list"
            onClick={() => void runTest()}
          >
            {busy === 'test' ? 'Testing…' : 'Test'}
          </Button>
        ) : null}
        <Button variant="outline" onClick={cancel}>
          Cancel
        </Button>
        <Button
          disabled={mode !== 'form' || incomplete !== null || busy !== null}
          title={incomplete ?? undefined}
          onClick={() => void save()}
        >
          {busy === 'save' ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
