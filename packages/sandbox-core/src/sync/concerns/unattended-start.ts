/**
 * The precondition an agent declares for a start with nobody attached
 * (`AgentSyncSpec.unattendedStartRequires`). One check for every path that
 * starts an agent detached, so none of them can report success for a session
 * that is waiting on a person.
 */
import type { AgentSyncSpec } from '@agentbox/core';

export class UnattendedStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnattendedStartError';
  }
}

/** Single-quote for the in-box shell. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Throws {@link UnattendedStartError} when the agent declares a required file
 * and the box lacks it. `exec` runs a shell script in the box as the box user
 * and resolves to its exit code.
 */
export async function assertUnattendedStartReady(
  spec: Pick<AgentSyncSpec, 'unattendedStartRequires'>,
  boxName: string,
  exec: (script: string) => Promise<number>,
): Promise<void> {
  const req = spec.unattendedStartRequires;
  if (!req) return;
  const code = await exec(`test -e ${shq(req.path)}`);
  if (code !== 0) throw new UnattendedStartError(req.message.replaceAll('{box}', boxName));
}
