/**
 * `hub update` and the hub's provider bases. A new build moves the build
 * context, so every base the hub baked for the old one is stale at once and the
 * next create on each of those providers would bake first. The update reads
 * which bases were fresh before and which are fresh after, says so in one line,
 * and with `--rebake` (or a yes at a terminal) queues the bakes on the hub.
 */
import type { HubApiProvider } from './hub-api-client.js';

/** The providers whose base the hub reports fresh. */
export function freshBases(providers: readonly HubApiProvider[]): string[] {
  return providers.filter((p) => p.baseStatus === 'fresh').map((p) => p.id);
}

/**
 * Providers fresh before the update that are stale or unprepared after it,
 * skipping one whose bake is already running (pure). `unknown` is not a loss: a
 * freshly restarted hub may not have hashed its build context yet. A provider
 * the hub no longer lists is dropped: there is nothing to bake.
 */
export function basesLostByUpdate(
  before: readonly string[],
  after: readonly HubApiProvider[],
): string[] {
  return before.filter((id) => {
    const now = after.find((p) => p.id === id);
    const lost = now?.baseStatus === 'stale' || now?.baseStatus === 'unprepared';
    return lost && !now?.jobId;
  });
}

/** One line naming what to run (pure). */
export function lostBasesLine(lost: readonly string[]): string {
  const cmds = lost.map((p) => `\`agentbox prepare --provider ${p}\``).join(', ');
  return (
    `The new build needs new ${lost.join(', ')} base${lost.length === 1 ? '' : 's'}: until ` +
    `${lost.length === 1 ? 'it is' : 'they are'} baked, a create there bakes first. Run ${cmds} ` +
    '(or `agentbox hub update --rebake` next time).'
  );
}
