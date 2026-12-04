// The box steps of a removal (`(iam)/lib/removal.ts`):
//
// - `box-logins`: every box that runs an agent on one of the person's accounts
//   loses that login (the file, and the agent session holding it in memory). A
//   box that is not running and cannot be cleared from outside (a cloud box)
//   gets a mark instead, and whatever brings it back clears it first: the hub's
//   start and resume (`clearPendingLogins`), the attach gate, and the relay,
//   which refuses its next credential post and calls `clearPendingLoginNow`.
// - `boxes`: their boxes are stopped and left unassigned, never destroyed.
//
// A box keeps naming the person's deleted account: an unowned box counts as
// the first owner's, so a box switched to `default` could post the person's
// leftover login into the first owner's. A deleted account is refused by the
// fan-out, and a reassign moves the box onto its new owner's account.
import {
  accountOwnedBy,
  ALL_ORGANIZATIONS,
  DEFAULT_ORGANIZATION_ID,
  isDefaultAccount,
  type AccountsFile,
  type BoxRecord,
  type Provider,
} from '@agentbox/core';
import type { BoxRegistration } from '@agentbox/relay';
import type { ActionResult } from '../../../lib/boxes/backend-types';
import type { PlannedItem, RemovalStepDef, RemovalTarget } from '../../(iam)/lib/removal';

/** What the steps need to know of a box: its registration and this hub's record, merged. */
export interface RemovalBox {
  id: string;
  name: string;
  ownerUserId?: string;
  /** The agents it runs; absent on a box from before per-agent selection, which runs all. */
  agents?: string[];
  /** Logins of agents it does not run but borrows (`--model-auth`), consumed under `accounts`. */
  borrowed?: string[];
  /** agent -> account; an agent not named runs on `default`. */
  accounts: Record<string, string>;
}

export interface BoxRemovalDeps {
  /** The boxes of `organizationId` (registrations and this hub's records). */
  boxes(organizationId?: string): Promise<RemovalBox[]>;
  /** Whether `agent` declares a login file. */
  hasCredential(agent: string): boolean;
  /** Every agent that declares a login (a box with no `agents` runs them all). */
  credentialAgents(): string[];
  /** Every agent, service agents included (who may consume a borrowed login). */
  allAgents(): string[];
  /** The agents among `agents` that import `lender`'s login into their own auth (`modelAuth`). */
  consumersOf(lender: string, agents: readonly string[]): string[];
  /** Stop `agent` in the running box: a service agent's unit, or a TUI agent's session. */
  stopAgent(provider: Provider, record: BoxRecord, agent: string): Promise<void>;
  accounts(): Promise<AccountsFile>;
  /** This hub's record of the box (what a provider is driven with). */
  record(boxId: string): Promise<BoxRecord | undefined>;
  provider(record: BoxRecord): Promise<Provider>;
  clearLogin(
    provider: Provider,
    record: BoxRecord,
    agent: string,
  ): Promise<'cleared' | 'not-running'>;
  /** Start the box through the hub, which clears its marked logins first. */
  start(boxId: string): Promise<{ ok: boolean; error?: string }>;
  stop(boxId: string): Promise<{ ok: boolean; error?: string; refused?: boolean }>;
  probe(record: BoxRecord): Promise<string>;
  clearOwner(boxId: string): Promise<void>;
  /** Pending approvals of box `boxId`: id and what is asked. */
  pendingApprovals(boxId: string): Promise<{ id: string; message: string }[]>;
  marks: {
    of(boxId: string): Promise<string[]>;
    add(boxId: string, agent: string): Promise<void>;
    drop(boxId: string, agent: string): Promise<void>;
  };
}

/** The accounts `t` owns, per agent (ids), as phase 6 counts them: the start's snapshot when there is one. */
export function accountsOf(t: RemovalTarget, file: AccountsFile): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!t.firstOwnerId) return out;
  // What they owned at the start: a plan run again after the subscriptions
  // step deleted the rows still finds them.
  if (t.ownedAccounts) {
    for (const [agent, ids] of Object.entries(t.ownedAccounts)) out.set(agent, new Set(ids));
    return out;
  }
  const add = (agent: string, id: string) => {
    const set = out.get(agent) ?? new Set<string>();
    set.add(id);
    out.set(agent, set);
  };
  for (const row of file.accounts) {
    if (accountOwnedBy(row, t.userId, t.firstOwnerId)) add(row.agent, row.id);
  }
  return out;
}

