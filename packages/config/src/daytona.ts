/**
 * Daytona region resolution (Daytona v2).
 *
 * Every v2 Linux sandbox is a Firecracker VM, so there is no sandbox class to
 * choose any more. What remains is where things live:
 *
 *   - A BOX can be requested in a broad region. `earth` (the default) is the
 *     cheapest multiplier (1.0x) and lets Daytona place the box in any city
 *     region that holds its image.
 *   - An IMAGE cannot: Daytona refuses `earth`, `us` and `eu` as an image's home
 *     ("too broad for an image", measured 2026-12-14), and stores one named for
 *     `us-east` in a city region inside it. So the bake goes to
 *     {@link DAYTONA_IMAGE_REGION} unless the user pinned a narrower region.
 */
import type { EffectiveConfig } from './types.js';

/** Where a box is created when `box.daytonaRegion` is unset. */
export const DAYTONA_DEFAULT_REGION = 'earth';

/** Where the base image is baked when `box.daytonaRegion` is not a narrow region. */
export const DAYTONA_IMAGE_REGION = 'us-east';

/** Regions Daytona refuses as an image's home (they span several cities). */
const BROAD_REGIONS = new Set(['earth', 'us', 'eu']);

/** The region new boxes are created in. */
export function resolveDaytonaRegion(cfg: EffectiveConfig): string {
  // `?? ''` rather than trusting the type: callers can hand us a config that
  // predates the key (a partially-merged or hand-built object).
  const explicit = (cfg.box.daytonaRegion ?? '').trim();
  return explicit.length > 0 ? explicit : DAYTONA_DEFAULT_REGION;
}

/**
 * The region a base image is baked in for a box region: the box region itself
 * when it is narrow enough to hold an image, else {@link DAYTONA_IMAGE_REGION}.
 */
export function daytonaImageRegionFor(boxRegion: string | undefined): string {
  const r = (boxRegion ?? '').trim();
  if (r.length === 0 || BROAD_REGIONS.has(r)) return DAYTONA_IMAGE_REGION;
  return r;
}
