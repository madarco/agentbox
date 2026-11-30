/**
 * `agentbox bench`: lab benchmark runs (docs/bench-lab-plan.md). The hub creates
 * boxes across a matrix of providers, sizes and locations, measures each one
 * (create steps, one claude turn, work score, disk probe, list price) and
 * destroys it; a client of `/api/v1/bench/lab/*`, the hub's worker does the
 * work. Owner-only: hidden from help and refused unless `AGENTBOX_BENCH_LAB=1`
 * (env or ~/.agentbox/secrets.env).
 */
import { log } from '@agentbox/cli-kit';
import { Command } from 'commander';
import { benchLabEnabled } from '@agentbox/sandbox-core';
import { withHubClient, type WithHubOptions } from '../control-plane/with-hub.js';
import { HubApiError, type HubApiClient } from '../control-plane/hub-api-client.js';
import { readPastedSecret } from '../lib/account-login.js';
import { renderTable } from '../lib/text-table.js';

interface LabCellSpec {
  provider: string;
  size?: string;
  location?: string;
}

interface LabPlan {
  matrix: string;
  role?: 'server' | 'local';
  cells: LabCellSpec[];
  skipped: Array<{ cell: string; reason: string }>;
  estimateUsd: number;
  unpriced: string[];
}

interface LabRun {
  id: string;
  trigger: string;
  matrix: string;
  skipped: Array<{ cell: string; reason: string }>;
  state: string;
  createdAt: number;
  finishedAt?: number;
  error?: string;
}

interface LabCell {
  n: number;
  provider: string;
  size?: string;
  location?: string;
  boxName: string;
  state: string;
  destroyError?: string;
  result?: {
    create: { ok: boolean; durationMs?: number; errorCategory?: string; error?: string };
    size?: string;
    location?: string;
    workScore?: number;
    io?: { w: number; r?: number };
    turn?: { model: string | null; tps: number; outputTokens: number };
    apiErrors: Record<string, number>;
    price?: { usdPerHour: number };
    lifetimeMs?: number;
    timedOut: string[];
  };
}

interface LabSendView {
  state: string;
  attempts: number;
  bytes?: number;
  sentAt?: string;
  nextAttemptAt?: string;
  replaced?: boolean;
  lastError?: string;
  site?: string;
}

interface LabRunView extends LabRun {
  cells: LabCell[];
  submission?: LabSendView;
}

/** One line on where the run's data went (agent-box.sh/bench). */
function sendLine(v: LabSendView): string {
  const at = (iso?: string): string => (iso ? iso.slice(0, 16).replace('T', ' ') + ' UTC' : '');
  switch (v.state) {
    case 'sent':
      return `sent to ${v.site ?? 'the site'} ${at(v.sentAt)}${v.replaced ? ' (replaced an earlier copy)' : ''}, ${String(v.bytes ?? 0)} bytes`;
    case 'pending':
      return `not sent yet (${String(v.attempts)} attempt${v.attempts === 1 ? '' : 's'})${v.lastError ? `: ${v.lastError}` : ''}${v.nextAttemptAt ? `; next try ${at(v.nextAttemptAt)}` : ''}`;
    case 'not-built':
      return 'not built yet (built a few minutes after the run ends)';
    default:
      return `${v.state}${v.lastError ? `: ${v.lastError}` : ''}`;
  }
}

interface CommonOpts {
  local?: boolean;
  json?: boolean;
}

const hubOf = (o: CommonOpts): WithHubOptions => (o.local ? { preferLocal: true } : {});

/**
 * Run against the hub; a hub without the lab switch answers every lab route
 * with a bare 404 `not found`, which says nothing on its own.
 */
async function withLab(o: CommonOpts, fn: (client: HubApiClient) => Promise<void>): Promise<void> {
  await withHubClient(hubOf(o), async (client) => {
    try {
      await fn(client);
    } catch (e) {
      if (e instanceof HubApiError && e.status === 404 && e.message === 'not found') {
        throw new Error('lab runs are not enabled on that hub');
      }
      throw e;
    }
  });
}
const out = (v: unknown): void => void process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
const label = (c: LabCellSpec): string =>
  `${c.provider}${c.size ? `:${c.size}` : ''}${c.location ? `@${c.location}` : ''}`;
const when = (ms: number | undefined): string =>
  ms === undefined ? '-' : new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