const loginItem = (boxId: string, agent: string): string => `login:${boxId}:${agent}`;
const consumerItem = (boxId: string, agent: string): string => `consumer:${boxId}:${agent}`;
/** The mark of an agent the box must not run again until it is reassigned. */
export const consumerMark = (agent: string): string => `consumer:${agent}`;
const CONSUMER_NOTE =
  'it imported the login into its own store, which the hub cannot undo or replace: the box never runs it again; recreate the box (destroy it and create a new one)';
const parseLoginItem = (id: string): { boxId: string; agent: string } => {
  const rest = id.slice('login:'.length);
  const at = rest.lastIndexOf(':');
  return { boxId: rest.slice(0, at), agent: rest.slice(at + 1) };
};

export function boxLoginsRemovalStep(deps: BoxRemovalDeps): RemovalStepDef {
  return {
    name: 'box-logins',
    title: 'Logins in boxes',
    order: 30,
    async plan(t) {
      const mine = accountsOf(t, await deps.accounts());
      const items: PlannedItem[] = [];
      for (const box of await deps.boxes(t.organizationId)) {
        const agents = new Set([
          ...(box.agents ?? deps.credentialAgents()),
          ...(box.borrowed ?? []),
        ]);
        for (const agent of agents) {
          // An agent with no login of its own (a service agent) has nothing to lose.
          if (!deps.hasCredential(agent)) continue;
          const account = box.accounts[agent] ?? 'default';
          // `default` is the first owner's login, whoever's box runs it (phase 6).
          const theirs = isDefaultAccount(account)
            ? t.userId === t.firstOwnerId
            : (mine.get(agent)?.has(account) ?? false);
          if (!theirs) continue;
          items.push({
            id: loginItem(box.id, agent),
            label: `${box.name}: ${agent} login (${account})`,
          });
          // An agent that borrowed it has imported it into its own auth state,
          // which only its own script knows: it is stopped, and stays stopped.
          if (box.borrowed?.includes(agent)) {
            for (const consumer of deps.consumersOf(agent, box.agents ?? deps.allAgents())) {
              items.push({
                id: consumerItem(box.id, consumer),
                label: `${box.name}: stop ${consumer} (it imported the ${agent} login)`,
              });
            }
          }
        }
      }
      return items;
    },
    async run(_t, item, opts) {
      if (item.id.startsWith('consumer:')) {
        const rest = item.id.slice('consumer:'.length);
        const at = rest.lastIndexOf(':');
        const boxId = rest.slice(0, at);
        const agent = rest.slice(at + 1);
        // The mark first: whatever brings the box back stops the agent again.
        await deps.marks.add(boxId, consumerMark(agent));
        const record = await deps.record(boxId);
        if (!record) return `marked; ${CONSUMER_NOTE}`;
        if ((await deps.probe(record).catch(() => 'unknown')) !== 'running') {
          return `the box is not running; ${CONSUMER_NOTE}`;
        }
        await deps.stopAgent(await deps.provider(record), record, agent);
        return `stopped; ${CONSUMER_NOTE}`;
      }
      const { boxId, agent } = parseLoginItem(item.id);
      const record = await deps.record(boxId);
      if (!record) {
        // Never reachable from here: the mark makes the relay refuse any login
        // the box posts, and the item ends, naming what is left to do.
        await deps.marks.add(boxId, agent);
        return {
          skipped:
            'this hub has no record of the box to reach it with: it refuses any login the box posts; delete the box, or clear the login from the computer that created it',
        };
      }
      const provider = await deps.provider(record);
      const r = await deps.clearLogin(provider, record, agent);
      if (r === 'cleared') {
        await deps.marks.drop(boxId, agent);
        return 'deleted';
      }
      // Not running: cleared by whatever brings it back. An earlier run that
      // left the mark, and finds it gone, means a start already cleared it.
      if (item.previous === 'retry' && !(await deps.marks.of(boxId)).includes(agent)) {
        return 'deleted when the box started';
      }
      await deps.marks.add(boxId, agent);
      if (opts.wake) {
        const started = await deps.start(boxId);
        if (!started.ok) return { retry: `could not start the box: ${started.error ?? 'failed'}` };
        if (!(await deps.marks.of(boxId)).includes(agent)) return 'deleted (the box was started)';
      }
      return {
        retry:
          'the box is not running, so the login is still on its disk; it is deleted before the agent runs again (or retry with wake)',
      };
    },
  };
}

