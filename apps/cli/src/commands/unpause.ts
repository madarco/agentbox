import { loadEffectiveConfig } from '@agentbox/config';
import { autoWriteSshConfig } from '@agentbox/sandbox-core';
import { Command } from 'commander';
import { restoreAgentSessions } from '../agent-sessions.js';
import { resolveBoxOrExit } from '../box-ref.js';
import { isDockerProvider } from '../control-plane/remote-hub.js';
import { reportBoxNotOnAnyHub, withOwningHub } from '../control-plane/with-hub.js';
import { providerForBox } from '../provider/registry.js';
import { handleLifecycleError } from './_errors.js';

export const unpauseCommand = new Command('unpause')
  .description(
    'Resume a paused box. Docker: `docker unpause` (sub-second). Cloud: backend.resume (re-hydrates from archive — slower first time).',
  )
  .argument(
    '[box]',
    'box ref: project index, id, id prefix, name, or container (default: the only box in this project)',
  )
  .action(async (idOrName: string | undefined) => {
    try {
      const box = await resolveBoxOrExit(idOrName);
      // The hub's lifecycle action is `resume` (docker unpause, cloud re-hydrate);
      // runs through `/api/v1`, routed to the box's owning hub (see withOwningHub).
      const r = await withOwningHub(box, (client) => client.lifecycle(box.id, 'resume'));
      if (r === undefined) return;
      if (r === 'not-found') {
        reportBoxNotOnAnyHub(box);
        return;
      }
      const label = isDockerProvider(box.provider ?? 'docker')
        ? (box.container ?? box.name)
        : box.name;
      process.stdout.write(`unpaused ${label}\n`);

      // A docker/remote-docker unpause is a cgroup thaw — the agent tmux session
      // survives, so no restore is needed. A cloud resume reboots the sandbox,
      // killing the agent tmux session, so restore it (mirrors `agentbox start`) or
      // detached agents stay dead until a manual per-agent attach; and re-resolve
      // THIS machine's ssh alias (a cloud box's public IP can change on resume).
      // Both are client-side IO, re-resolving from the stable sandbox id;
      // best-effort, never throw.
      if (!isDockerProvider(box.provider ?? 'docker')) {
        const provider = await providerForBox(box);
        const cfg = await loadEffectiveConfig(box.workspacePath);
        await autoWriteSshConfig(box, provider, cfg.effective.ssh.autoConfig, (m) =>
          process.stderr.write(`agentbox: ${m}\n`),
        );
        await restoreAgentSessions(box, provider, {
          onLog: (line) => process.stdout.write(`${line}\n`),
        });
      }
    } catch (err) {
      handleLifecycleError(err);
    }
  });
