// A pasted account's new token (setup token, API key), into the boxes on it.
//
// A pasted token is an env var. A docker box reads it from the hub's store at
// each agent start (the exec carries the record's account env); every other
// box sources `/run/agentbox/agent.env`, which is written at create and on a
// wake, so a replaced token reached no running box until it was stopped and
// woken again. This rewrites that file on every running box on the account
// (the agent picks it up when it next starts), and restarts the agent on the
// boxes asked for (`credentials renew --box`, a switch to the same account).
import type { BoxRecord } from '@agentbox/core';
import type { AccountRenewView } from './types';

export interface TokenApplyDeps {
  /** Every box whose record names `account` for `agent`. */
  boxesOn(agent: string, account: string): Promise<BoxRecord[]>;
  /** The box's runtime state (`running`, `paused`, `stopped`, ...). */
  boxState(box: BoxRecord): Promise<string>;
  /** Rewrite a running non-docker box's agent env file from its record. */
  rewriteCloudEnv(box: BoxRecord): Promise<void>;
  /** Make the box's own config take the token before a restart (claude asks first). */
  prepareToken?(box: BoxRecord, agent: string, account: string): Promise<void>;
  /** Kill the agent's session and start it again, resuming its conversation. */
  restartAgent(box: BoxRecord, agent: string): Promise<void>;
}

export interface TokenApplyRequest {
  agent: string;
  account: string;
  /** Only these boxes (ids or names); each must be on the account. Default: all. */
  boxIds?: readonly string[];
  /** Restart the agent on the boxes this call reaches. */
  restart?: boolean;
}

const isDocker = (box: BoxRecord): boolean => (box.provider ?? 'docker') === 'docker';

/** Rewrite (and with `restart`, restart) every box on the account. Never throws for one box. */
export async function applyTokenToBoxes(
  deps: TokenApplyDeps,
  req: TokenApplyRequest,
): Promise<AccountRenewView | { error: string }> {
  const ref = `${req.agent} ${req.account}`;
  const all = await deps.boxesOn(req.agent, req.account);
  let boxes = all;
  if (req.boxIds?.length) {
    const missing = req.boxIds.filter((id) => !all.some((b) => b.id === id || b.name === id));
    if (missing.length > 0) {
      return {
        error: `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on ${ref}`,
      };
    }
    boxes = all.filter((b) => req.boxIds!.includes(b.id) || req.boxIds!.includes(b.name));
  }
  const output: string[] = [];
  let pushed = 0;
  let failed = 0;
  for (const box of boxes) {
    try {
      const state = await deps.boxState(box);
      if (state === 'paused') {
        // A pause keeps the agent's process, and with it the old token: a
        // resume does not restart it.
        output.push(
          `${box.name}: paused; its ${req.agent} keeps the old token until it restarts (resume the box, then \`agentbox credentials renew ${ref} --skip-sign-in --box ${box.name}\`)`,
        );
        continue;
      }
      if (state !== 'running') {
        output.push(`${box.name}: ${state}; it gets the new token when it starts`);
        continue;
      }
      if (!isDocker(box)) await deps.rewriteCloudEnv(box);
      // Approved now, restart or not: the next start may be a CLI one that
      // never approves (claude then sits on "use this API key?", default No).
      await deps.prepareToken?.(box, req.agent, req.account);
      if (req.restart) {
        await deps.restartAgent(box, req.agent);
        output.push(`${box.name}: ${req.agent} restarted on the new token`);
      } else {
        output.push(
          `${box.name}: ${req.agent} uses the new token from its next start (\`agentbox credentials renew ${ref} --skip-sign-in --box ${box.name}\` restarts it now)`,
        );
      }
      pushed += 1;
    } catch (err) {
      failed += 1;
      output.push(`${box.name}: failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { pushed, failed, output };
}
