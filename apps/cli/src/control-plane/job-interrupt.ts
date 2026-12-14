import { UserFacingError } from '@agentbox/core';

/**
 * Stopping the CLI (Ctrl-C, a kill) while it follows a hub job does not stop
 * the job: the hub owns it, by design (a laptop going to sleep must not cancel
 * a create or a bake), and the hub has no route to cancel one. Say so, with the
 * job id, instead of leaving the person to think the box or bake was abandoned.
 */

/** The line printed on an interrupt (pure). */
export function interruptedJobLine(kind: 'create' | 'bake', jobId: string): string {
  const what = kind === 'create' ? 'The create' : 'The bake';
  const after =
    kind === 'create'
      ? 'If you do not want the box, destroy it once it is ready (`agentbox destroy <name>`).'
      : 'Its result is recorded on the hub when it finishes.';
  return `\n${what} keeps running on the hub (job ${jobId}); stopping this command does not cancel it. Watch it with \`agentbox hub jobs show ${jobId}\`. ${after}\n`;
}

/**
 * While `fn` runs, Ctrl-C (SIGINT) ends the wait with an error carrying
 * {@link interruptedJobLine}, so the caller's `finally` blocks (stopping the
 * log stream and the approval watcher) still run before the CLI prints it and
 * exits. SIGTERM keeps its default: a parent stopping a background run gets no
 * message. The listener is removed when `fn` settles.
 */
export async function sayJobContinuesOnInterrupt<T>(
  kind: 'create' | 'bake',
  jobId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let onSignal = (): void => {};
  const interrupted = new Promise<never>((_, reject) => {
    onSignal = () => {
      process.exitCode = 130;
      reject(new UserFacingError(interruptedJobLine(kind, jobId).trim()));
    };
  });
  process.once('SIGINT', onSignal);
  try {
    return await Promise.race([fn(), interrupted]);
  } finally {
    process.removeListener('SIGINT', onSignal);
  }
}
