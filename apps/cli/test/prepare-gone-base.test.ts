// `prepare --status` says when the base a record names is gone at the provider.
import { describe, expect, it } from 'vitest';
import { goneBaseLines } from '../src/commands/prepare.js';

const record = { schema: 3, base: { imageId: 7 } };

describe('goneBaseLines', () => {
  it('names the fix when the recorded base is gone', async () => {
    const lines = await goneBaseLines('hetzner', { read: () => record, exists: async () => false });
    expect(lines).toEqual([
      '  the recorded base is gone at the provider; bake a new one: `agentbox prepare --provider hetzner --force`',
    ]);
  });

  it('says nothing when it is there, when this machine cannot tell, or when nothing is recorded', async () => {
    expect(
      await goneBaseLines('hetzner', { read: () => record, exists: async () => true }),
    ).toEqual([]);
    expect(
      await goneBaseLines('hetzner', { read: () => record, exists: async () => undefined }),
    ).toEqual([]);
    expect(await goneBaseLines('hetzner', { read: () => null, exists: async () => false })).toEqual(
      [],
    );
  });
});
