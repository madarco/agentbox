'use client';

// The Benchmarks page's "Share anonymous data" (docs/sandbox-benchmark-plan.md,
// Phase 5): what the opt-in benchmark sends and what it never sends, the exact
// JSON of the next run (from /perf/share/preview, collapsed), and the on/off
// setting (`bench.share` in the hub machine's global config). Turning it off can
// also delete what was already sent. Calls the benchmarks contract through the
// typed RPC client (lib/orpc-client.ts).

import { useState } from 'react';
import { BENCH_MIN_SUBMITTERS } from '@agentbox/usage-view';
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
import { Icons } from '@/components/icons';
import { Select } from '@/components/ui/select';
import { DeniedNote, useDenied } from '@/app/(iam)/components/identity';
import { hubRpc } from '@/lib/orpc-client';

/** The parts of `GET /api/v1/perf/share/preview` the dialog reads. */
export interface BenchPreview {
  share: 'on' | 'off';
  endpoint: string | null;
  endpointError?: string;
  lastRunAt: string | null;
  lastError: string | null;
  sentDays: string[];
  submissions: unknown[];
  bytes: number;
}

const when = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

const host = (url: string | null): string => {
  if (!url) return 'agent-box.sh';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const kb = (bytes: number): string =>
  bytes < 1024 ? `${String(bytes)} bytes` : `${(bytes / 1024).toFixed(1)} KB`;

export function BenchShareDialog({
  preview,
  onClose,
  onChanged,
}: {
  preview: BenchPreview;
  onClose: () => void;
  /** Called after a change was saved, to reload the preview. */
  onChanged: () => void;
}) {
  const [share, setShare] = useState<'on' | 'off'>(preview.share);
  const [alsoDelete, setAlsoDelete] = useState(false);
  const denied = useDenied('manageBenchmarks');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const site = host(preview.endpoint);
  const turningOff = preview.share === 'on' && share === 'off';
  const changed = share !== preview.share || (share === 'off' && alsoDelete);

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (share !== preview.share) {
        await hubRpc.benchmarks.setShare({ share });
      }
      if (share === 'off' && alsoDelete) {
        const r = (await hubRpc.benchmarks.deleteShares()) as {
          deleted: string[];
          failed: string[];
        };
        onChanged();
        if (r.failed.length > 0) {
          setNotice(
            `Sharing is off. ${String(r.failed.length)} of ${String(r.deleted.length + r.failed.length)} monthly submissions could not be deleted yet; try again later.`,
          );
          setAlsoDelete(false);
          return;
        }
      } else {
        onChanged();
      }
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // The setting may have been written before the delete failed.
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} className="max-w-[600px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.share />
        </DialogIcon>
        <div className="min-w-0 pr-8">
          <DialogTitle>Share anonymous benchmark data</DialogTitle>
          <DialogDescription>
            {preview.share === 'on' ? 'On' : 'Off'} · sends to {site}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-4 text-[13px] leading-relaxed">
        <p>
          When this is on, the hub sends a daily summary of how its boxes perform to{' '}
          <a
            href="https://agent-box.sh/bench"
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            agent-box.sh/bench
          </a>
          , a public comparison of sandbox providers.{' '}
          {BENCH_MIN_SUBMITTERS > 1
            ? `A number appears there only once at least ${BENCH_MIN_SUBMITTERS} hubs report it.`
            : "While few hubs share, a number appears there as soon as one hub reports it, so your hub's numbers can show on their own."}
        </p>
        <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
          <div>
            <div className="mb-1 font-medium">What is sent</div>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              <li>Boot times and create failures</li>
              <li>Agent tokens per second and model API errors</li>
              <li>CPU steal, throttling and pressure</li>
              <li>CPU work score and disk speed</li>
              <li>Provider, size, location, agent and model of each</li>
              <li>A random id that changes every month</li>
            </ul>
          </div>
          <div>
            <div className="mb-1 font-medium">What is never sent</div>
            <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
              <li>Box, project, repo, branch or session names</li>
              <li>Host or user names, paths or ids</li>
              <li>Prompts, code or transcripts</li>
              <li>Any time finer than the day</li>
            </ul>
          </div>
        </div>
        <p className="text-muted-foreground">
          Only totals and histograms of complete UTC days leave the hub. Details are in the{' '}
          <a
            href="https://agent-box.sh/docs/benchmark"
            target="_blank"
            rel="noreferrer"
            className="text-primary underline-offset-2 hover:underline"
          >
            benchmark docs
          </a>
          .
        </p>

        <details className="rounded-lg border border-border bg-background">
          <summary className="cursor-pointer select-none px-3 py-2 font-medium">
            Show the exact data the next run would send
            <span className="ml-2 font-mono text-[11px] font-normal text-muted-foreground">
              {preview.submissions.length === 0 ? 'nothing yet' : kb(preview.bytes)}
            </span>
          </summary>
          <div className="border-t border-border px-3 py-2">
            {preview.submissions.length === 0 ? (
              <p className="text-muted-foreground">
                Nothing to send: there is no complete day of new data yet.
              </p>
            ) : (
              <pre className="max-h-[320px] overflow-auto whitespace-pre font-mono text-[11px] leading-snug">
                {JSON.stringify(preview.submissions, null, 2)}
              </pre>
            )}
            {preview.sentDays.length > 0 ? (
              <p className="mt-2 text-[12px] text-muted-foreground">
                Already sent and unchanged, so left out: {preview.sentDays.join(', ')}.
              </p>
            ) : null}
          </div>
        </details>

        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="bench-share" className="font-medium">
            Sharing
          </label>
          <Select
            id="bench-share"
            value={share}
            onChange={(e) => setShare(e.target.value as 'on' | 'off')}
            disabled={busy || Boolean(denied)}
            wrapperClassName="w-[220px]"
          >
            <option value="off">Off, send nothing</option>
            <option value="on">On, send once a day</option>
          </Select>
        </div>
        {share === 'off' && (turningOff || preview.lastRunAt) ? (
          <label className="flex cursor-pointer items-start gap-2">
            <input
              type="checkbox"
              className="mt-[3px] accent-[hsl(var(--primary))]"
              checked={alsoDelete}
              onChange={(e) => setAlsoDelete(e.target.checked)}
              disabled={busy || Boolean(denied)}
            />
            <span>Also delete what this hub already sent to {site}</span>
          </label>
        ) : null}
        {share === 'on' && preview.share === 'off' ? (
          <p className="text-muted-foreground">The first send runs within the hour.</p>
        ) : null}
        <p className="font-mono text-[11.5px] text-muted-foreground">
          {preview.lastRunAt ? `Last sent ${when(preview.lastRunAt)}` : 'Never sent'}
          {preview.lastError ? ` · last error: ${preview.lastError}` : ''}
          {preview.endpointError ? ` · endpoint: ${preview.endpointError}` : ''}
        </p>
        <DeniedNote permission="manageBenchmarks" />
        {notice ? <p className="text-[var(--amber)]">{notice}</p> : null}
        {error ? <p className="text-destructive">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          {notice ? 'Close' : 'Cancel'}
        </Button>
        <Button
          type="button"
          onClick={() => void save()}
          disabled={busy || !changed || Boolean(denied)}
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
