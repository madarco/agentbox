import type { AgentId } from '@agentbox/core';
import type { EffectiveConfig } from '@agentbox/config';
import { launchedWithRemoteControl, launchedWithSkipPermissions } from '@agentbox/cli-kit';
import { recordBoxRemoteControl, recordBoxSkipPermissions } from '@agentbox/sandbox-core';
import { loadAgentModuleOrNull } from '../agents/index.js';

/**
 * Record on the box whether `agent` was launched at create with its
 * skip-permissions flag (`launchedArgs`: the argv it was given), so every
 * relaunch follows that choice. `remoteControl`: the create's own
 * `--remote-control` flag; only that is recorded, never the flag the
 * `<agent>.remoteControl` setting added, so a box created under the setting
 * follows the setting when it changes. No-op for an agent with no such flag, and for a
 * box this machine has no record of. Never throws: a box that misses it only
 * falls back to the config default on a restart, as before.
 */
export async function recordCreateSkipPermissions(
  boxId: string,
  agent: AgentId,
  launchedArgs: readonly string[],
  remoteControl?: boolean,
): Promise<void> {
  try {
    const mod = await loadAgentModuleOrNull(agent);
    if (!mod) return;
    const skip = launchedWithSkipPermissions(mod.runtime, launchedArgs);
    if (skip !== undefined) await recordBoxSkipPermissions(boxId, agent, skip);
    if (remoteControl === true && launchedWithRemoteControl(mod.runtime, launchedArgs)) {
      await recordBoxRemoteControl(boxId, agent, true);
    }
  } catch {
    // Best-effort, see above.
  }
}

/**
 * A queued create's choice: the job's own args through the agent's rule under
 * the job's config (`createOpts.dangerouslySkipPermissions` is already in it).
 */
export async function recordQueuedSkipPermissions(
  boxId: string,
  agent: AgentId,
  jobArgs: readonly string[] | undefined,
  cfg: EffectiveConfig,
  remoteControl?: boolean,
): Promise<void> {
  try {
    const mod = await loadAgentModuleOrNull(agent);
    if (!mod?.runtime.skipPermissions) return;
    const launched = mod.runtime.skipPermissions.apply([...(jobArgs ?? [])], cfg);
    await recordCreateSkipPermissions(boxId, agent, launched, remoteControl);
  } catch {
    // Best-effort, see recordCreateSkipPermissions.
  }
}
