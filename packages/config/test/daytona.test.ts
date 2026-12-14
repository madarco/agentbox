import { describe, expect, it } from 'vitest';
import { BUILT_IN_DEFAULTS } from '../src/types.js';
import {
  DAYTONA_DEFAULT_REGION,
  DAYTONA_IMAGE_REGION,
  daytonaImageRegionFor,
  resolveDaytonaRegion,
} from '../src/daytona.js';
import type { EffectiveConfig } from '../src/types.js';

/** A minimal EffectiveConfig with only the box keys under test overridden. */
function cfg(box: Partial<EffectiveConfig['box']>): EffectiveConfig {
  return {
    ...BUILT_IN_DEFAULTS,
    box: { ...BUILT_IN_DEFAULTS.box, ...box },
  } as EffectiveConfig;
}

describe('resolveDaytonaRegion', () => {
  it('defaults to earth, the cheapest multiplier', () => {
    expect(resolveDaytonaRegion(cfg({}))).toBe(DAYTONA_DEFAULT_REGION);
    expect(DAYTONA_DEFAULT_REGION).toBe('earth');
  });

  it('lets an explicit region win', () => {
    expect(resolveDaytonaRegion(cfg({ daytonaRegion: 'us-east' }))).toBe('us-east');
  });

  it('ignores a whitespace-only region', () => {
    expect(resolveDaytonaRegion(cfg({ daytonaRegion: '   ' }))).toBe(DAYTONA_DEFAULT_REGION);
  });
});

describe('daytonaImageRegionFor', () => {
  // Daytona refuses earth/us/eu as an image's home ("too broad for an image").
  it.each(['earth', 'us', 'eu', '', undefined])('bakes %s boxes in us-east', (r) => {
    expect(daytonaImageRegionFor(r)).toBe(DAYTONA_IMAGE_REGION);
  });

  it('bakes in a narrow box region itself', () => {
    expect(daytonaImageRegionFor('us-east-ash-1')).toBe('us-east-ash-1');
    expect(daytonaImageRegionFor('eu-central')).toBe('eu-central');
  });
});
