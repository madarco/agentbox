import { log } from '@clack/prompts';
import { isOtherHubDockerBox, type BoxRecord } from '@agentbox/core';

/**
 * Bail out with a clear, actionable error when a Docker-specific command is
 * invoked against a non-Docker box. Use this in commands whose internals
 * (`docker exec`, named volumes, in-box tmux session probing, etc.) haven't
 * been re-implemented for the provider abstraction yet — better to fail fast
 * with a hint than to surface a confusing docker-not-found stack.
 *
 * Returns when the box is Docker-backed; calls `process.exit(2)` otherwise.
 */
export function requireDockerProvider(box: BoxRecord, commandName: string): void {
  const provider = box.provider ?? 'docker';
  exitIfOtherHubDockerBox(box, commandName);
  if (provider === 'docker') return;
  log.error(
    `\`agentbox ${commandName}\` doesn't yet support cloud boxes (this box's provider is '${provider}').`,
  );
  log.info(
    "Cloud-provider routing for this command is on the Phase 3 backlog. For now: use `agentbox url` for web access, `agentbox-ctl git push` from inside the sandbox via SSH/web terminal, or fall back to the cloud provider's own console.",
  );
  process.exit(2);
}

/** The control box a docker box another hub owns runs on: its URL's host, for messages. */
export function owningHubLabel(box: Pick<BoxRecord, 'cloud'>): string {
  const url = box.cloud?.controlPlaneUrl ?? '';
  try {
    return new URL(url).host || url || 'another hub';
  } catch {
    return url || 'another hub';
  }
}

/**
 * Why a docker box another hub owns is out of reach here, in one sentence:
 * its container and volumes are on that control box's engine, and its hub
 * serves exec and files only for remote-docker boxes, so nothing on this
 * computer can read or write it. Pure.
 */
export function otherHubDockerReason(box: Pick<BoxRecord, 'name' | 'cloud'>): string {
  const hub = owningHubLabel(box);
  return `${box.name} is a docker box on the control box ${hub}, whose engine this computer cannot reach; use it from ${hub} (its web UI or a terminal there)`;
}

/**
 * Exit with a clear error when `box` is a docker box another hub owns: a
 * command that drives the docker engine here (`docker exec`, volumes, inspect)
 * would otherwise act on a container that is not on this machine.
 */
export function exitIfOtherHubDockerBox(box: BoxRecord, commandName: string): void {
  if (!isOtherHubDockerBox(box)) return;
  log.error(`\`agentbox ${commandName}\`: ${otherHubDockerReason(box)}.`);
  process.exit(2);
}