function secs(ms: number | undefined): string {
  if (ms === undefined) return '-';
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)}m`;
}

function cellRow(c: LabCell): string[] {
  const r = c.result;
  const where = [r?.size ?? c.size, r?.location ?? c.location].filter(Boolean).join(' @ ');
  const errors = r ? Object.entries(r.apiErrors).map(([k, n]) => `${k}:${String(n)}`) : [];
  return [
    String(c.n),
    c.provider,
    where || 'default',
    c.state === 'leaked' ? `LEAKED` : c.state,
    r ? (r.create.ok ? secs(r.create.durationMs) : (r.create.errorCategory ?? 'failed')) : '-',
    r?.workScore !== undefined ? String(Math.round(r.workScore)) : '-',
    r?.io
      ? `${String(Math.round(r.io.w))}/${r.io.r !== undefined ? String(Math.round(r.io.r)) : '-'}`
      : '-',
    r?.turn ? `${String(r.turn.tps)}` : '-',
    errors.join(' ') || '-',
    r?.price ? `$${r.price.usdPerHour.toFixed(3)}` : '-',
  ];
}

const CELL_HEADERS = [
  '#',
  'PROVIDER',
  'SIZE @ LOCATION',
  'STATE',
  'BOOT',
  'WORK',
  'DISK MB/s W/R',
  'TOK/S',
  'API ERRORS',
  '$/H',
];

function printRun(run: LabRunView): void {
  process.stdout.write(
    `run ${run.id}  ${run.state}  matrix ${run.matrix}  started ${when(run.createdAt)}${run.finishedAt ? `  finished ${when(run.finishedAt)}` : ''}\n`,
  );
  if (run.error) log.warn(run.error);
  if (run.cells.length > 0) {
    process.stdout.write('\n');
    renderTable(CELL_HEADERS, run.cells.map(cellRow));
  }
  for (const c of run.cells) {
    if (c.state === 'leaked') {
      log.warn(
        `${c.boxName} (${c.provider}) was not destroyed: ${c.destroyError ?? ''}. The hub retries hourly.`,
      );
    } else if (c.result && !c.result.create.ok && c.result.create.error) {
      process.stdout.write(`  #${String(c.n)} ${c.provider}: ${c.result.create.error}\n`);
    } else if (c.result?.timedOut.length) {
      process.stdout.write(
        `  #${String(c.n)} ${c.provider}: no ${c.result.timedOut.join(', ')} in time\n`,
      );
    }
  }
  for (const s of run.skipped) process.stdout.write(`  skipped ${s.cell}: ${s.reason}\n`);
  if (run.submission) process.stdout.write(`\nsite: ${sendLine(run.submission)}\n`);
}

function printPlan(p: LabPlan): void {
  process.stdout.write(
    `matrix ${p.matrix}: ${String(p.cells.length)} box(es)${p.role ? ` (this hub is a ${p.role === 'server' ? 'server: cloud cells' : 'local hub: docker and plugin cells'})` : ''}\n`,
  );
  for (const c of p.cells) process.stdout.write(`  ${label(c)}\n`);
  for (const s of p.skipped) process.stdout.write(`  skipped ${s.cell}: ${s.reason}\n`);
  process.stdout.write(
    `list-price estimate: $${p.estimateUsd.toFixed(2)} per run (Hetzner bills each started hour; the others about 10 minutes per box)${p.unpriced.length ? `; unpriced: ${p.unpriced.join(', ')}` : ''}\n`,
  );
}

const TERMINAL = new Set(['done', 'cancelled', 'interrupted']);

