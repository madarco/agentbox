// A bake deletes the snapshot it supersedes only when this machine baked it
// (and says so in the record), and never shared it.
import { describe, expect, it, vi } from 'vitest';
import {
  bakedByStamp,
  bakerLabel,
  keptSupersededLine,
  mayReapSuperseded,
  prepareCommandFor,
  reapSuperseded,
} from '../src/bake-reap.js';

describe('mayReapSuperseded', () => {
  it('reaps a snapshot this machine baked', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-hub' }, 'm-hub')).toEqual({ reap: true });
  });

  it('keeps one another machine baked: the record came from it, and it may boot from it', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-control-box' }, 'm-scratch')).toEqual({
      reap: false,
      reason: 'baked-elsewhere',
      baker: 'm-control-box',
    });
  });

  it('keeps its own base once it was shared with the control box, which may boot it', () => {
    expect(mayReapSuperseded({ bakedBy: 'm-pc', shared: true }, 'm-pc')).toEqual({
      reap: false,
      reason: 'shared',
    });
  });

  it('keeps a record an older CLI wrote (no bakedBy), even one that names this machine in skillsHost', () => {
    // An older CLI shared bases without marking them, so its own record proves nothing.
    expect(mayReapSuperseded({ skillsHost: 'm-pc' } as { bakedBy?: string }, 'm-pc')).toEqual({
      reap: false,
      reason: 'baker-unknown',
    });
    expect(mayReapSuperseded(undefined, 'm-hub')).toEqual({ reap: false, reason: 'baker-unknown' });
    expect(mayReapSuperseded({ bakedBy: 'm-hub' }, null)).toEqual({
      reap: false,
      reason: 'no-machine-id',
    });
  });

  it('stamps, labels without exposing the id, says why it kept one, and names the bake command', () => {
    expect(bakedByStamp('m-hub')).toEqual({ bakedBy: 'm-hub' });
    expect(bakedByStamp(null)).toEqual({});
    expect(bakerLabel('m-hub')).toMatch(/^[0-9a-f]{16}$/);
    expect(bakerLabel('m-hub')).not.toContain('m-hub');
    expect(
      keptSupersededLine('hetzner', '123', { reap: false, reason: 'baked-elsewhere' }),
    ).toMatch(/kept the superseded hetzner snapshot 123: another machine baked it/);
    expect(prepareCommandFor('hetzner')).toBe('agentbox prepare --provider hetzner');
    expect(prepareCommandFor('hetzner', 'claude')).toBe(
      'agentbox prepare --provider hetzner --agents claude',
    );
  });
});

describe('reapSuperseded', () => {
  const run = (over: Partial<Parameters<typeof reapSuperseded>[0]> = {}) => {
    const remove = vi.fn(async () => {});
    const lines: string[] = [];
    const result = reapSuperseded({
      provider: 'hetzner',
      superseded: 'old',
      replacement: 'new',
      entry: { bakedBy: 'm1' },
      remove,
      log: (l) => lines.push(l),
      me: 'm1',
      ...over,
    });
    return { result, remove, lines };
  };

  it('deletes its own superseded snapshot', async () => {
    const r = run();
    expect(await r.result).toBe('reaped');
    expect(r.remove).toHaveBeenCalledOnce();
  });

  it('the incident: an old-CLI record of this machine that it had shared is kept', async () => {
    const r = run({ entry: { skillsHost: 'm1' } as { bakedBy?: string } });
    expect(await r.result).toBe('kept');
    expect(r.remove).not.toHaveBeenCalled();
    expect(r.lines[0]).toMatch(/does not say which machine baked it/);
  });

  it('never deletes the snapshot it just made, nor anything when there was none', async () => {
    expect(await run({ superseded: 'new' }).result).toBe('none');
    expect(await run({ superseded: undefined }).result).toBe('none');
  });

  it('a decision that throws keeps it; a delete that throws is logged, not thrown', async () => {
    const kept = run({ decide: async () => Promise.reject(new Error('503')) });
    expect(await kept.result).toBe('kept');
    expect(kept.remove).not.toHaveBeenCalled();
    const failed = run({ remove: async () => Promise.reject(new Error('boom')) });
    expect(await failed.result).toBe('failed');
    expect(failed.lines.join('\n')).toMatch(/could not delete superseded/);
  });
});