export function boxesRemovalStep(deps: BoxRemovalDeps): RemovalStepDef {
  return {
    name: 'boxes',
    title: 'Boxes',
    order: 50,
    notes: [
      'Their boxes are stopped and left unassigned, never destroyed: reassign each one to someone, or destroy it.',
    ],
    async plan(t) {
      return (await deps.boxes(t.organizationId))
        .filter((b) => b.ownerUserId === t.userId)
        .map((b) => ({ id: `box:${b.id}`, label: b.name }));
    },
    async run(t, item) {
      const boxId = item.id.slice('box:'.length);
      // Someone took the box since an earlier run: it is theirs, leave it.
      const now = (await deps.boxes(t.organizationId)).find((b) => b.id === boxId);
      if (now?.ownerUserId && now.ownerUserId !== t.userId) {
        return { skipped: 'reassigned since; left to its new owner' };
      }
      // Unassigned first: that is what the removal promises even when the stop
      // has to be retried.
      await deps.clearOwner(boxId);
      const record = await deps.record(boxId);
      if (!record) return 'unassigned; this hub cannot stop it (no record of it here)';
      const state = await deps.probe(record).catch(() => 'unknown');
      if (state === 'stopped' || state === 'missing') return `unassigned; already ${state}`;
      const r = await deps.stop(boxId);
      if (!r.ok) return { retry: `unassigned, not stopped: ${r.error ?? 'the stop failed'}` };
      // Where a stop is a pause (e2b, and hetzner's powered-off server), `ls`
      // shows the box as paused: say so, rather than a state it never shows.
      const after = await deps.probe(record).catch(() => 'unknown');
      return after === 'paused'
        ? `stopped and unassigned (${record.provider ?? 'docker'} shows a stopped box as paused)`
        : 'stopped and unassigned';
    },
  };
}

export function approvalsRemovalStep(deps: BoxRemovalDeps): RemovalStepDef {
  return {
    name: 'approvals',
    title: 'Pending approvals',
    order: 65,
    notice: true,
    notes: ['Pending approvals of their boxes stay; any member can answer them.'],
    async plan(t) {
      const items: PlannedItem[] = [];
      for (const box of (await deps.boxes(t.organizationId)).filter(
        (b) => b.ownerUserId === t.userId,
      )) {
        for (const p of await deps.pendingApprovals(box.id)) {
          items.push({ id: `approval:${p.id}`, label: `${box.name}: ${p.message}` });
        }
      }
      return items;
    },
  };
}

/** The agents among `agents` whose model auth imports `lender`'s login. */
export function consumersOfLogin(
  spec: (
    agent: string,
  ) => { modelAuth?: { sources: readonly { kind: string; agent?: string }[] } } | undefined,
  lender: string,
  agents: readonly string[],
): string[] {
  return agents.filter(
    (a) =>
      a !== lender &&
      (spec(a)?.modelAuth?.sources ?? []).some((s) => s.kind === 'agent' && s.agent === lender),
  );
}

/**
 * A reassign's last step: the marks of the logins it replaced go, nothing else.
 * The subscriptions step switches exactly the box's own agents
 * (`record.agents`) to the new owner's accounts. A borrowed lender's login is
 * not moved by anything, and an agent that imported one cannot be re-fed, so
 * those marks stay until the box is destroyed.
 */
export function removalMarksAssignStep(marks: {
  of(boxId: string): Promise<string[]>;
  drop(boxId: string, agent: string): Promise<void>;
}) {
  return {
    name: 'removal-marks',
    async run(ctx: {
      boxId: string;
      record?: { agents?: string[] };
      registration?: { agents?: string[] };
    }): Promise<string | void> {
      const moved = new Set(ctx.record?.agents ?? ctx.registration?.agents ?? []);
      const marked = await marks.of(ctx.boxId);
      const dropped = marked.filter((m) => !m.startsWith('consumer:') && moved.has(m));
      for (const m of dropped) await marks.drop(ctx.boxId, m);
      const kept = marked.filter((m) => !dropped.includes(m));
      if (marked.length === 0) return;
      return [
        dropped.length > 0 ? `the new owner's login replaced ${dropped.join(', ')}` : '',
        kept.length > 0
          ? `still marked: ${kept.join(', ')} (not replaced by a reassign; recreate the box)`
          : '',
      ]
        .filter(Boolean)
        .join('; ');
    },
  };
}

