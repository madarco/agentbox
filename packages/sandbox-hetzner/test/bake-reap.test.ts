// The Hetzner reaper, run against a fake client: the record's rule, and the
// image's own label, which must name this machine.
import { describe, expect, it, vi } from 'vitest';
import { bakerLabel } from '@agentbox/sandbox-core';
import { BAKED_BY_LABEL, planHetznerReap, reapHetznerSuperseded } from '../src/bake-reap.js';

function client(labels: Record<string, string> | null | 'error') {
  return {
    getImage: vi.fn(async () => {
      if (labels === 'error') throw new Error('503');
      return labels === null ? null : ({ id: 1, labels } as never);
    }),
    deleteImage: vi.fn(async () => {}),
  };
}
const run = (
  c: ReturnType<typeof client>,
  entry: { bakedBy?: string; shared?: boolean } | undefined,
) =>
  reapHetznerSuperseded({
    client: c,
    entry,
    superseded: 1,
    replacement: 2,
    me: 'm1',
    log: () => {},
  });

describe('reapHetznerSuperseded', () => {
  it('deletes an image this machine baked, labelled by it', async () => {
    const c = client({ [BAKED_BY_LABEL]: bakerLabel('m1') });
    expect(await run(c, { bakedBy: 'm1' })).toBe('reaped');
    expect(c.deleteImage).toHaveBeenCalledWith(1);
  });

  it('keeps an unlabelled image: an older CLI made it and may have shared it', async () => {
    const c = client({});
    expect(await run(c, { bakedBy: 'm1' })).toBe('kept');
    expect(c.deleteImage).not.toHaveBeenCalled();
  });

  it('keeps one labelled by another machine, even when the record claims it', async () => {
    const c = client({ [BAKED_BY_LABEL]: bakerLabel('m2') });
    expect(await run(c, { bakedBy: 'm1' })).toBe('kept');
    expect(c.deleteImage).not.toHaveBeenCalled();
  });

  it("keeps it when the image cannot be read, or the record is shared / another machine's", async () => {
    for (const [c, entry] of [
      [client('error'), { bakedBy: 'm1' }],
      [client({ [BAKED_BY_LABEL]: bakerLabel('m1') }), { bakedBy: 'm1', shared: true }],
      [client({ [BAKED_BY_LABEL]: bakerLabel('m1') }), { bakedBy: 'm2' }],
    ] as const) {
      expect(await run(c, entry)).toBe('kept');
      expect(c.deleteImage).not.toHaveBeenCalled();
    }
  });

  it('planHetznerReap: the same rule, pure', () => {
    expect(planHetznerReap({ bakedBy: 'm1' }, null, 'm1')).toMatchObject({ reap: false });
  });
});
