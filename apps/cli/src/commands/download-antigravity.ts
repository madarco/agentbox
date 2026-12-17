import { confirm, log } from '@agentbox/cli-kit';
import { Command } from 'commander';
import { agentBoxConfigDir, agentPull, stageItemsViaTransport } from '@agentbox/sandbox-core';
import { resolveBoxOrExit } from '../box-ref.js';
import { pullTransportForBox } from './_agent-pull-transport.js';
import { parsePropagateFlag, runPropagateStep } from './_agent-propagate.js';
import { handleLifecycleError } from './_errors.js';
import { PROPOSE_FLAG_HELP, runSkillProposeStep } from './_skill-propose-step.js';
import { antigravityStagedItems } from '@agentbox/agent-antigravity';

interface DownloadAntigravityOpts {
  yes?: boolean;
  dryRun?: boolean;
  propose?: boolean;
  propagate?: string;
}

export const downloadAntigravityCommand = new Command('antigravity')
  .description(
    'Download box-side Antigravity config (antigravity-cli/settings.json, config/hooks.json, mcp_config.json, AGENTS.md; never the login) back to host ~/.gemini (additive), optionally propagating them to other boxes',
  )
  .argument(
    '[box]',
    'box ref: project index, id, id prefix, name, or container (default: the only box in this project)',
  )
  .option('-y, --yes', 'skip the confirmation prompt')
  .option('--dry-run', "list new items and exit; don't write")
  .option('--no-propose', PROPOSE_FLAG_HELP)
  .option(
    '--propagate <scope>',
    'also copy the pulled items into other boxes: project|all|none (default: ask)',
  )
  .action(async (idOrName: string | undefined, opts: DownloadAntigravityOpts) => {
    try {
      const scopeFlag = parsePropagateFlag(opts.propagate);
      const box = await resolveBoxOrExit(idOrName);

      // One transport either way: a cloud box's provider transport, or the
      // agent's docker config VOLUME mounted at its box path (so the box can be
      // stopped — no unpause/start dance).
      const { transport } = await pullTransportForBox(box, 'antigravity');
      // Proposals first: the pull below may copy a box-written skill into this
      // PC's folders, after which it would read as a copy carried from here.
      await runSkillProposeStep({
        box,
        agent: 'antigravity',
        transport,
        propose: opts.propose,
        dryRun: opts.dryRun,
      });
      const pull = (dryRun: boolean): Promise<{ newItems: string[] }> =>
        agentPull('antigravity', transport, { dryRun });

      const preview = await pull(true);

      if (preview.newItems.length === 0) {
        process.stdout.write('no new Antigravity config to download\n');
        return;
      }

      for (const item of preview.newItems) process.stdout.write(`  ${item} (new)\n`);

      if (opts.dryRun) {
        process.stdout.write(
          `\n[dry-run] ${preview.newItems.length} item(s) would be downloaded\n`,
        );
        return;
      }

      const applyToHost =
        opts.yes ||
        (await confirm({
          message: `Download ${preview.newItems.length} Antigravity item(s) into ~/.gemini? (existing items are never overwritten)`,
          initialValue: false,
        }));
      if (applyToHost) {
        const result = await pull(false);
        process.stdout.write(`downloaded ${result.newItems.length} item(s)\n`);
      } else {
        log.info('skipped the host write');
      }

      // Propagation stages from the source (volume or live box), so it works
      // whether or not the host write above was accepted.
      const items = antigravityStagedItems(preview.newItems);
      await runPropagateStep({
        agent: 'antigravity',
        sourceBox: box,
        items,
        stage: (stagingDir) =>
          stageItemsViaTransport(transport, agentBoxConfigDir('antigravity'), items, stagingDir),
        scopeFlag,
        yes: opts.yes,
      });
    } catch (err) {
      handleLifecycleError(err);
    }
  });
