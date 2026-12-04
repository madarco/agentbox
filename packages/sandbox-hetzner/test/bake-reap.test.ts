// The Hetzner reaper: the record's rule, and the image's own label as a veto.
import { describe, expect, it } from 'vitest';
import { bakerLabel } from '@agentbox/sandbox-core';
import { BAKED_BY_LABEL, planHetznerReap } from '../src/bake-reap.js';

describe('planHetznerReap', () => {
  it('reaps its own snapshot, labelled by it or unlabelled (older bakes)', () => {
    expect(
      planHetznerReap({ bakedBy: 'm1' }, { labels: { [BAKED_BY_LABEL]: bakerLabel('m1') } }, 'm1'),
    ).toEqual({ reap: true });
    expect(planHetznerReap({ bakedBy: 'm1' }, { labels: {} }, 'm1')).toEqual({ reap: true });
  });

  it('an image labelled by another machine is kept even when the record claims it', () => {
    expect(
      planHetznerReap({ bakedBy: 'm1' }, { labels: { [BAKED_BY_LABEL]: bakerLabel('m2') } }, 'm1'),
    ).toMatchObject({ reap: false, reason: 'baked-elsewhere' });
  });

  it('a record from another machine is kept whatever the image says', () => {
    expect(planHetznerReap({ bakedBy: 'm2' }, null, 'm1')).toMatchObject({ reap: false });
    expect(planHetznerReap(undefined, { labels: {} }, 'm1')).toMatchObject({
      reap: false,
      reason: 'baker-unknown',
    });
  });
});
