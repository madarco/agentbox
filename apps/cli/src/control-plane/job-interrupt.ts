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
 * While `fn` runs, an interrupt prints {@link interruptedJobLine} and exits
 * 130. The handlers are removed when `fn` settles.
 */
export async function sayJobContinuesOnInterrupt<T>(
  kind: 'create' | 'bake',
  jobId: string,
  fn: () => Promise<T>,
  io: { write?: (s: string) => void; exit?: (code: number) => void } = {},
): Promise<T> {
  const write = io.write ?? ((s: string) => process.stderr.write(s));
  const exit = io.exit ?? ((code: number) => process.exit(code));
  const onSignal = (): void => {
    write(interruptedJobLine(kind, jobId));
    exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    return await fn();
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
