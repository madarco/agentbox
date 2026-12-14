import { isVzProvider } from '@agentbox/core';
import type { EffectiveConfig } from '@agentbox/config';

/**
 * True when a remote control box (hub) is configured — i.e. `relay.controlPlaneUrl`
 * is set. The canonical predicate for "there is a remote hub to route to", so the
 * cloud-create routing, `ls -g`, and by-name auto-adopt all agree on the condition.
 *
 * Kept dependency-light (type-only import) so any control-plane module can use it
 * without an import cycle.
 */
export function remoteHubConfigured(effective: EffectiveConfig): boolean {
  return Boolean(effective.relay.controlPlaneUrl);
}

/**
 * True when the configured control box IS this machine (`agentbox hub expose`):
 * a box built here then runs on the always-on machine, so there is nothing to
 * warn about. Reads only the deploy record, so it is offline and cheap.
 */
export async function controlBoxIsThisMachine(): Promise<boolean> {
  try {
    const [{ readFile }, { controlPlaneDeployPath }] = await Promise.all([
      import('node:fs/promises'),
      import('@agentbox/sandbox-core'),
    ]);
    const raw = await readFile(controlPlaneDeployPath(), 'utf8');
    return (JSON.parse(raw) as { provider?: string }).provider === 'local';
  } catch {
    return false;
  }
}

/**
 * The one line a create prints when it builds the box on this machine while a
 * control box elsewhere is configured (docs/plans/local-hub-exception-plan.md,
 * decision 8), or null: no control box, the control box is this machine, or
 * the box does not run here (a cloud box that fell back to a local build keeps
 * running in the cloud; a remote-docker box runs on its engine's host).
 * Called where routing has decided `local`, so it prints once per create.
 */
export async function localBuildNotice(
  effective: EffectiveConfig,
  providerName: string,
): Promise<string | null> {
  if (providerName !== 'docker' && !isVzProvider(providerName)) return null;
  if (!remoteHubConfigured(effective)) return null;
  if (await controlBoxIsThisMachine()) return null;
  const here = process.platform === 'darwin' ? 'this Mac' : 'this computer';
  return `Built on ${here}: it stops when ${here} sleeps or shuts down, and the control box does not run it.`;
}
