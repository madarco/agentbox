// A docker-family box this machine adopted from the control box that built it
// (`docker:hub`, or a remote-docker engine the control box drives). The record
// here is a copy for attach and `cp`; the box, its registration and its custody
// are the control box's. Before 0.35 the CLI sent such a box's destroy to this
// machine's hub, which ran `docker rm -f` against the engine from here and
// reaped only its own copy, so the box stayed on the control box while the CLI
// said "destroyed".
import type { BoxRecord } from '@agentbox/core';

const DOCKER_FAMILY = new Set(['docker', 'remote-docker']);

/**
 * The control box URL when `box` is such a copy on a hub that is not itself the
 * control box, else null. Same rule as `boxOwningHubIsLocal` (`@agentbox/core`): a
 * docker-family box carrying a control plane URL that was not seeded from this
 * machine's checkout.
 */
export function controlBoxCopyOf(
  box: Pick<BoxRecord, 'provider'> & {
    cloud?: Pick<NonNullable<BoxRecord['cloud']>, 'controlPlaneUrl' | 'hostSeeded'>;
  },
  thisHubIsControlBox: boolean,
): string | null {
  if (thisHubIsControlBox) return null;
  if (!DOCKER_FAMILY.has(box.provider ?? 'docker')) return null;
  const url = box.cloud?.controlPlaneUrl;
  if (!url || box.cloud?.hostSeeded === true) return null;
  return url;
}

/**
 * The refusal for a destroy of such a copy. Worded as "not found" on purpose
 * (`actionErrorCode` maps it to 404): a 0.34 CLI retries the other hub it knows
 * on `not_found`, which is the control box, so its destroy still lands there.
 */
export function controlBoxCopyRefusal(name: string, url: string): string {
  return `box ${name} is not found on this hub as its own: the control box at ${url} built it and owns it, so this computer's copy was removed and the box is destroyed there (\`agentbox destroy ${name}\` from a current CLI goes there by itself)`;
}
