// The `subscriptions` step of a reassign (assign.ts): the box moves onto its
// new owner's subscriptions, by a hot switch of each agent to the account the
// new owner's boxes use (their choice, else their own default login). Its
// check runs before the owner changes: a new owner with no login for one of
// the box's agents stops the reassign with nothing changed.
import {
  findAccount,
  isDefaultAccount,
  resolveOwnerAccount,
  type AccountsFile,
  type AgentSyncSpec,
} from '@agentbox/core';
import type { AssignStep, AssignStepContext } from '../../(boxes)/lib/assign';
import type { SwitchRequest, SwitchResult } from './account-switch';

export interface ReassignSubscriptionDeps {
  /** The hub's first owner; null on a hub without users (nothing to move). */
  firstOwner(): Promise<string | null>;
  accounts(): Promise<AccountsFile>;
  /** A person's chosen account per agent for new boxes. */
  choices(userId: string): Promise<Record<string, string>>;
  /** Whether a login (or a pasted token) is stored for `agent`/`account`. */
  hasLogin(agent: string, account: string): Promise<boolean>;
  agentSpec(agent: string): AgentSyncSpec | undefined;
  switchAccount(boxId: string, req: SwitchRequest): Promise<SwitchResult>;
  personName(userId: string): Promise<string>;
  /**
   * Why the box's `agent` login file cannot be deleted now (a cloud box that
   * is not running), or null. Asked before the owner changes.
   */
  loginClearProblem?(boxId: string, agent: string): Promise<string | null>;
  /**
   * Delete the box's `agent` login file: a move onto a token account restarts
   * the agent with the token and leaves the file, which is the previous
   * owner's login. `stopSession` also ends the agent's session, for a switch
   * that did not restart it. `shared`: the login sits in a config volume other
   * boxes use, which is left alone.
   */
  clearLoginFile?(
    boxId: string,
    agent: string,
    opts: { stopSession: boolean },
  ): Promise<'cleared' | 'not-running' | 'shared'>;
}

interface Move {
  agent: string;
  from: string;
  to: string;
  /** From a login onto a token: the previous login file has to go. */
  clearsLogin: boolean;
}

/** What has to move: each agent of the box that holds a login, to the new owner's account. */
async function plan(
  ctx: AssignStepContext,
  d: ReassignSubscriptionDeps,
): Promise<{ moves: Move[] } | { problem: string } | null> {
  const firstOwner = await d.firstOwner();
  if (!firstOwner) return null;
  const agents = ctx.record?.agents ?? ctx.registration?.agents ?? [];
  const accounts = ctx.record?.accounts ?? ctx.registration?.accounts ?? {};
  const file = await d.accounts();
  const choices = await d.choices(ctx.to);
  const moves: Move[] = [];
  for (const agent of agents) {
    if (!d.agentSpec(agent)?.credential) continue;
    const r = resolveOwnerAccount({
      file,
      agent,
      owner: ctx.to,
      firstOwner,
      ...(choices[agent] ? { choice: choices[agent] } : {}),
    });
    const name = await d.personName(ctx.to);
    if ('problem' in r || !(await d.hasLogin(agent, r.id))) {
      return {
        problem: `${name} has no ${agent} login on this hub; they can push one with \`agentbox hub credentials push\` from their computer, then reassign again`,
      };
    }
    const from = accounts[agent] ?? 'default';
    if (from !== r.id) {
      // An account the store no longer has counts as a login: its file may still be there.
      const isToken = (id: string): boolean => {
        const kind = isDefaultAccount(id) ? 'login' : findAccount(file, agent, id)?.kind;
        return kind === 'api-key' || kind === 'setup-token';
      };
      moves.push({ agent, from, to: r.id, clearsLogin: !isToken(from) && isToken(r.id) });
    }
  }
  return { moves };
}

export function subscriptionsAssignStep(deps: () => ReassignSubscriptionDeps | null): AssignStep {
  return {
    name: 'subscriptions',
    async check(ctx) {
      const d = deps();
      if (!d) return null;
      const p = await plan(ctx, d);
      if (!p) return null;
      if ('problem' in p) return p.problem;
      for (const m of p.moves) {
        if (!m.clearsLogin || !d.loginClearProblem) continue;
        const problem = await d.loginClearProblem(ctx.boxId, m.agent);
        if (problem) return `${m.agent}: ${problem}`;
      }
      return null;
    },
    async run(ctx) {
      const d = deps();
      if (!d) return 'this hub has no account store';
      const p = await plan(ctx, d);
      if (!p) return 'a hub without users: nothing to move';
      if ('problem' in p) throw new Error(p.problem);
      if (p.moves.length === 0) return "already on the new owner's subscriptions";
      const done: string[] = [];
      for (const m of p.moves) {
        const r = await d.switchAccount(ctx.boxId, {
          agent: m.agent,
          account: m.to,
          reason: 'manual',
        });
        if (r.kind !== 'ok') {
          const why = 'error' in r ? r.error : r.kind;
          throw new Error(`${m.agent} could not move to '${m.to}': ${why}`);
        }
        let left = '';
        // Login to login overwrites the file. Onto a token it would stay behind,
        // holding the previous owner's login; it goes once the switch has held.
        if (m.clearsLogin && d.clearLoginFile) {
          const cleared = await d.clearLoginFile(ctx.boxId, m.agent, {
            stopSession: !r.restarted,
          });
          if (cleared === 'not-running') {
            throw new Error(
              `${m.agent}: the box is not running, so the previous owner's login is still in it: start it and reassign again`,
            );
          }
          if (cleared === 'shared') {
            left = ` (the previous login stays in the ${m.agent} config volume this box shares)`;
          }
        }
        done.push(`${m.agent} ${isDefaultAccount(m.from) ? 'default' : m.from} -> ${m.to}${left}`);
      }
      return done.join(', ');
    },
  };
}
