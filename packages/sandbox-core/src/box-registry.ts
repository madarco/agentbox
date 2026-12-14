/**
 * The public registry the box image is published to, and how a build-context
 * fingerprint names an image in it.
 *
 * These are pure string helpers, but they live here rather than in
 * `@agentbox/sandbox-docker` (which owns the pull/build machinery) because two
 * unrelated providers need the *ref* without wanting the machinery:
 *
 *   - docker pulls this ref instead of building locally when the fingerprint
 *     matches a published build (`pullOrBuild`).
 *   - daytona's linux-vm bake *must* have it: Daytona can only build a VM
 *     snapshot from a prebuilt registry image, never from a Dockerfile.
 *
 * `sandbox-docker/src/image.ts` imports `execa` at module scope, so importing
 * the ref from there would drag a process-spawning dependency into the daytona
 * import graph for two lines of string concatenation.
 */

/**
 * Public registry repo the box image is published to (see
 * `.github/workflows/box-image.yml`). An empty registry (config override)
 * disables pulling and always builds.
 */
export const BOX_IMAGE_REGISTRY = 'ghcr.io/madarco/agentbox/box';

/**
 * The pull target for a given build-context fingerprint. The tag *is* the
 * content identity: a local staged context that matches a published build has
 * the same sha, so a pull hit can be retagged to `agentbox/box:dev` without
 * risk of a stale image (a locally edited context has a different sha, its tag
 * 404s, and we build instead).
 */
export function registryRefForSha(sha: string, registry: string = BOX_IMAGE_REGISTRY): string {
  return `${registry}:sha-${sha.slice(0, 16)}`;
}

/**
 * The vz guest kinds whose bases are published (docs/plans/apple-vz-provider-plan.md, Phase 9).
 * `vz-macos` is not one and never will be: Apple's licence lets a user run macOS in a VM on their
 * own Mac, but it does not allow anyone to distribute a macOS disk. `vz-omarchy` is not one either:
 * its LUKS disk does not compress below the ISO, and its local bake is quick (the plan's Phase 9 PoC).
 */
export const PUBLISHED_VZ_BASES = ['vz'] as const;
export type PublishedVzBase = (typeof PUBLISHED_VZ_BASES)[number];

export function isPublishedVzBase(provider: string): provider is PublishedVzBase {
  return (PUBLISHED_VZ_BASES as readonly string[]).includes(provider);
}

/**
 * The pull target of a vz base disk, an OCI artifact in the same repo as the box image under a
 * tag of its own (`vz-<first 16 hex>`): one `box.imageRegistry` names every prebuilt base, and a
 * mirror of that repo mirrors them all. Throws for a guest kind that is never published.
 */
export function vzBaseRefFor(
  provider: string,
  fingerprint: string,
  registry: string = BOX_IMAGE_REGISTRY,
): string {
  if (!isPublishedVzBase(provider)) {
    throw new Error(`${provider} bases are never published; they are baked on the Mac`);
  }
  if (!/^[0-9a-f]{16,}$/.test(fingerprint)) {
    throw new Error(`vz: '${fingerprint}' is not a base fingerprint`);
  }
  return `${registry}:${provider}-${fingerprint.slice(0, 16)}`;
}
