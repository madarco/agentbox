// `prepare --status` says when the base, or an agent variant, a record names is
// gone at the provider: only where this machine's credentials are the ones that count.
import { describe, expect, it } from 'vitest';
import { goneBaseLines } from '../src/commands/prepare.js';

const record = {
  schema: 3,
  base: { imageId: 7, bakedBy: 'm-pc' },
  variants: { '': { imageId: 7 }, claude: { imageId: 9 } },
};

describe('goneBaseLines', () => {
  it('names the command for a gone base and a gone variant', async () => {
    const lines = await goneBaseLines('hetzner', {
      read: () => record,
      exists: async (_p, _r, v) => v === 'codex',
      me: 'm-pc',
    });
    expect(lines).toEqual([
      '  the recorded base is gone at the provider; bake a new one: `agentbox prepare --provider hetzner`',
      '  the recorded claude snapshot is gone at the provider; bake it again: `agentbox prepare --provider hetzner --agents claude`',
    ]);
  });

  it('says nothing when all is there, when this machine cannot tell, or when nothing is recorded', async () => {
    const read = () => record;
    expect(await goneBaseLines('hetzner', { read, exists: async () => true, me: 'm-pc' })).toEqual(
      [],
    );
    expect(
      await goneBaseLines('hetzner', { read, exists: async () => undefined, me: 'm-pc' }),
    ).toEqual([]);
    expect(await goneBaseLines('hetzner', { read: () => null, exists: async () => false })).toEqual(
      [],
    );
  });

  it("with a control box, never judges the hub's record with this machine's credentials", async () => {
    const hubs = { ...record, base: { imageId: 7, bakedBy: 'm-hub' } };
    expect(
      await goneBaseLines('hetzner', {
        read: () => hubs,
        exists: async () => false,
        controlBox: true,
        me: 'm-pc',
      }),
    ).toEqual([]);
    // Its own bake it still checks.
    expect(
      await goneBaseLines('hetzner', {
        read: () => record,
        exists: async () => false,
        controlBox: true,
        me: 'm-pc',
      }),
    ).toHaveLength(2);
  });
});
