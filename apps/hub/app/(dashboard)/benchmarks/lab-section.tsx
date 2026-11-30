'use client';

// The Benchmarks page's Lab section (docs/bench-lab-plan.md, Phase 2): the lab
// runs this hub made, one run's boxes and what each measured, the schedule, and
// "Run now" with the dry-run preview first (the cells, what is skipped, the
// list-price estimate). PURE REST CLIENT over /api/v1/bench/lab/*.

import { useCallback, useEffect, useState } from 'react';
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
import { Icons } from '@/components/icons';
import { Select } from '@/components/ui/select';
import { EmptyBox } from '../boxes/components/empty-box';
import { SectionLabel } from '../boxes/components/section-label';

type CellState =
  | 'pending'
  | 'creating'
  | 'measuring'
  | 'destroying'
  | 'done'
  | 'failed'
  | 'leaked'
  | 'cancelled';

interface LabRun {
  id: string;
  trigger: 'manual' | 'schedule';
  matrix: string;
  skipped: Array<{ cell: string; reason: string }>;
  state: 'running' | 'done' | 'cancelled' | 'interrupted';
  createdAt: number;
  finishedAt?: number;
  error?: string;
  counts?: Partial<Record<CellState, number>> & { total: number };
  /** Where the run's data went (Phase 3): a state in the list, the full view on one run. */
  submission?: string | LabSendView;
}

interface LabSendView {
  state: string;
  attempts: number;
  bytes?: number;
  sentAt?: string;
  nextAttemptAt?: string;
  lastError?: string;
  site?: string;
}

const SEND_LABEL: Record<string, string> = {
  sent: 'sent',
  pending: 'not sent yet',
  'not-built': '-',
  empty: 'nothing to send',
  refused: 'refused',
  invalid: 'invalid',
  expired: 'expired',
};

interface LabCell {
  n: number;
  provider: string;
  size?: string;
  location?: string;
  boxName: string;
  state: CellState;
  destroyError?: string;
  result?: {
    create: { ok: boolean; durationMs?: number; errorCategory?: string; error?: string };
    size?: string;
    location?: string;
    workScore?: number;
    io?: { w: number; r?: number };
    turn?: { model: string | null; tps: number; outputTokens: number; durationMs: number };
    apiErrors: Record<string, number>;
    price?: { usdPerHour: number };
    lifetimeMs?: number;
    timedOut: string[];
  };
}

interface LabSchedule {
  schedule: 'off' | 'daily' | 'monthly';
  at: number;
  nextRunAt: string | null;
  due?: boolean;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastError: string | null;
}

interface LabPlan {
  matrix: string;
  role?: 'server' | 'local';
  cells: Array<{ provider: string; size?: string; location?: string }>;
  skipped: Array<{ cell: string; reason: string }>;
  estimateUsd: number;
  unpriced: string[];
}

async function call<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    ...(body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const json = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!r.ok) throw new Error(json.error?.message ?? `request failed (${String(r.status)})`);
  return json;
}

// UTC throughout, labelled: the schedule's hour picker is in UTC.
const when = (ms: number | string): string =>
  `${new Date(ms).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  })} UTC`;

const secs = (ms: number | undefined): string =>
  ms === undefined
    ? '-'
    : ms >= 60_000
      ? `${(ms / 60_000).toFixed(1)} min`
      : `${(ms / 1000).toFixed(1)} s`;

const cellLabel = (c: { provider: string; size?: string; location?: string }): string =>
  `${c.provider}${c.size ? ` · ${c.size}` : ''}${c.location ? ` · ${c.location}` : ''}`;

const STATE_STYLE: Record<string, string> = {
  done: 'bg-[var(--green-soft)] text-[var(--green-ink)]',
  failed: 'bg-red-500/10 text-red-500',
  leaked: 'bg-red-500/15 font-semibold text-red-500',
  running: 'bg-secondary text-foreground',
  interrupted: 'bg-[var(--amber)]/15 text-[var(--amber)]',
};

