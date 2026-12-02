'use client';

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
import { Textarea } from '@/components/ui/textarea';
import { useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

const PLACEHOLDER = `# For example:
services:
  web:
    command: pnpm dev
    expose: 3000
`;

/**
 * The workspace's own agentbox.yaml, kept on the hub. Admin only: reading it
 * is too (it can carry environment values), so a member sees no button.
 */
export function WorkspaceConfigButton({ workspaceId }: { workspaceId: string }) {
  const denied = useDenied('manageProjects');
  const [name, setName] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let live = true;
    hubRpc.workspaces
      .get({ params: { id: workspaceId } })
      .then((ws) => {
        if (live) setName(ws.name);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [workspaceId]);

  if (denied) return null;
  return (
    <>
      <Button
        variant="outline"
        onClick={() => setOpen(true)}
        title={name ? `The agentbox.yaml of workspace ${name}` : 'The workspace agentbox.yaml'}
      >
        <Icons.file />
        agentbox.yaml
      </Button>
      {open ? (
        <WorkspaceConfigModal
          workspaceId={workspaceId}
          workspaceName={name}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

export function WorkspaceConfigModal({
  workspaceId,
  workspaceName,
  onClose,
}: {
  workspaceId: string;
  workspaceName: string | null;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [stored, setStored] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  // A failed load must not read as "no file stored": saving over it would
  // replace a file the user never saw.
  const [loadFailed, setLoadFailed] = useState(false);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    hubRpc.workspaces
      .getConfig({ params: { id: workspaceId } })
      .then((res) => {
        if (!live) return;
        setStored(res.config);
        setText(res.config ?? '');
      })
      .catch((e: unknown) => {
        if (!live) return;
        setLoadFailed(true);
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [workspaceId]);

  const dirty = text !== (stored ?? '');

  const save = async () => {
    setSaving(true);
    setError(null);
    setWarnings([]);
    try {
      const res = await hubRpc.workspaces.putConfig({
        params: { id: workspaceId },
        body: { config: text },
      });
      setStored(res.config);
      setText(res.config ?? '');
      // Saved; unknown keys are worth a look before the modal goes away.
      if (res.warnings.length > 0) setWarnings(res.warnings);
      else onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog onClose={onClose} className="max-w-[720px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.file />
        </DialogIcon>
        <div className="min-w-0">
          <DialogTitle>agentbox.yaml</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            workspace {workspaceName ?? workspaceId}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        {!loading && !loadFailed && stored === null ? (
          <div className="rounded-lg border border-dashed border-border bg-background px-3.5 py-3 text-sm text-muted-foreground">
            <div className="font-medium text-foreground">No agentbox.yaml stored yet</div>
            <div className="mt-1">
              Sets up boxes created for this workspace from the web UI or the tray: the services and
              tasks they run, and the repos they hold. A box created from a folder on your computer
              uses that folder&apos;s own file instead. From the CLI:{' '}
              <span className="font-mono text-secondary-foreground">
                agentbox workspace config push
              </span>
              .
            </div>
          </div>
        ) : null}
        <Textarea
          aria-label="agentbox.yaml"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={loading ? 'Loading…' : PLACEHOLDER}
          disabled={loading || saving || loadFailed}
          spellCheck={false}
          wrap="off"
          autoCapitalize="off"
          autoCorrect="off"
          className="min-h-[320px] overflow-x-auto whitespace-pre font-mono text-[13px] leading-[1.55] [tab-size:2]"
        />
        {error ? (
          <div
            role="alert"
            className="whitespace-pre-wrap font-mono text-xs text-destructive [overflow-wrap:anywhere]"
          >
            {error}
          </div>
        ) : null}
        {warnings.length > 0 ? (
          <div role="status" className="flex flex-col gap-1 text-xs">
            <div className="font-medium text-foreground">Saved, with warnings:</div>
            {warnings.map((w) => (
              <div key={w} className="flex items-start gap-1.5 font-mono text-[var(--amber-ink)]">
                <Icons.warn className="mt-px size-3.5 flex-none" />
                <span className="[overflow-wrap:anywhere]">{w}</span>
              </div>
            ))}
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={saving}>
          {warnings.length > 0 && !dirty ? 'Close' : 'Cancel'}
        </Button>
        <Button onClick={() => void save()} disabled={loading || saving || loadFailed || !dirty}>
          {saving ? 'Saving…' : text.trim() === '' && stored !== null ? 'Clear' : 'Save'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
