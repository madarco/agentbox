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

  it('says it on SIGINT while following, and stops listening after', async () => {
    const out: string[] = [];
    const codes: number[] = [];
    const before = process.listenerCount('SIGINT');
    await sayJobContinuesOnInterrupt(
      'bake',
      'j-3',
      async () => {
        process.emit('SIGINT');
      },
      { write: (s) => out.push(s), exit: (c) => codes.push(c) },
    );
    expect(out.join('')).toContain('job j-3');
    expect(codes).toEqual([130]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
