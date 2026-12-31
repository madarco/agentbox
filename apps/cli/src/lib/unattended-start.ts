/**
 * Docker side of `assertUnattendedStartReady`: the check an agent declares for
 * a start with nobody attached (`-d`, a queued `-i` run). The cloud side runs
 * inside `startDetachedCloudAgent`.
 */
import { execInBox } from '@agentbox/sandbox-docker';
import { assertUnattendedStartReady, resolveAgentSpec } from '@agentbox/sandbox-core';

export async function assertDockerUnattendedStartReady(
  agent: string,
  container: string,
  boxName: string,
): Promise<void> {
  await assertUnattendedStartReady(resolveAgentSpec(agent), boxName, async (script) => {
    const r = await execInBox(container, ['sh', '-c', script], { user: 'vscode' });
    return r.exitCode ?? 1;
  });
}
