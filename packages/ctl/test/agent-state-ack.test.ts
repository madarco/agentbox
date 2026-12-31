import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildAgentStateCommand, reportAgentState } from '../src/commands/agent-state.js';

describe('agent-state --ack', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('answers false when the daemon does not take it, true for a report with nothing to send', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ctl-ack-'));
    const socket = join(dir, 'ctl.sock');
    // Accepts, then hangs up without an answer: a daemon that is not ready.
    // (A missing socket would make ctl try to revive a real daemon.)
    const server = createServer((c) => c.destroy());
    await new Promise<void>((r) => server.listen(socket, r));
    try {
      expect(await reportAgentState('antigravity', 'idle', { socket, ack: true })).toBe(false);
    } finally {
      await new Promise((r) => server.close(r));
    }
    expect(await reportAgentState('antigravity', 'not-a-state', { socket, ack: true })).toBe(true);
    expect(await reportAgentState('', 'idle', { socket, ack: true })).toBe(true);
  });

  it('is an option on the generic command only as an opt-in', () => {
    const cmd = buildAgentStateCommand({ kind: 'generic' });
    const ack = cmd.options.find((o) => o.long === '--ack');
    expect(ack?.description).toContain('75');
  });
});