const runCommand = new Command('run')
  .description('Start a lab run on the hub: create, measure and destroy one box per matrix cell')
  .option(
    '--matrix <spec>',
    'a preset (smoke, standard, full) or provider[:size][@location] cells, comma-separated (default: bench.lab.matrix)',
  )
  .option('--providers <ids>', 'only these providers, comma-separated')
  .option('--dry-run', 'print the cells, the skipped ones and the cost estimate; create nothing')
  .option('--wait', 'follow the run until it ends')
  .option('--local', "use this machine's hub instead of the configured one")
  .option('--json', 'print the JSON the hub answered')
  .action(
    async (
      opts: CommonOpts & { matrix?: string; providers?: string; dryRun?: boolean; wait?: boolean },
    ) => {
      await withLab(opts, async (client) => {
        const body: Record<string, unknown> = {
          ...(opts.matrix ? { matrix: opts.matrix } : {}),
          ...(opts.providers
            ? {
                providers: opts.providers
                  .split(',')
                  .map((p) => p.trim())
                  .filter(Boolean),
              }
            : {}),
        };
        if (opts.dryRun) {
          const r = await client.benchLab<{ plan: LabPlan }>('POST', '', { ...body, dryRun: true });
          if (opts.json) out(r);
          else printPlan(r.plan);
          return;
        }
        let { run } = await client.benchLab<{ run: LabRunView }>('POST', '', body);
        if (!opts.wait) {
          if (opts.json) out({ run });
          else {
            printRun(run);
            process.stdout.write(`\nFollow it: agentbox bench show ${run.id}\n`);
          }
          return;
        }
        let lastLine = '';
        while (!TERMINAL.has(run.state)) {
          const line = run.cells.map((c) => c.state[0]).join('');
          if (!opts.json && line !== lastLine) {
            process.stdout.write(
              `${new Date().toISOString().slice(11, 19)}  ${run.cells.filter((c) => ['done', 'failed', 'leaked', 'cancelled'].includes(c.state)).length}/${String(run.cells.length)} cells finished\n`,
            );
            lastLine = line;
          }
          await new Promise((r) => setTimeout(r, 10_000));
          run = (
            await client.benchLab<{ run: LabRunView }>('GET', `/${encodeURIComponent(run.id)}`)
          ).run;
        }
        if (opts.json) out({ run });
        else {
          process.stdout.write('\n');
          printRun(run);
        }
        if (run.cells.some((c) => c.state === 'leaked')) process.exitCode = 1;
      });
    },
  );

const lsCommand = new Command('ls')
  .description('List the lab runs the hub made, newest first')
  .option('--limit <n>', 'how many (default 20)')
  .option('--local', "use this machine's hub instead of the configured one")
  .option('--json', 'print the JSON the hub answered')
  .action(async (opts: CommonOpts & { limit?: string }) => {
    await withLab(opts, async (client) => {
      const r = await client.benchLab<{ runs: LabRun[] }>(
        'GET',
        opts.limit ? `?limit=${encodeURIComponent(opts.limit)}` : '',
      );
      if (opts.json) return out(r);
      if (r.runs.length === 0) {
        log.info('No lab run yet. Start one: agentbox bench run --dry-run');
        return;
      }
      renderTable(
        ['RUN', 'STATE', 'TRIGGER', 'MATRIX', 'STARTED', 'FINISHED'],
        r.runs.map((x) => [
          x.id,
          x.state,
          x.trigger,
          x.matrix,
          when(x.createdAt),
          when(x.finishedAt),
        ]),
      );
    });
  });

const showCommand = new Command('show')
  .description("One lab run's boxes and what each measured")
  .argument('<run>', 'run id')
  .option('--local', "use this machine's hub instead of the configured one")
  .option('--json', 'print the JSON the hub answered')
  .action(async (id: string, opts: CommonOpts) => {
    await withLab(opts, async (client) => {
      const r = await client.benchLab<{ run: LabRunView }>('GET', `/${encodeURIComponent(id)}`);
      if (opts.json) return out(r);
      printRun(r.run);
    });
  });

const cancelCommand = new Command('cancel')
  .description('Stop a running lab run; boxes already started are still destroyed')
  .argument('<run>', 'run id')
  .option('--local', "use this machine's hub instead of the configured one")
  .action(async (id: string, opts: CommonOpts) => {
    await withLab(opts, async (client) => {
      await client.benchLab('POST', `/${encodeURIComponent(id)}/cancel`);
      log.info(`Run ${id} cancelled; its running boxes finish and are destroyed.`);
    });
  });

interface LabScheduleView {
  schedule: string;
  at: number;
  nextRunAt: string | null;
  due?: boolean;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastError: string | null;
}

function printSchedule(v: LabScheduleView): void {
  const hh = `${String(v.at).padStart(2, '0')}:00 UTC`;
  process.stdout.write(
    v.schedule === 'off'
      ? 'schedule  off\n'
      : `schedule  ${v.schedule} at ${hh}${v.schedule === 'monthly' ? ' on the 1st' : ''}\n`,
  );
  if (v.nextRunAt) {
    process.stdout.write(
      `next run  ${v.nextRunAt.slice(0, 16).replace('T', ' ')} UTC${v.due ? ' (missed; starts within minutes)' : ''}\n`,
    );
  }
  if (v.lastRunAt) {
    process.stdout.write(
      `last run  ${v.lastRunAt.slice(0, 16).replace('T', ' ')} UTC${v.lastRunId ? ` (run ${v.lastRunId})` : ''}\n`,
    );
  }
  if (v.lastError) log.warn(`the last scheduled run did not start: ${v.lastError}`);
}

