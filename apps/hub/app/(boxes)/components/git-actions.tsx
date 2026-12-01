'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Icons, type Icon } from '@/components/icons';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import type { GitInfo } from '@/lib/boxes/backend-types';
import type { Box } from '@/lib/boxes/types';
import { cn } from '@/lib/utils';
import { useToasts, ToastStack, type Toast } from '@/components/toasts';
import { DeniedNote, useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

function GitOpRow({
  label,
  desc,
  children,
}: {
  label: string;
  desc: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4.5 p-3.5">
      <div className="min-w-[150px] flex-1">
        <div className="text-[13.5px] font-medium">{label}</div>
        <div className="mt-0.5 font-mono text-[11.5px] text-muted-foreground">{desc}</div>
      </div>
      <div className="flex flex-none flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

// An outline button that shows a spinner while its async op runs.
function OpButton({
  icon: Ic,
  disabled,
  onRun,
  children,
}: {
  icon: Icon;
  disabled?: boolean;
  onRun: () => Promise<void>;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await onRun();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant="outline" size="sm" disabled={disabled || busy} onClick={run}>
      {busy ? <span className="spin" style={{ width: 12, height: 12 }} /> : <Ic />}
      {children}
    </Button>
  );
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// First non-empty line of the command output (stdout preferred, else stderr) —
// git puts "Switched to…" on stderr, the host-only landing note on stdout.
function firstLine(stdout?: string, stderr?: string): string | undefined {
  const text = (stdout ?? '').trim() || (stderr ?? '').trim();
  return text ? text.split('\n')[0] : undefined;
}

export function GitActions({ box }: { box: Box }) {
  const router = useRouter();
  const { toasts, push, dismiss } = useToasts();
  const [git, setGit] = useState<GitInfo | null>(null);
  const [modal, setModal] = useState<'change' | 'new' | null>(null);
  const denied = useDenied('manageBoxes');
  const offline = box.status !== 'running';

  const loadGit = useCallback(async () => {
    try {
      setGit(await hubRpc.boxes.git.status({ params: { id: box.id } }));
    } catch {
      setGit(null);
    }
  }, [box.id]);

  useEffect(() => {
    void loadGit();
  }, [loadGit]);

  // Live branch (box.branch from the dashboard snapshot goes stale after a checkout).
  const branch = git?.ok && git.branch ? git.branch : box.branch || '—';

  const refresh = () => {
    void loadGit();
    router.refresh();
  };

  const runOp = async (title: string, op: 'pull' | 'push' | 'push-host') => {
    try {
      const res = await hubRpc.boxes.git.run({ params: { id: box.id, op }, body: {} });
      push({ title, detail: firstLine(res.stdout, res.stderr) });
      refresh();
    } catch (e) {
      push({ variant: 'error', title: `${title} failed`, detail: errText(e) });
    }
  };

  return (
    <>
      <Card
        className={cn('divide-y divide-border/60 overflow-hidden', offline ? 'opacity-90' : '')}
      >
        {denied ? (
          <DeniedNote permission="manageBoxes" className="px-4.5 p-2.5" />
        ) : offline ? (
          <div className="flex items-center gap-2.5 bg-[var(--amber-soft)] px-4.5 p-2.5 text-[12.5px] text-[var(--amber)]">
            <Icons.warn className="size-3.5 flex-none" />
            Box is {box.status} — git operations need a running box.
          </div>
        ) : null}
        <GitOpRow label="Sync" desc={`origin ↔ ${branch}`}>
          <OpButton
            icon={Icons.arrowL}
            disabled={offline || Boolean(denied)}
            onRun={() => runOp('Pulled from origin', 'pull')}
          >
            Pull
          </OpButton>
          <OpButton
            icon={Icons.ext}
            disabled={offline || Boolean(denied)}
            onRun={() => runOp('Pushed to origin', 'push')}
          >
            Push
          </OpButton>
          <OpButton
            icon={Icons.host}
            disabled={offline || Boolean(denied)}
            onRun={() => runOp('Pushed to host', 'push-host')}
          >
            Push to host
          </OpButton>
        </GitOpRow>
        <GitOpRow label="Branch" desc={`currently on ${branch}`}>
          <Button
            variant="outline"
            size="sm"
            disabled={offline || Boolean(denied)}
            onClick={() => setModal('change')}
          >
            <Icons.branch />
            Change branch
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={offline || Boolean(denied)}
            onClick={() => setModal('new')}
          >
            <Icons.plus />
            New branch
          </Button>
        </GitOpRow>
      </Card>

      {modal === 'change' ? (
        <ChangeBranchModal
          box={box}
          branch={branch}
          onClose={() => setModal(null)}
          onDone={push}
          onRefresh={refresh}
        />
      ) : null}
      {modal === 'new' ? (
        <NewBranchModal
          box={box}
          onClose={() => setModal(null)}
          onDone={push}
          onRefresh={refresh}
        />
      ) : null}
      <ToastStack toasts={toasts} dismiss={dismiss} />
    </>
  );
}

type OnDone = (t: Omit<Toast, 'id'>) => void;

// Sentinel select value that switches the field to free-text entry.
const MANUAL = '__manual__';

// A branch picker: a Select of the box project's branches (local + remote) with
// a manual-entry escape hatch, so an arbitrary ref/SHA stays reachable. Falls
// back to a plain text Input when the branch list is unavailable (hosted path
// 503) or empty — the field never blocks a checkout/base ref.
//
// `headLabel` (New branch base ref) adds a leading empty-value option meaning
// "the box's current HEAD"; without it (Change branch) a disabled placeholder
// forces an explicit pick.
function BranchField({
  boxId,
  value,
  onChange,
  id,
  headLabel,
  currentBranch,
}: {
  boxId: string;
  value: string;
  onChange: (v: string) => void;
  id: string;
  headLabel?: string;
  currentBranch?: string;
}) {
  const [branches, setBranches] = useState<string[] | null>(null); // null = loading
  const [current, setCurrent] = useState<string | null>(currentBranch ?? null);
  const [manual, setManual] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const j = await hubRpc.boxes.branches({ params: { id: boxId } });
        if (cancelled) return;
        if (j.branches.length > 0) {
          setBranches(j.branches);
          // The caller's notion of "current" wins (the box's own branch for a
          // checkout); only fall back to the repo HEAD the endpoint reports.
          if (!currentBranch && typeof j.current === 'string') setCurrent(j.current);
        } else {
          // No usable list (empty repo or hosted path) — drop to free text.
          setBranches([]);
          setManual(true);
        }
      } catch {
        if (!cancelled) {
          setBranches([]);
          setManual(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [boxId, currentBranch]);

  if (branches === null) {
    return (
      <Select id={id} value="" disabled wrapperClassName="w-full">
        <option value="">Loading branches…</option>
      </Select>
    );
  }

  if (manual) {
    return (
      <>
        <Input
          id={id}
          className="font-mono text-[13px]"
          autoFocus
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={headLabel ? 'HEAD' : 'feature-x'}
        />
        {branches.length > 0 ? (
          <button
            type="button"
            onClick={() => {
              setManual(false);
              onChange('');
            }}
            className="mt-1.5 cursor-pointer text-xs text-secondary-foreground underline-offset-2 hover:underline"
          >
            ← Back to branch list
          </button>
        ) : null}
      </>
    );
  }

  return (
    <Select
      id={id}
      value={value}
      wrapperClassName="w-full"
      onChange={(e) => {
        if (e.target.value === MANUAL) {
          setManual(true);
          onChange('');
          return;
        }
        onChange(e.target.value);
      }}
    >
      {headLabel ? (
        <option value="">{headLabel}</option>
      ) : (
        <option value="" disabled>
          Select a branch…
        </option>
      )}
      <option value={MANUAL}>Other / type manually…</option>
      <option disabled>────────────</option>
      {branches.map((b) => (
        <option key={b} value={b}>
          {b}
          {b === current ? ' (current)' : ''}
        </option>
      ))}
    </Select>
  );
}

function ChangeBranchModal({
  box,
  branch,
  onClose,
  onDone,
  onRefresh,
}: {
  box: Box;
  branch: string;
  onClose: () => void;
  onDone: OnDone;
  onRefresh: () => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = value.trim().length > 0;

  const submit = () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const res = await hubRpc.boxes.git.run({
          params: { id: box.id, op: 'checkout' },
          body: { branch: value.trim() },
        });
        onDone({ title: 'Branch changed', detail: firstLine(res.stdout, res.stderr) });
        onClose();
        onRefresh();
      } catch (e) {
        setError(errText(e));
        setBusy(false);
      }
    })();
  };

  return (
    <Dialog onClose={onClose} className="max-w-[440px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.branch />
        </DialogIcon>
        <div>
          <DialogTitle>Change branch</DialogTitle>
          <DialogDescription>
            {box.id} · currently on {branch}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody>
        <Label htmlFor="gb-branch">Branch</Label>
        <BranchField
          boxId={box.id}
          id="gb-branch"
          value={value}
          onChange={setValue}
          currentBranch={branch}
        />
        <p className="mt-1.5 text-xs text-muted-foreground">
          The branch must exist and not be checked out in another worktree.
        </p>
        {error ? (
          <p className="mt-2 break-words font-mono text-xs text-destructive">{error}</p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button onClick={submit} disabled={!ready || busy}>
          {busy ? <span className="spin" /> : <Icons.check />}
          {busy ? 'Checking out…' : 'Change branch'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function NewBranchModal({
  box,
  onClose,
  onDone,
  onRefresh,
}: {
  box: Box;
  onClose: () => void;
  onDone: OnDone;
  onRefresh: () => void;
}) {
  const [name, setName] = useState('');
  const [from, setFrom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = name.trim().length > 0;

  const submit = () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const res = await hubRpc.boxes.git.run({
          params: { id: box.id, op: 'branch' },
          body: { name: name.trim(), ...(from.trim() ? { from: from.trim() } : {}) },
        });
        onDone({ title: 'Branch created', detail: firstLine(res.stdout, res.stderr) });
        onClose();
        onRefresh();
      } catch (e) {
        setError(errText(e));
        setBusy(false);
      }
    })();
  };

  return (
    <Dialog onClose={onClose} className="max-w-[440px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.branch />
        </DialogIcon>
        <div>
          <DialogTitle>New branch</DialogTitle>
          <DialogDescription>{box.id} · branching in the box workspace</DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody>
        <div className="mb-4">
          <Label htmlFor="nb-name">Name</Label>
          <Input
            id="nb-name"
            className="font-mono text-[13px]"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit();
            }}
            placeholder="my-branch"
          />
          <p className="mt-1.5 text-xs text-muted-foreground">
            An <span className="font-mono">agentbox/</span> prefix is added when missing.
          </p>
        </div>
        <Label htmlFor="nb-from">
          Base ref <span className="font-normal text-[var(--faint)]">(optional)</span>
        </Label>
        <BranchField
          boxId={box.id}
          id="nb-from"
          value={from}
          onChange={setFrom}
          headLabel="Current HEAD (default)"
        />
        <p className="mt-1.5 text-xs text-muted-foreground">Defaults to the box's current HEAD.</p>
        {error ? (
          <p className="mt-2 break-words font-mono text-xs text-destructive">{error}</p>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button onClick={submit} disabled={!ready || busy}>
          {busy ? <span className="spin" /> : <Icons.plus />}
          {busy ? 'Creating…' : 'Create branch'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
