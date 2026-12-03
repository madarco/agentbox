import { log } from '@clack/prompts';
import { Command } from 'commander';
import { resolveBoxOrExit } from '../box-ref.js';
import type { HubApiAssignJob } from '../control-plane/hub-api-client.js';
import { reportBoxNotOnAnyHub, withOwningHub } from '../control-plane/with-hub.js';
import { handleLifecycleError } from './_errors.js';

const POLL_MS = 500;
const TIMEOUT_MS = 5 * 60_000;

function printJob(job: HubApiAssignJob): void {
  for (const s of job.steps) {
    process.stdout.write(
      `  ${s.ok ? 'ok  ' : 'FAIL'} ${s.name.padEnd(10)} ${s.note ?? ''}`.trimEnd() + '\n',
    );
  }
}

export const assignCommand = new Command('assign')
  .description(
    "Make a box yours (or another member's): it then runs in that person's context and only they attach. On a hub with users; logged.",
  )
  .argument(
    '[box]',
    'box ref: project index, id, id prefix, name, or container (default: the only box in this project)',
  )
  .option('--to <user-id>', 'the member who gets the box (default: you)')
  .action(async (idOrName: string | undefined, opts: { to?: string }) => {
    try {
      const box = await resolveBoxOrExit(idOrName);
      let job: HubApiAssignJob | undefined;
      const r = await withOwningHub(box, async (client) => {
        job = await client.assignBox(box.id, opts.to?.trim() || undefined);
        const deadline = Date.now() + TIMEOUT_MS;
        while (job.status === 'running' && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, POLL_MS));
          job = await client.assignStatus(box.id);
        }
      });
      if (r === undefined) return;
      if (r === 'not-found') {
        reportBoxNotOnAnyHub(box);
        return;
      }
      if (!job) return;
      const from = job.from ? ` from ${job.from.name}` : '';
      if (job.status === 'done') {
        process.stdout.write(`${box.name} is now ${job.to.name}'s${from}\n`);
        printJob(job);
        return;
      }
      printJob(job);
      log.error(
        job.status === 'failed'
          ? `the reassign failed: ${job.error ?? 'unknown error'}`
          : 'the reassign is still running; check it with `agentbox status`',
      );
      process.exitCode = 1;
    } catch (err) {
      handleLifecycleError(err);
    }
  });
