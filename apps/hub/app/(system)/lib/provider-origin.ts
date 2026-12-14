/**
 * Which machine each provider row describes.
 *
 * With a control box configured, a cloud create routes there and is built from
 * ITS baked bases (`cloud.viaHub`) — this host's cloud bakes are never used. The
 * hub UI nonetheless reported its own, so `agentbox.localhost` could insist
 * "hetzner — needs bake" while `agentbox hetzner` created boxes fine.
 *
 * Pure so the one rule that matters is testable without a hub or a network: an
 * unreachable control box must never fall back to this host's row under a
 * control-box label. That would not be a degraded answer, it would be a wrong
 * one — a claim about the readiness of a machine we did not reach.
 */
import { isHubRoutableProvider } from '@agentbox/config';
import { isVzProvider } from '@agentbox/core';
import type { ProviderOption } from '../../../lib/boxes/types';

export interface MergeRemoteProvidersInput {
  /** This host's rows, as `listProviders` computed them. */
  local: ProviderOption[];
  /**
   * The control box's rows; `null` when it is configured but unreachable, and
   * `undefined` when there is no control box at all (everything stays local).
   */
  remote: ProviderOption[] | null | undefined;
  /** The control box's URL, for the out-links on a `hub` row. */
  hubUrl?: string;
}

/**
 * Replace every hub-routable (true cloud) row with the control box's.
 *
 * Docker and remote-docker stay local: their bases are local images on a
 * specific machine, not portable snapshots, so no other host can answer for
 * them.
 */
export function mergeRemoteProviders(input: MergeRemoteProvidersInput): ProviderOption[] {
  const { local, remote, hubUrl } = input;
  if (remote === undefined) return local;
  const byId = new Map((remote ?? []).map((p) => [p.id, p]));
  return local.map((p) => {
    if (!isHubRoutableProvider(p.id)) return { ...p, origin: 'local' as const };
    const hub = byId.get(p.id);
    if (!hub) {
      const unreachable = remote === null;
      return {
        ...p,
        origin: 'hub' as const,
        hubUrl,
        configured: false,
        // Undefined, NOT false, when we couldn't reach the box: "no credentials"
        // is a specific claim, and the honest answer is that we don't know. The
        // badge renders undefined as "unknown".
        hasCredentials: unreachable ? undefined : false,
        jobId: undefined,
        baseStatus: undefined,
        baseStaleReason: undefined,
        bakeDiff: undefined,
        reason: unreachable
          ? 'Control box unreachable — its setup state is unknown.'
          : 'Not set up on the control box.',
      };
    }
    // Keep OUR label (the local catalog is the display source) and take
    // everything about readiness from the box that will do the work.
    return { ...hub, label: p.label, origin: 'hub' as const, hubUrl };
  });
}

/**
 * Mark the row this hub's own `box.provider` / `box.remoteDockerHost` names, and
 * only that one: a row taken from a control box carries ITS default, which says
 * nothing about a create on this hub. A remote-docker default matches its
 * `docker:<alias>` row when the list expands hosts, the bare row when it does not.
 */
export function withDefaultProvider(
  providers: readonly ProviderOption[],
  configured: { provider: string; remoteDockerHost?: string } | null,
): ProviderOption[] {
  const { provider, remoteDockerHost } = configured ?? {};
  const specs =
    provider === 'remote-docker' && remoteDockerHost
      ? [`docker:${remoteDockerHost}`, provider]
      : [provider];
  const id = specs.find((s) => providers.some((p) => p.id === s));
  return providers.map((row) => {
    const p = { ...row };
    delete p.default;
    return p.id === id ? { ...p, default: true } : p;
  });
}

/**
 * Drop plain `docker` and list `remote-docker` first, for a hub that has no
 * local docker of its own to offer.
 *
 * Two hubs are in that spot: a deployed control box, whose hub runs in a
 * container with no docker engine (its own engine is the `remote-docker` host
 * `hub`, reached over SSH), and a PC pointed at a control box, where a box built
 * on the laptop would die with the laptop. Either way the remaining docker-shaped
 * choice is remote-docker, so it leads the list.
 */
export function withoutLocalDocker(providers: ProviderOption[]): ProviderOption[] {
  const rest = providers.filter((p) => p.id !== 'docker');
  const remote = rest.filter((p) => p.id === 'remote-docker');
  return [...remote, ...rest.filter((p) => p.id !== 'remote-docker')];
}

/**
 * Whether this hub's machine can run a provider at all. Only the Apple VZ
 * providers have a host requirement: a hub on Linux (every deployed control box)
 * would list them, accept a bake, and fail it with "needs macOS on Apple
 * silicon". A Mac beside that control box bakes and runs its VMs on its own hub.
 */
export function hostRunsProvider(id: string, host: { platform: string; arch: string }): boolean {
  if (!isVzProvider(id)) return true;
  return host.platform === 'darwin' && host.arch === 'arm64';
}
