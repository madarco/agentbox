/**
 * `agentbox bench` — lab benchmark runs (docs/bench-lab-plan.md, Phase 1): the
 * hub creates boxes across a matrix of providers, sizes and locations, measures
 * each one (create steps, one claude turn, work score, disk probe, list price) and
 * destroys it. A client of `/api/v1/bench/lab/*`: the hub's worker does the work.
 */
import { log } from '@agentbox/cli-kit';
import { Command } from 'commander';
import { withHubClient, type WithHubOptions } from '../control-plane/with-hub.js';
import { renderTable } from '../lib/text-table.js';

interface LabCellSpec {
  provider: string;
  size?: string;
  location?: string;
}

interface LabPlan {
  matrix: string;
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

interface LabRunView extends LabRun {
  cells: LabCell[];
}

interface CommonOpts {
  local?: boolean;
  json?: boolean;
}

const hubOf = (o: CommonOpts): WithHubOptions => (o.local ? { preferLocal: true } : {});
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
}

function printPlan(p: LabPlan): void {
  process.stdout.write(`matrix ${p.matrix}: ${String(p.cells.length)} box(es)\n`);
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
      await withHubClient(hubOf(opts), async (client) => {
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
    await withHubClient(hubOf(opts), async (client) => {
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
    await withHubClient(hubOf(opts), async (client) => {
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
    await withHubClient(hubOf(opts), async (client) => {
      await client.benchLab('POST', `/${encodeURIComponent(id)}/cancel`);
      log.info(`Run ${id} cancelled; its running boxes finish and are destroyed.`);
    });
  });

export const benchCommand = new Command('bench')
  .description(
    'Lab benchmark runs: the hub creates, measures and destroys boxes across providers, sizes and locations',
  )
  .addCommand(runCommand)
  .addCommand(lsCommand)
  .addCommand(showCommand)
  .addCommand(cancelCommand);
