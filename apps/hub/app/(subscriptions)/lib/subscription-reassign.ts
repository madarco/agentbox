// The `subscriptions` step of a reassign (assign.ts): the box moves onto its
// new owner's subscriptions, by a hot switch of each agent to the account the
// new owner's boxes use (their choice, else their own default login). Its
// check runs before the owner changes: a new owner with no login for one of
// the box's agents stops the reassign with nothing changed.
import {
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
}

interface Move {
  agent: string;
  from: string;
  to: string;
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
    if (from !== r.id) moves.push({ agent, from, to: r.id });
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
      return p && 'problem' in p ? p.problem : null;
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
        done.push(`${m.agent} ${isDefaultAccount(m.from) ? 'default' : m.from} -> ${m.to}`);
      }
      return done.join(', ');
    },
  };
}
