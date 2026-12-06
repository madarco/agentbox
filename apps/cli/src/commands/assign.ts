import { log } from '@clack/prompts';
import { Command } from 'commander';
import { resolveBoxOrExit } from '../box-ref.js';
import type { HubApiAssignJob } from '../control-plane/hub-api-client.js';
import { boxOwningHubIsLocal, type HubOwned } from '@agentbox/core';
import { withHubClient } from '../control-plane/with-hub.js';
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

/**
 * Why `assign` cannot run on `box`, or null. Owners exist only on a hub with
 * users; a box this machine's hub runs beside a control box elsewhere is not on
 * that hub, so reassigning it there would answer for a box the control box
 * does not have.
 */
export async function localBoxAssignRefusal(
  box: { name: string } & HubOwned,
): Promise<string | null> {
  if (!boxOwningHubIsLocal(box)) return null;
  const { resolveHubTarget } = await import('./hub.js');
  const target = await resolveHubTarget().catch(() => null);
  if (!target || target.onThisMachine) return null;
  return `${box.name} runs on this computer's hub, not on the control box at ${target.url}: owners exist only on a hub with users, so it cannot be assigned.`;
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
      const refusal = await localBoxAssignRefusal(box);
      if (refusal) {
        log.error(refusal);
        process.exitCode = 1;
        return;
      }
      // Owners live on the hub with users, as for the attach check: the box's
      // own control box, else the configured hub.
      const url = box.cloud?.controlPlaneUrl;
      const job = await withHubClient(url ? { url } : {}, async (client) => {
        let j = await client.assignBox(box.id, opts.to?.trim() || undefined);
        const deadline = Date.now() + TIMEOUT_MS;
        while (j.status === 'running' && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, POLL_MS));
          j = await client.assignStatus(box.id);
        }
        return j;
      });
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
      // The hub says whether the box is left half-moved: it then keeps everyone
      // out of it until a reassign finishes.
      if (job.status === 'failed' && job.incomplete) {
        const refused = job.steps.every((s) => s.name.endsWith('(check)'));
        const again = opts.to?.trim() ? ` --to ${opts.to.trim()}` : '';
        log.info(
          refused
            ? `nobody can attach to ${box.name}: an earlier reassign of it did not finish (\`agentbox ls\` names who it was going to). Fix the cause and assign it to them again.`
            : `nobody can attach to ${box.name} until it finishes: fix the cause, then run \`agentbox assign ${box.name}${again}\` to resume it`,
        );
      }
      process.exitCode = 1;
    } catch (err) {
      handleLifecycleError(err);
    }
  });
