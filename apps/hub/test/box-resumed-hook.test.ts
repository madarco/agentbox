// A paused box's ctl daemon is frozen, not restarted, so the hub syncs its MCP
// set after every resume it makes (docs/mcp-servers-plan.md, Phase 5).
import { afterEach, describe, expect, it } from 'vitest';
import type { BoxRecord, Provider } from '@agentbox/core';
import { ensureBoxRunning } from '../app/(boxes)/lib/box-access';

const box = { id: 'b1', name: 'one' } as BoxRecord;

function provider(state: string): { p: Provider; calls: string[] } {
  const calls: string[] = [];
  const p = {
    probeState: async () => state,
    resume: async () => void calls.push('resume'),
    start: async () => void calls.push('start'),
  } as unknown as Provider;
  return { p, calls };
}

afterEach(() => {
  globalThis.__AGENTBOX_HUB_BOX_RESUMED = undefined;
});

describe('ensureBoxRunning', () => {
  it('tells the hub after it resumes a paused box, and only then', async () => {
    const resumed: string[] = [];
    globalThis.__AGENTBOX_HUB_BOX_RESUMED = (id) => void resumed.push(id);
    const paused = provider('paused');
    await ensureBoxRunning(paused.p, box);
    expect(paused.calls).toEqual(['resume']);
    expect(resumed).toEqual(['b1']);
    // A stopped box boots its daemon, which reads its set itself.
    await ensureBoxRunning(provider('stopped').p, box);
    await ensureBoxRunning(provider('running').p, box);
    expect(resumed).toEqual(['b1']);
  });

  it('a throwing hook never fails the resume', async () => {
    globalThis.__AGENTBOX_HUB_BOX_RESUMED = () => {
      throw new Error('boom');
    };
    await expect(ensureBoxRunning(provider('paused').p, box)).resolves.toBeUndefined();
  });
});