const scheduleCommand = new Command('schedule')
  .description('Show or set when the hub runs the lab on its own (off, daily, monthly)')
  .argument('[when]', 'off, daily or monthly (omit to show the current schedule)')
  .option('--at <hour>', 'UTC hour the run starts, 0-23 (default 3)')
  .option('--local', "use this machine's hub instead of the configured one")
  .option('--json', 'print the JSON the hub answered')
  .action(async (when: string | undefined, opts: CommonOpts & { at?: string }) => {
    if (when !== undefined && !['off', 'daily', 'monthly'].includes(when)) {
      throw new Error(`schedule must be off, daily or monthly (got "${when}")`);
    }
    const at = opts.at === undefined ? undefined : Number(opts.at);
    if (at !== undefined && (!Number.isInteger(at) || at < 0 || at > 23)) {
      throw new Error('--at must be a UTC hour from 0 to 23');
    }
    if (when === undefined && at !== undefined) {
      throw new Error('--at needs a schedule: agentbox bench schedule daily --at 4');
    }
    await withLab(opts, async (client) => {
      const v = await client.benchLabSchedule<LabScheduleView>(
        when ? { schedule: when, ...(at !== undefined ? { at } : {}) } : undefined,
      );
      if (opts.json) return out(v);
      printSchedule(v);
      if (when && when !== 'off') {
        process.stdout.write(
          'Each run creates and destroys real boxes at list prices: agentbox bench run --dry-run shows the estimate.\n',
        );
      }
    });
  });

const sendCommand = new Command('send')
  .description('Post a finished run to agent-box.sh/bench now (again, if it was sent)')
  .argument('<run>', 'run id')
  .option('--local', "use this machine's hub instead of the configured one")
  .option('--json', 'print the JSON the hub answered')
  .action(async (id: string, opts: CommonOpts) => {
    await withLab(opts, async (client) => {
      const r = await client.benchLab<{ submission: LabSendView }>(
        'POST',
        `/${encodeURIComponent(id)}/send`,
      );
      if (opts.json) return out(r);
      process.stdout.write(`${sendLine(r.submission)}\n`);
      if (r.submission.state !== 'sent') process.exitCode = 1;
    });
  });

const tokenCommand = new Command('token')
  .description("Show, set or clear the hub's token for posting lab runs (never printed)")
  .argument('[action]', 'status (default), set (reads stdin or asks) or clear')
  .option('--local', "use this machine's hub instead of the configured one")
  .action(async (action: string | undefined, opts: CommonOpts) => {
    const what = action ?? 'status';
    if (!['status', 'set', 'clear'].includes(what)) {
      throw new Error(`token takes status, set or clear (got "${what}")`);
    }
    // Stdin or a hidden prompt, never argv (shell history, ps).
    const token = what === 'set' ? await readPastedSecret('lab token') : undefined;
    if (what === 'set' && !token) throw new Error('no token given');
    await withLab(opts, async (client) => {
      const r =
        what === 'status'
          ? await client.benchLabToken<{ set: boolean }>('GET')
          : what === 'set'
            ? await client.benchLabToken<{ set: boolean }>('PUT', token!)
            : await client.benchLabToken<{ set: boolean }>('DELETE');
      process.stdout.write(
        r.set
          ? "lab token: set (in the hub machine's ~/.agentbox/secrets.env)\n"
          : 'lab token: not set; lab runs stay on the hub\n',
      );
    });
  });

export const benchCommand = new Command('bench')
  .description(
    'Lab benchmark runs: the hub creates, measures and destroys boxes across providers, sizes and locations',
  )
  .addCommand(runCommand)
  .addCommand(lsCommand)
  .addCommand(showCommand)
  .addCommand(cancelCommand)
  .addCommand(scheduleCommand)
  .addCommand(sendCommand)
  .addCommand(tokenCommand)
  .hook('preAction', () => {
    if (!benchLabEnabled()) {
      process.stderr.write('agentbox bench is not available.\n');
      process.exit(1);
    }
  });
