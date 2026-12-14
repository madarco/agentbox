import type { BoxRecord } from './box-record.js';

/** The bits of a box that decide which hub owns it. */
export type HubOwned = Pick<BoxRecord, 'provider'> & {
  cloud?: Pick<NonNullable<BoxRecord['cloud']>, 'controlPlaneUrl' | 'hostSeeded'>;
};

/** True for the two providers whose boxes run on a docker engine this machine's hub drives. */
export function isDockerProvider(name: string): boolean {
  return name === 'docker' || name === 'remote-docker';
}

/** The three Apple Virtualization kinds: VMs on this Mac, which no other hub can run. */
export function isVzProvider(name: string): boolean {
  return name === 'vz' || name === 'vz-macos' || name === 'vz-omarchy';
}

/**
 * Whether the hub that OWNS this box runs on THIS machine — the `preferLocal`
 * answer for any box op, and the hub's `hostedHere` on the Box payload. **The one
 * ownership predicate**: a lifecycle/destroy op can only be served by the hub that
 * owns the box, and getting this wrong sends the op to a hub that never registered
 * the box (→ `not_found`), or worse to one that only holds an ADOPTED copy of its
 * record and answers for it. True for the provider families the LOCAL hub drives
 * directly:
 *   - `vz`, `vz-macos`, `vz-omarchy` — VMs on this Mac.
 *   - `docker` — a container on this machine.
 *   - `remote-docker` — a container on another machine's engine, but the box
 *     registers with the LOCAL relay (the local hub drives the remote engine over
 *     SSH), so its owner is still local — unless a control box BUILT it (its own
 *     engine `docker:hub`, or one shared with it). Adoption writes that box into
 *     this machine's state.json, and the local hub can often dial the same engine,
 *     so a destroy sent here removed the container and left the control box
 *     listing it as running. The recorded plane tells the two apart.
 * A plane on a box this machine seeded itself (`hostSeeded`: an inline create next
 * to a control box) is only its relay: the control box may have no way to dial
 * that engine, so the compute stays with the hub here.
 *
 * Cloud providers (e2b/vercel/hetzner/daytona/digitalocean) are owned by whichever
 * hub is configured, so they are NOT local-owned. Every caller MUST use this rather
 * than an inline `provider === 'docker'` check — copies drift; a new provider is
 * classified here once. Pass the whole record: a narrowed object without `cloud`
 * loses the half of the answer above.
 */
export function boxOwningHubIsLocal(box: HubOwned): boolean {
  const provider = box.provider ?? 'docker';
  if (isVzProvider(provider)) return true;
  if (!isDockerProvider(provider)) return false;
  return !box.cloud?.controlPlaneUrl || box.cloud.hostSeeded === true;
}

/**
 * Providers whose web and VNC URLs are an SSH `-L` forward on the loopback of
 * whichever machine opens it (hetzner, digitalocean). Such a URL is only usable
 * on the machine that minted it.
 */
export function isSshForwardProvider(name: string): boolean {
  return name === 'hetzner' || name === 'digitalocean';
}

/**
 * True for an SSH-forward box (hetzner/DO) that a control box knows (its record
 * carries `cloud.controlPlaneUrl`), as seen from a machine that is NOT that
 * control box. Its owning hub answers web/VNC with a forward on ITS loopback,
 * useless anywhere else, so the URL is resolved on this machine instead: this
 * machine's hub opens its own forward over the box's ControlMaster and routes the
 * Portless name to it. Lifecycle stays with the owning hub.
 *
 * The caller says whether it is the control box itself (`isControlBoxProcess`),
 * whose own records carry its URL too and resolve as usual.
 */
export function boxLinksResolveOnThisMachine(box: HubOwned, thisIsControlBox = false): boolean {
  if (thisIsControlBox) return false;
  if (!isSshForwardProvider(box.provider ?? 'docker')) return false;
  return Boolean(box.cloud?.controlPlaneUrl);
}