// -- the wiring ------------------------------------------------------------

function mergeBoxes(regs: BoxRegistration[], records: BoxRecord[]): RemovalBox[] {
  const byId = new Map<string, RemovalBox>();
  for (const r of records) {
    byId.set(r.id, {
      id: r.id,
      name: r.name ?? r.id,
      ...(r.ownerUserId ? { ownerUserId: r.ownerUserId } : {}),
      ...(r.agents ? { agents: [...r.agents] } : {}),
      ...(r.borrowedCredentials?.length ? { borrowed: [...r.borrowedCredentials] } : {}),
      accounts: { ...(r.accounts ?? {}) },
    });
  }
  for (const g of regs) {
    const seen = byId.get(g.boxId);
    const owner = g.ownerUserId ?? seen?.ownerUserId;
    // Either side naming no agents means the box runs them all.
    const agents =
      seen && !seen.agents
        ? undefined
        : g.agents
          ? [...new Set([...(seen?.agents ?? []), ...g.agents])]
          : seen?.agents;
    byId.set(g.boxId, {
      id: g.boxId,
      name: seen?.name ?? g.name ?? g.boxId,
      ...(owner ? { ownerUserId: owner } : {}),
      ...(agents ? { agents } : {}),
      ...(seen?.borrowed ? { borrowed: seen.borrowed } : {}),
      accounts: { ...(g.accounts ?? {}), ...(seen?.accounts ?? {}) },
    });
  }
  return [...byId.values()];
}

/** The hub's own deps, built on first use (this module is also loaded by tests). */
export async function hubBoxRemovalDeps(): Promise<BoxRemovalDeps> {
  const [
    { agentIds, findAgentSpec, readAccounts, readState, mutateState },
    relay,
    access,
    login,
    restart,
  ] = await Promise.all([
    import('@agentbox/sandbox-core'),
    import('@agentbox/relay'),
    import('./box-access'),
    import('./box-login'),
    import('./agent-restart'),
  ]);
  const store = (): NonNullable<typeof globalThis.__AGENTBOX_BOX_SOURCE> => {
    const s = globalThis.__AGENTBOX_BOX_SOURCE;
    if (!s) throw new Error('the hub has no box store yet');
    return s;
  };
  const backend = () => {
    const b = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!b) throw new Error('the hub backend is not up');
    return b;
  };
  return {
    async boxes(organizationId) {
      const [regs, state] = await Promise.all([
        store().listBoxes(organizationId ? { organizationId, teamId: null } : ALL_ORGANIZATIONS),
        readState(),
      ]);
      const records = organizationId
        ? state.boxes.filter(
            (b) => (b.tenant?.organizationId ?? DEFAULT_ORGANIZATION_ID) === organizationId,
          )
        : state.boxes;
      return mergeBoxes(regs, records);
    },
    hasCredential: (agent) => Boolean(findAgentSpec(agent)?.credential),
    credentialAgents: () => agentIds().filter((a) => Boolean(findAgentSpec(a)?.credential)),
    allAgents: () => agentIds(),
    consumersOf: (lender, agents) => consumersOfLogin(findAgentSpec, lender, agents),
    async stopAgent(provider, record, agent) {
      const unit = findAgentSpec(agent)?.service?.name;
      if (!unit) return restart.stopBoxAgentSession(provider, record, agent);
      const r = await provider.exec(record, ['agentbox-ctl', 'stop', unit], { user: 'vscode' });
      if (r.exitCode !== 0) {
        throw new Error(
          `could not stop ${unit}: ${r.stderr.trim() || `exit ${String(r.exitCode)}`}`,
        );
      }
    },
    accounts: () => readAccounts(),
    record: async (id) => (await readState()).boxes.find((b) => b.id === id),
    provider: (record) => access.providerForBox(record),
    clearLogin: (provider, record, agent) =>
      login.clearBoxLogin(provider, record, agent, { stopSession: restart.stopBoxAgentSession }),
    start: (id) => backend().start(id),
    stop: (id) => backend().stop(id),
    probe: async (record) => (await access.providerForBox(record)).probeState(record),
    async clearOwner(id) {
      const reg = await store().getBox(id, ALL_ORGANIZATIONS);
      if (reg && reg.ownerUserId) {
        const rest = { ...reg };
        delete rest.ownerUserId;
        await store().registerBox(rest, await store().boxTenant?.(id));
      }
      await mutateState((state) => ({
        ...state,
        boxes: state.boxes.map((b) => {
          if (b.id !== id || !b.ownerUserId) return b;
          const rest = { ...b };
          delete rest.ownerUserId;
          return rest;
        }),
      }));
    },
    async pendingApprovals(id) {
      const rows = await store().listPendingPrompts(id, ALL_ORGANIZATIONS);
      return rows.map((r) => ({ id: r.id, message: r.ev.message || r.method }));
    },
    marks: {
      of: (id) => relay.loginClearOf(id),
      add: (id, agent) => relay.markLoginClear(id, agent),
      drop: (id, agent) => relay.dropLoginClear(id, agent),
    },
  };
}