function StateTag({ state }: { state: string }) {
  return (
    <span
      className={`rounded px-1.5 py-px font-mono text-[10.5px] ${STATE_STYLE[state] ?? 'bg-secondary text-muted-foreground'}`}
    >
      {state}
    </span>
  );
}

const head = 'text-left font-mono text-[11px] uppercase text-[var(--faint)]';

export function LabSection() {
  const [runs, setRuns] = useState<LabRun[] | null>(null);
  const [schedule, setSchedule] = useState<LabSchedule | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  const load = useCallback(async () => {
    try {
      const [r, s] = await Promise.all([
        call<{ runs: LabRun[] }>('GET', '/api/v1/bench/lab/runs?limit=10'),
        call<LabSchedule>('GET', '/api/v1/bench/lab/schedule'),
      ]);
      setRuns(r.runs);
      setSchedule(s);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  const running = runs?.some((r) => r.state === 'running') ?? false;
  useEffect(() => {
    void load();
    // Faster while a run is going, so its boxes visibly move.
    const t = setInterval(() => void load(), running ? 10_000 : 60_000);
    return () => clearInterval(t);
  }, [load, running]);
  const shown = selected ?? runs?.[0]?.id ?? null;

  return (
    <>
      <SectionLabel
        right={
          runs ? (
            <Button
              size="sm"
              variant="outline"
              disabled={running}
              onClick={() => setPlanOpen(true)}
            >
              <Icons.play />
              {running ? 'Running…' : 'Run now'}
            </Button>
          ) : null
        }
      >
        Lab runs
      </SectionLabel>
      <p className="-mt-1 mb-3 max-w-[52rem] text-[12.5px] text-muted-foreground">
        The hub creates one box per cell of a matrix of providers, sizes and locations, runs one
        short claude turn in it, waits for its CPU score and disk test, and destroys it. Lab boxes
        are kept out of the anonymous data this hub shares.
      </p>
      {error && !runs ? (
        <EmptyBox>
          <div>Lab runs are not available on this hub.</div>
          <div className="mt-1.5 font-mono text-xs text-red-400">{error}</div>
        </EmptyBox>
      ) : !runs || !schedule ? (
        <div className="text-sm text-muted-foreground">Loading…</div>
      ) : (
        <div className="flex flex-col gap-3">
          <ScheduleCard schedule={schedule} onChanged={load} />
          {runs.length === 0 ? (
            <EmptyBox icon={Icons.zap}>
              <div>No lab run yet.</div>
              <div className="mt-1.5 max-w-[34rem] text-xs text-muted-foreground">
                Run now shows what a run would create and its cost before it starts. Or from a
                shell: <code>agentbox bench run --dry-run</code>.
              </div>
            </EmptyBox>
          ) : (
            <>
              <RunsTable runs={runs} selected={shown} onSelect={setSelected} />
              {shown ? <RunDetail id={shown} live={running} /> : null}
            </>
          )}
        </div>
      )}
      {planOpen ? (
        <RunNowDialog
          onClose={() => setPlanOpen(false)}
          onStarted={(id) => {
            setPlanOpen(false);
            setSelected(id);
            void load();
          }}
        />
      ) : null}
    </>
  );
}

function ScheduleCard({ schedule, onChanged }: { schedule: LabSchedule; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(next: { schedule: LabSchedule['schedule']; at: number }): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await call('PUT', '/api/v1/bench/lab/schedule', next);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 px-5 text-[12.5px]">
      <label htmlFor="lab-schedule" className="font-medium">
        Schedule
      </label>
      <Select
        id="lab-schedule"
        size="sm"
        value={schedule.schedule}
        disabled={busy}
        onChange={(e) =>
          void save({ schedule: e.target.value as LabSchedule['schedule'], at: schedule.at })
        }
        wrapperClassName="w-[150px]"
      >
        <option value="off">Off</option>
        <option value="daily">Daily</option>
        <option value="monthly">Monthly (1st)</option>
      </Select>
      <label htmlFor="lab-at" className="text-muted-foreground">
        at
      </label>
      <Select
        id="lab-at"
        size="sm"
        value={String(schedule.at)}
        disabled={busy}
        onChange={(e) => void save({ schedule: schedule.schedule, at: Number(e.target.value) })}
        wrapperClassName="w-[110px]"
      >
        {Array.from({ length: 24 }, (_, h) => (
          <option key={h} value={String(h)}>
            {String(h).padStart(2, '0')}:00 UTC
          </option>
        ))}
      </Select>
      <span className="text-muted-foreground">
        {schedule.due
          ? `The run due at ${when(schedule.nextRunAt!)} starts within minutes. Each run creates real boxes at list prices.`
          : schedule.nextRunAt
            ? `Next run ${when(schedule.nextRunAt)}. Each run creates real boxes at list prices.`
            : 'Runs only when started.'}
      </span>
      {schedule.lastError ? (
        <span className="w-full text-[var(--amber)]">
          The last scheduled run did not start: {schedule.lastError}
        </span>
      ) : null}
      {error ? <span className="w-full text-destructive">{error}</span> : null}
    </Card>
  );
}

function RunsTable({
  runs,
  selected,
  onSelect,
}: {
  runs: LabRun[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <Card className="overflow-x-auto">
      <table className="w-full text-[12.5px] tabular-nums">
        <thead className={head}>
          <tr>
            <th className="px-5 py-2 font-normal">Run</th>
            <th className="px-2 py-2 font-normal">State</th>
            <th className="px-2 py-2 font-normal">Started</th>
            <th className="px-2 py-2 font-normal">Matrix</th>
            <th className="px-2 py-2 text-right font-normal">Boxes</th>
            <th className="px-2 py-2 text-right font-normal">Measured</th>
            <th className="px-2 py-2 text-right font-normal">Failed</th>
            <th className="px-5 py-2 font-normal">Site</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const leaked = r.counts?.leaked ?? 0;
            return (
              <tr
                key={r.id}
                onClick={() => onSelect(r.id)}
                className={`cursor-pointer border-t border-border/60 hover:bg-secondary/50 ${selected === r.id ? 'bg-secondary/70' : ''}`}
              >
                <td className="px-5 py-1.5 font-mono">{r.id}</td>
                <td className="px-2 py-1.5">
                  <StateTag state={r.state} />
                  {leaked > 0 ? (
                    <span className="ml-1.5">
                      <StateTag state="leaked" />
                    </span>
                  ) : null}
                </td>
                <td className="px-2 py-1.5">
                  {when(r.createdAt)}
                  {r.trigger === 'schedule' ? (
                    <span className="ml-1.5 text-muted-foreground">scheduled</span>
                  ) : null}
                </td>
                <td className="px-2 py-1.5 font-mono text-[11.5px]">{r.matrix}</td>
                <td className="px-2 py-1.5 text-right">{r.counts?.total ?? '-'}</td>
                <td className="px-2 py-1.5 text-right">{r.counts?.done ?? 0}</td>
                <td className="px-2 py-1.5 text-right">{r.counts?.failed ?? 0}</td>
                <td className="px-5 py-1.5 text-muted-foreground">
                  {typeof r.submission === 'string'
                    ? (SEND_LABEL[r.submission] ?? r.submission)
                    : '-'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Card>
  );
}

function RunDetail({ id, live }: { id: string; live: boolean }) {
  const [run, setRun] = useState<(LabRun & { cells: LabCell[] }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    const load = (): void => {
      call<{ run: LabRun & { cells: LabCell[] } }>(
        'GET',
        `/api/v1/bench/lab/runs/${encodeURIComponent(id)}`,
      )
        .then((r) => {
          if (on) {
            setRun(r.run);
            setError(null);
          }
        })
        .catch((e: unknown) => on && setError(e instanceof Error ? e.message : String(e)));
    };
    load();
    const t = live ? setInterval(load, 10_000) : null;
    return () => {
      on = false;
      if (t) clearInterval(t);
    };
  }, [id, live]);
  if (error) return <div className="font-mono text-xs text-red-400">{error}</div>;
  if (!run || run.id !== id) return <div className="text-sm text-muted-foreground">Loading…</div>;
  return (
    <Card className="overflow-x-auto">
      <div className="flex flex-wrap items-center gap-2 px-5 pb-1 pt-3 text-[12.5px]">
        <span className="font-medium">Run {run.id}</span>
        <StateTag state={run.state} />
        {run.finishedAt ? (
          <span className="text-muted-foreground">
            {when(run.createdAt)} to {when(run.finishedAt)}
          </span>
        ) : null}
        {run.error ? <span className="w-full text-[var(--amber)]">{run.error}</span> : null}
        {typeof run.submission === 'object' ? (
          <SendLine runId={run.id} view={run.submission} />
        ) : null}
      </div>
      <table className="w-full text-[12.5px] tabular-nums">
        <thead className={head}>
          <tr>
            <th className="px-5 py-2 font-normal">Box</th>
            <th className="px-2 py-2 font-normal">State</th>
            <th className="px-2 py-2 text-right font-normal">Boot</th>
            <th className="px-2 py-2 text-right font-normal">CPU score</th>
            <th className="px-2 py-2 text-right font-normal">Disk MB/s w / r</th>
            <th className="px-2 py-2 text-right font-normal">Tokens/s</th>
            <th className="px-2 py-2 font-normal">API errors</th>
            <th className="px-5 py-2 text-right font-normal">$/h</th>
          </tr>
        </thead>
        <tbody>
          {run.cells.map((c) => {
            const r = c.result;
            const errors = r ? Object.entries(r.apiErrors) : [];
            const where = {
              provider: c.provider,
              size: r?.size ?? c.size,
              location: r?.location ?? c.location,
            };
            return (
              <tr key={c.n} className="border-t border-border/60 align-top">
                <td className="px-5 py-1.5">
                  <div className="font-medium">{cellLabel(where)}</div>
                  {c.state === 'leaked' ? (
                    <div className="text-[11.5px] text-red-500">
                      {c.boxName} was not destroyed: {c.destroyError}. Retried hourly.
                    </div>
                  ) : r && !r.create.ok && r.create.error ? (
                    <div className="text-[11.5px] text-muted-foreground">{r.create.error}</div>
                  ) : r?.timedOut.length ? (
                    <div className="text-[11.5px] text-muted-foreground">
                      No {r.timedOut.join(', ')} in time
                    </div>
                  ) : null}
                </td>
                <td className="px-2 py-1.5">
                  <StateTag state={c.state} />
                </td>
                <td className="px-2 py-1.5 text-right">
                  {r
                    ? r.create.ok
                      ? secs(r.create.durationMs)
                      : (r.create.errorCategory ?? 'failed')
                    : '-'}
                </td>
                <td className="px-2 py-1.5 text-right">
                  {r?.workScore !== undefined ? Math.round(r.workScore) : '-'}
                </td>
                <td className="px-2 py-1.5 text-right">
                  {r?.io
                    ? `${Math.round(r.io.w)} / ${r.io.r !== undefined ? Math.round(r.io.r) : '-'}`
                    : '-'}
                </td>
                <td
                  className="px-2 py-1.5 text-right"
                  title={
                    r?.turn
                      ? `${String(r.turn.outputTokens)} tokens in ${secs(r.turn.durationMs)}, ${r.turn.model ?? ''}`
                      : ''
                  }
                >
                  {r?.turn ? r.turn.tps : '-'}
                </td>
                <td className="px-2 py-1.5">
                  {errors.length ? errors.map(([k, v]) => `${k} ${String(v)}`).join(', ') : '-'}
                </td>
                <td className="px-5 py-1.5 text-right">
                  {r?.price ? `$${r.price.usdPerHour.toFixed(3)}` : '-'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {run.skipped.length > 0 ? (
        <div className="px-5 pb-3 pt-1 text-[11.5px] text-muted-foreground">
          Skipped: {run.skipped.map((s) => `${s.cell} (${s.reason})`).join('; ')}
        </div>
      ) : null}
    </Card>
  );
}

function RunNowDialog({
  onClose,
  onStarted,
}: {
  onClose: () => void;
  onStarted: (id: string) => void;
}) {
  const [plan, setPlan] = useState<LabPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    call<{ plan: LabPlan }>('POST', '/api/v1/bench/lab/runs', { dryRun: true })
      .then((r) => setPlan(r.plan))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  async function start(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ run: { id: string } }>('POST', '/api/v1/bench/lab/runs', {});
      onStarted(r.run.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return (
    <Dialog onClose={onClose} className="max-w-[560px]">
      <DialogHeader>
        <DialogIcon>
          <Icons.play />
        </DialogIcon>
        <div className="min-w-0 pr-8">
          <DialogTitle>Run the lab now</DialogTitle>
          <DialogDescription>
            {plan
              ? `Matrix ${plan.matrix}${plan.role ? ` · ${plan.role === 'server' ? 'server: cloud cells' : 'local hub: docker and plugin cells'}` : ''}`
              : 'Planning…'}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3 text-[13px] leading-relaxed">
        {!plan && !error ? <p className="text-muted-foreground">Loading the plan…</p> : null}
        {plan ? (
          <>
            <p>
              {plan.cells.length === 1
                ? 'Creates 1 box, measures it and destroys it:'
                : `Creates ${String(plan.cells.length)} boxes, measures each one and destroys it:`}
            </p>
            <ul className="max-h-[220px] list-disc overflow-auto pl-5 font-mono text-[12px]">
              {plan.cells.map((c) => (
                <li key={cellLabel(c)}>{cellLabel(c)}</li>
              ))}
            </ul>
            {plan.skipped.length > 0 ? (
              <p className="text-[12px] text-muted-foreground">
                Skipped: {plan.skipped.map((s) => `${s.cell} (${s.reason})`).join('; ')}
              </p>
            ) : null}
            <p>
              List-price estimate:{' '}
              <span className="font-medium">${plan.estimateUsd.toFixed(2)}</span>
              <span className="text-muted-foreground">
                {' '}
                (Hetzner bills each started hour; the others about 10 minutes a box
                {plan.unpriced.length ? `; no price for ${plan.unpriced.join(', ')}` : ''}). Each
                box also runs one short claude turn on this hub's claude login.
              </span>
            </p>
          </>
        ) : null}
        {error ? <p className="text-destructive">{error}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button
          type="button"
          onClick={() => void start()}
          disabled={busy || !plan || plan.cells.length === 0}
        >
          {busy ? 'Starting…' : 'Start'}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Where the run's data went, and Send now (posts it again; the site replaces a run by id). */
function SendLine({ runId, view }: { runId: string; view: LabSendView }) {
  const [v, setV] = useState(view);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setV(view), [view]);
  const canSend = v.state === 'pending' || v.state === 'sent' || v.state === 'refused';
  async function send(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const r = await call<{ submission: LabSendView }>(
        'POST',
        `/api/v1/bench/lab/runs/${encodeURIComponent(runId)}/send`,
      );
      setV(r.submission);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const text =
    v.state === 'sent'
      ? `Sent to ${v.site ?? 'agent-box.sh'} ${v.sentAt ? when(v.sentAt) : ''}`
      : v.state === 'pending'
        ? `Not sent yet${v.lastError ? `: ${v.lastError}` : ''}${v.nextAttemptAt ? `. Next try ${when(v.nextAttemptAt)}` : ''}`
        : v.state === 'not-built'
          ? 'Sent to the benchmark site a few minutes after the run ends.'
          : `${SEND_LABEL[v.state] ?? v.state}${v.lastError ? `: ${v.lastError}` : ''}`;
  return (
    <span className="flex w-full flex-wrap items-center gap-2 text-muted-foreground">
      <span>{text}</span>
      {canSend ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void send()}>
          {busy ? 'Sending…' : v.state === 'sent' ? 'Send again' : 'Send now'}
        </Button>
      ) : null}
      {error ? <span className="text-destructive">{error}</span> : null}
    </span>
  );
}
