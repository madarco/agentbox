'use client';

// Remote-docker host aliases, nested inside the Remote Docker provider row.
// A pure API client like the rest of the Providers settings: list / add / remove
// / bake go through the contract's RPC client (system.hosts.*), bake progress
// streams over the same per-job SSE the create modal + provider bake use. No
// server actions.

import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Icons } from '@/components/icons';
import { JobLogStream } from '@/app/(dashboard)/boxes/components/job-log-stream';
import { DeniedNote, useDenied } from '@/app/(iam)/components/identity';
import { formProblem, hostAliasInput, hostSshInput } from '@agentbox/hub-api/forms';
import { hubRpc } from '@/lib/orpc-client';

type RemoteDockerHost = Awaited<ReturnType<typeof hubRpc.system.hosts.list>>['hosts'][number];

const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function RemoteDockerHosts({ onCount }: { onCount?: (n: number) => void }) {
  const [hosts, setHosts] = useState<RemoteDockerHost[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [warn, setWarn] = useState<string | null>(null);
  // Bakes are serialized per host (each is its own `docker:<alias>` lane), so
  // several hosts can bake at once — one in-flight job id per alias.
  const [bakes, setBakes] = useState<Record<string, string>>({});
  const [bakeError, setBakeError] = useState<string | null>(null);
  const [busyAlias, setBusyAlias] = useState<string | null>(null);
  const denied = useDenied('manageSettings');

  const load = useCallback(async (): Promise<void> => {
    try {
      const { hosts: list } = await hubRpc.system.hosts.list();
      setHosts(list);
      setLoadError(null);
      onCount?.(list.length);
    } catch (err) {
      setLoadError(errMessage(err));
    }
  }, [onCount]);

  useEffect(() => {
    void load();
  }, [load]);

  const startBake = async (alias: string): Promise<void> => {
    setBakeError(null);
    setBusyAlias(alias);
    try {
      const { jobId } = await hubRpc.system.hosts.bake({ alias });
      setBakes((prev) => ({ ...prev, [alias]: jobId }));
    } catch (err) {
      setBakeError(`${alias}: ${errMessage(err)}`);
    } finally {
      setBusyAlias(null);
    }
  };

  const remove = async (alias: string): Promise<void> => {
    if (
      !window.confirm(
        `Remove host "${alias}"? Boxes created on it become unreachable. The remote machine is untouched.`,
      )
    )
      return;
    setRemoveError(null);
    setWarn(null);
    setBusyAlias(alias);
    try {
      const { boxesAffected: affected } = await hubRpc.system.hosts.remove({ alias });
      if (affected.length > 0) {
        setWarn(
          `Removed ${alias}. ${affected.length} box(es) are now unreachable: ${affected.join(', ')}`,
        );
      }
      await load();
    } catch (err) {
      setRemoveError(errMessage(err));
    } finally {
      setBusyAlias(null);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card/50 p-3">
      {loadError ? (
        <div className="text-xs text-red-400">Could not load hosts: {loadError}</div>
      ) : null}

      {hosts && hosts.length === 0 ? (
        <div className="text-[12.5px] text-muted-foreground">
          No hosts yet — add a machine you can SSH into to run boxes on its Docker engine.
        </div>
      ) : null}

      {hosts?.map((h) => (
        <div key={h.alias} className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold">{h.alias}</span>
                {h.default ? <Badge className="normal-case">default</Badge> : null}
                {!h.baked ? <Badge className="badge-warn normal-case">not baked</Badge> : null}
              </div>
              <div className="truncate font-mono text-[11.5px] text-muted-foreground">{h.ssh}</div>
            </div>
            {denied ? null : (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busyAlias === h.alias || !!bakes[h.alias]}
                  onClick={() => void startBake(h.alias)}
                  title="Bake the box image on this host"
                >
                  <Icons.refresh className="size-3.5" />
                  {bakes[h.alias] ? 'Baking…' : h.baked ? 'Re-bake' : 'Bake'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busyAlias === h.alias || !!bakes[h.alias]}
                  onClick={() => void remove(h.alias)}
                >
                  <Icons.trash className="size-3.5" />
                  Remove
                </Button>
              </>
            )}
          </div>
          {bakes[h.alias] ? (
            <JobLogStream
              jobId={bakes[h.alias]!}
              endpoint={`/api/v1/jobs/${encodeURIComponent(bakes[h.alias]!)}/logs`}
              onDone={() => {
                setBakes((prev) => {
                  const rest = { ...prev };
                  delete rest[h.alias];
                  return rest;
                });
                void load();
              }}
            />
          ) : null}
        </div>
      ))}

      {bakeError ? <div className="text-xs text-red-400">{bakeError}</div> : null}
      {removeError ? <div className="text-xs text-red-400">{removeError}</div> : null}
      {warn ? <div className="text-xs text-amber-400">{warn}</div> : null}

      {denied ? (
        <DeniedNote permission="manageSettings" />
      ) : (
        <div className="mt-1">
          <Button type="button" size="sm" onClick={() => setAddOpen(true)}>
            <Icons.plus className="size-3.5" />
            Add host
          </Button>
        </div>
      )}

      {addOpen ? (
        <AddHostDialog
          firstHost={(hosts?.length ?? 0) === 0}
          onClose={() => setAddOpen(false)}
          onAdded={() => {
            setAddOpen(false);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

function AddHostDialog({
  firstHost,
  onClose,
  onAdded,
}: {
  firstHost: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [alias, setAlias] = useState('');
  const [ssh, setSsh] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    const a = alias.trim();
    const s = ssh.trim();
    const problem = formProblem(hostAliasInput, a) ?? formProblem(hostSshInput, s);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // The first host becomes the default so plain `agentbox claude` can use it.
      await hubRpc.system.hosts.add({ alias: a, ssh: s, default: firstHost });
      onAdded();
    } catch (err) {
      setError(errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onClose={onClose}>
      <DialogHeader>
        <DialogTitle>Add Remote Docker host</DialogTitle>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        <p className="text-[12.5px] text-muted-foreground">
          Register a machine you can SSH into — AgentBox runs boxes on its Docker engine. The host
          is probed (ssh + docker) before it&apos;s saved.
        </p>
        <div className="flex flex-col gap-1">
          <label className="text-[11.5px] font-medium text-muted-foreground">Alias</label>
          <Input
            value={alias}
            placeholder="buildbox"
            autoFocus
            onChange={(e) => setAlias(e.target.value)}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label className="text-[11.5px] font-medium text-muted-foreground">SSH connection</label>
          <Input
            value={ssh}
            placeholder="user@host  (or an ~/.ssh/config alias)"
            className="font-mono text-xs"
            onChange={(e) => setSsh(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
            }}
          />
        </div>
        {error ? <div className="text-xs text-red-400">{error}</div> : null}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="button" onClick={() => void submit()} disabled={busy}>
          {busy ? 'Adding…' : 'Add host'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