/**
 * Before box `record` runs its agents again (the hub started or resumed it):
 * delete every login it is marked to lose. A throw fails the start, so a box
 * with a pending login never reports a clean start.
 */
export async function clearPendingLogins(
  record: BoxRecord,
  provider: Provider,
  deps?: Pick<BoxRemovalDeps, 'clearLogin' | 'marks' | 'hasCredential' | 'stopAgent'>,
): Promise<void> {
  const d = deps ?? (await hubBoxRemovalDeps());
  const agents = await d.marks.of(record.id);
  for (const agent of agents) {
    // An agent that imported a removed person's login: stopped on every start.
    // Nothing replaces that import today, so the mark stays until the box is
    // destroyed; the box must be recreated to run it again.
    if (agent.startsWith('consumer:')) {
      const consumer = agent.slice('consumer:'.length);
      await d.stopAgent(provider, record, consumer);
      console.warn(
        `[hub] ${record.name}: ${consumer} stays stopped (it imported a removed person's login); recreate the box to run it`,
      );
      continue;
    }
    if (!d.hasCredential(agent)) {
      await d.marks.drop(record.id, agent);
      continue;
    }
    const r = await d.clearLogin(provider, record, agent);
    if (r !== 'cleared') {
      throw new Error(
        `${record.name}: the ${agent} login of a removed person could not be deleted (the box is not running)`,
      );
    }
    await d.marks.drop(record.id, agent);
  }
}

const clearing = new Set<string>();

/** The relay saw a marked box post a login, so it runs: delete it now. */
export async function clearPendingLoginNow(boxId: string, agent: string): Promise<void> {
  const key = `${boxId}/${agent}`;
  if (clearing.has(key)) return;
  clearing.add(key);
  try {
    await clearNow(boxId, agent);
  } finally {
    clearing.delete(key);
  }
}

async function clearNow(boxId: string, agent: string): Promise<void> {
  const d = await hubBoxRemovalDeps();
  if (!(await d.marks.of(boxId)).includes(agent)) return;
  if (!d.hasCredential(agent)) {
    await d.marks.drop(boxId, agent);
    return;
  }
  const record = await d.record(boxId);
  if (!record) return;
  const r = await d.clearLogin(await d.provider(record), record, agent);
  if (r === 'cleared') await d.marks.drop(boxId, agent);
}

/** The backend slice: `clearLoginsBeforeAttach` (the attach gate's half of the start path). */
export function createBoxRemovalBackend(deps: {
  start(id: string): Promise<ActionResult>;
  marks?: Pick<BoxRemovalDeps['marks'], 'of'>;
}) {
  return {
    async clearLoginsBeforeAttach(id: string): Promise<ActionResult> {
      const of = deps.marks?.of ?? (await import('@agentbox/relay')).loginClearOf;
      const marks = await of(id);
      const blocked = marks.filter((m) => m.startsWith('consumer:')).map((m) => m.slice(9));
      if (blocked.length > 0) {
        return {
          ok: false,
          error: `box ${id}'s ${blocked.join(', ')} imported the login of a removed person into its own store, which the hub cannot replace: it stays stopped. Recreate the box (agentbox destroy ${id}, then create a new one)`,
        };
      }
      if (marks.length === 0) return { ok: true as const };
      const r = await deps.start(id);
      return r.ok
        ? r
        : {
            ok: false,
            error: `box ${id} still holds the login of a removed person and could not be started to delete it: ${r.error}`,
          };
    },
  };
}
