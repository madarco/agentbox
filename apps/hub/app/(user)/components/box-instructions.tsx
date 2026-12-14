'use client';

// Your own box instructions: Markdown appended to the system prompt of every
// box you own. The card shows the current text; editing happens in a dialog.
// Every person edits only their own, so no settings permission gates it.
import { useEffect, useState } from 'react';
import type { BoxInstructionsView } from '@agentbox/hub-api';
import { Icons } from '@/components/icons';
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
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { hubRpc } from '@/lib/orpc-client';

const errorOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const PLACEHOLDER = '- Run builds one at a time.\n- Never push to main; open a pull request.';

export function BoxInstructionsCard() {
  const [view, setView] = useState<BoxInstructionsView | null | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    hubRpc.system.settings
      .boxInstructions()
      .then((v) => {
        if (alive) setView(v);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setView(null);
        setError(`Could not read your box instructions: ${errorOf(e)}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  /** True once the hub stored it. */
  const save = async (text: string | null): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      setView(await hubRpc.system.settings.setBoxInstructions({ text }));
      return true;
    } catch (e) {
      setError(errorOf(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const loading = view === undefined;
  const text = view?.text ?? null;
  const mine = view?.scope !== 'hub';

  return (
    <Card className="overflow-hidden p-5">
      <div className="flex items-start gap-4 max-sm:flex-col">
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-semibold">Your box instructions</div>
          <div className="mt-0.5 text-[12.5px] text-muted-foreground">
            Added to the system prompt of every agent (Claude Code, Codex, OpenCode, Pi, OpenClaw)
            in every box {mine ? 'you own' : 'on this hub'}, after the box facts: house rules, how
            you like to work. New boxes get them when they are created; a running box with{' '}
            <span className="font-mono">agentbox instructions apply &lt;box&gt;</span>.
          </div>
          <div className="mt-3 text-[13px]">
            {loading ? (
              <span className="text-muted-foreground">Loading…</span>
            ) : text ? (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 font-mono text-[12px]">
                {text}
              </pre>
            ) : (
              <span className="text-[12.5px] text-muted-foreground">None set.</span>
            )}
          </div>
        </div>
        <div className="flex flex-none items-center gap-2">
          {text ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => void save(null)}
            >
              Clear
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading || saving || view === null}
            onClick={() => {
              setError(null);
              setEditing(true);
            }}
          >
            <Icons.pencil /> {text ? 'Edit' : 'Add instructions'}
          </Button>
        </div>
      </div>
      {error && !editing ? (
        <div className="mt-3 text-[12.5px] text-destructive">{error}</div>
      ) : null}
      {editing && view ? (
        <InstructionsDialog
          initial={text ?? ''}
          maxBytes={view.maxBytes}
          saving={saving}
          error={error}
          onClose={() => {
            setEditing(false);
            setError(null);
          }}
          onSave={async (next) => {
            if (await save(next)) setEditing(false);
          }}
        />
      ) : null}
    </Card>
  );
}

function InstructionsDialog({
  initial,
  maxBytes,
  saving,
  error,
  onClose,
  onSave,
}: {
  initial: string;
  maxBytes: number;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (text: string | null) => Promise<void>;
}) {
  const [text, setText] = useState(initial);
  const bytes = new TextEncoder().encode(text).length;
  // The size here; the hub checks the rest (plain text only) and says why.
  const problem = bytes > maxBytes ? `At most ${String(maxBytes)} bytes (16 KiB).` : null;
  const dirty = text.trim() !== initial;

  return (
    <Dialog onClose={saving ? () => {} : onClose}>
      <DialogHeader>
        <DialogIcon>
          <Icons.file />
        </DialogIcon>
        <div>
          <DialogTitle>Your box instructions</DialogTitle>
          <DialogDescription>Markdown, appended under “Your own instructions”</DialogDescription>
        </div>
      </DialogHeader>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) void onSave(text.trim() ? text : null);
        }}
      >
        <DialogBody className="grid gap-2">
          <Label htmlFor="box-instructions-text">Instructions</Label>
          <Textarea
            id="box-instructions-text"
            value={text}
            disabled={saving}
            placeholder={PLACEHOLDER}
            rows={12}
            autoFocus
            className="font-mono text-[12.5px]"
            onChange={(e) => setText(e.target.value)}
          />
          <div
            className={`text-right font-mono text-[11px] ${bytes > maxBytes ? 'text-destructive' : 'text-muted-foreground'}`}
          >
            {bytes} / {maxBytes} bytes
          </div>
          {problem || error ? (
            <div className="text-[12.5px] text-destructive">{problem ?? error}</div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={saving || !dirty || problem !== null}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
