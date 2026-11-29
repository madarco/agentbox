/**
 * `agentbox perf` — what the hub measured (docs/sandbox-benchmark-plan.md,
 * Phase 4): boot time and failures by placement, agent throughput, and the boxes'
 * latest resource minute with any stall flagged. `--box` shows one box's latest
 * minutes and its work score. A client of `/api/v1/perf/*`, like `agentbox sessions`.
 */
import { log } from '@agentbox/cli-kit';
import { Command } from 'commander';
import { withHubClient, type WithHubOptions } from '../control-plane/with-hub.js';
import type { HubApiClient } from '../control-plane/hub-api-client.js';
import { renderTable } from '../lib/text-table.js';
import {
  BOOT_HEADERS,
  BOX_HEADERS,
  BUCKET_HEADERS,
  FAILURE_HEADERS,
  TURN_HEADERS,
  bootRow,
  failureRow,
  boxRow,
  bucketRow,
  turnRow,
  type PerfBootReport,
  type PerfBoxRow,
  type PerfBucket,
  type PerfTurnGroup,
} from '../lib/perf-format.js';

interface PerfOpts {
  box?: string;
  since?: string;
  rows?: string;
  local?: boolean;
  json?: boolean;
}

/** A box ref → its id; a ref the hub no longer lists (a destroyed box) is tried as an id. */
async function boxIdOf(client: HubApiClient, ref: string): Promise<string> {
  const matches = await client.resolveBox(ref);
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) {
    throw new Error(
      `'${ref}' matches ${String(matches.length)} boxes; use a longer id prefix or the full name`,
    );
  }
  return ref;
}

function section(title: string): void {
  process.stdout.write(`\n${title}\n`);
}

export const perfCommand = new Command('perf')
  .description(
    'Box performance the hub measured: boot time and failures, agent tokens/s and API errors, resource stalls',
  )
  .option('--box <ref>', "one box's latest resource minutes and its work score (id or name)")
  .option(
    '--since <when>',
    'window start: ISO-8601 or a duration back from now (default: 7d boot, 24h throughput, 1h boxes; 15m with --box)',
  )
  .option('--rows <n>', 'with --box: how many of the latest minutes the table shows (default 10)')
  .option('--local', "read this machine's hub instead of the configured one")
  .option('--json', "print the routes' JSON as they answered (with --box, every minute of --since)")
  .action(async (opts: PerfOpts) => {
    const hub: WithHubOptions = opts.local ? { preferLocal: true } : {};
    await withHubClient(hub, async (client) => {
      if (opts.box) {
        const id = await boxIdOf(client, opts.box);
        const r = await client.perf<{
          buckets: PerfBucket[];
          scores: Array<{ at: string; score: number; ms: number }>;
        }>({ box: id }, { since: opts.since ?? '15m' });
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
          return;
        }
        const rows = Math.max(1, Number(opts.rows ?? 10) || 10);
        const latest = r.buckets.slice(-rows);
        const score = r.scores[r.scores.length - 1];
        process.stdout.write(
          `work score  ${score ? `${String(Math.round(score.score))} (${String(Math.round(score.ms))} ms, ${score.at})` : 'not measured yet (runs once the box is idle)'}\n`,
        );
        if (latest.length === 0) {
          log.info('No resource sample in this window: is the box running?');
          return;
        }
        process.stdout.write(`cpus        ${String(latest[latest.length - 1]!.cpus)}\n\n`);
        renderTable(BUCKET_HEADERS, latest.map(bucketRow));
        return;
      }
      const [boot, turns, boxes] = await Promise.all([
        client.perf<PerfBootReport>('boot', { since: opts.since ?? '7d' }).catch(errOf),
        client
          .perf<{ groups: PerfTurnGroup[] }>('turns', { since: opts.since ?? '24h' })
          .catch(errOf),
        client
          .perf<{ since: string; boxes: PerfBoxRow[] }>('boxes', { since: opts.since ?? '1h' })
          .catch(errOf),
      ]);
      // An older hub, or one with its perf stores off, answers none of them.
      if ('error' in boot && 'error' in turns && 'error' in boxes) process.exitCode = 1;
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ boot, turns, boxes }, null, 2)}\n`);
        return;
      }
      const min = 'minSamples' in boot ? boot.minSamples : 5;
      section(`Boot time and failures (since ${opts.since ?? '7d'})`);
      if ('error' in boot) log.warn(boot.error);
      else if (boot.groups.length === 0 && boot.failures.length === 0)
        log.info('No box created in this window.');
      else {
        if (boot.groups.length) renderTable(BOOT_HEADERS, boot.groups.map(bootRow));
        process.stdout.write('\n');
        renderTable(FAILURE_HEADERS, boot.failures.map(failureRow));
      }
      section(`Agent throughput (since ${opts.since ?? '24h'})`);
      if ('error' in turns) log.warn(turns.error);
      else if (turns.groups.length === 0)
        log.info(
          'No agent turn recorded in this window (agentbox sessions host on records this PC).',
        );
      else
        renderTable(
          TURN_HEADERS,
          turns.groups.map((g) => turnRow(g, min)),
        );
      // The route clamps its window to a day: name the one it used.
      section(
        `Boxes (latest minute, since ${'since' in boxes ? shortSince(boxes.since) : (opts.since ?? '1h')})`,
      );
      if ('error' in boxes) log.warn(boxes.error);
      else if (boxes.boxes.length === 0)
        log.info('No box reported resource samples in this window.');
      else renderTable(BOX_HEADERS, boxes.boxes.map(boxRow));
      if (!('error' in boot)) {
        process.stdout.write(
          `\nPercentiles need ${String(min)} samples (n= shows the count). Details: agentbox perf --box <name>, or the hub's Performance page.\n`,
        );
      }
    });
  });

function shortSince(iso: string): string {
  const d = new Date(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** One route failing (a store that is off) should not hide the other two. */
function errOf(e: unknown): { error: string } {
  return { error: e instanceof Error ? e.message : String(e) };
}
