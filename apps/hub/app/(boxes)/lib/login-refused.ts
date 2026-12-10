// An agent that refused its login at launch (the create's first-turn check saw
// its "log in again" screen) is auth evidence on the account the box runs it
// on, as a transcript's refusal line would be: the screen comes before any
// transcript, so without this `credentials ls` kept calling the account ok.

/** Record the refusal; false when this hub keeps no auth evidence. Never throws. */
export async function recordLoginRefused(
  box: { id: string; name?: string },
  agent: string,
): Promise<boolean> {
  const history = globalThis.__AGENTBOX_HUB_HISTORY;
  if (!history?.recordCredentialsDead) return false;
  try {
    await history.recordCredentialsDead({
      boxId: box.id,
      ...(box.name ? { boxName: box.name } : {}),
      agent,
      ts: new Date().toISOString(),
      error: 'login-expired',
    });
    return true;
  } catch {
    return false;
  }
}

/** {@link recordLoginRefused} for an agent start that failed with sandbox-cloud's `AgentAuthError`. */
export async function reportLoginRefused(
  err: unknown,
  box: { id: string; name?: string },
): Promise<void> {
  // By name, not `instanceof`: the error can come from another copy of the package.
  if (!(err instanceof Error) || err.name !== 'AgentAuthError') return;
  const agent = (err as Error & { agent?: unknown }).agent;
  if (typeof agent === 'string') await recordLoginRefused(box, agent);
}
