// Stopping the CLI does not stop a hub job: it says so, with the job id.
import { describe, expect, it } from 'vitest';
import {
  interruptedJobLine,
  sayJobContinuesOnInterrupt,
} from '../src/control-plane/job-interrupt.js';

describe('a hub job outlives the CLI that follows it', () => {
  it('names the job, how to watch it, and for a create how to remove the box', () => {
    const line = interruptedJobLine('create', 'j-1');
    expect(line).toContain('The create keeps running on the hub (job j-1)');
    expect(line).toContain('agentbox hub jobs show j-1');
    expect(line).toContain('agentbox destroy <name>');
    expect(interruptedJobLine('bake', 'j-2')).toContain(
      'The bake keeps running on the hub (job j-2)',
    );
  });

  it('ends the wait on SIGINT with the line, so callers clean up, and stops listening after', async () => {
    const before = process.listenerCount('SIGINT');
    let cleaned = false;
    const run = (async () => {
      try {
        await sayJobContinuesOnInterrupt('bake', 'j-3', () => new Promise(() => {}));
      } finally {
        cleaned = true;
      }
    })();
    process.emit('SIGINT');
    await expect(run).rejects.toThrow(/The bake keeps running on the hub \(job j-3\)/);
    expect(cleaned).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(before);
    process.exitCode = 0;
  });
});
