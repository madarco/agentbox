// The accounts procedures: the named LLM accounts (subscriptions) of this hub's
// machine, their defaults, the on-limit policy and the hub-driven sign-in.
// Served at /api/v1/accounts/* and /api/rpc/accounts/* (lib/orpc-handlers.ts).
//
// Accounts live in files under ~/.agentbox (accounts.json, the secrets, the
// config), which belong to the machine and not to an organization: nothing
// here reads `context.tenant`.
import { ORPCError } from '@orpc/server';
import { apiError } from '@agentbox/hub-api';
import { hub } from '@/lib/orpc';
import type { AccountResult } from '@/lib/boxes/backend-types';
import {
  accountCallerOf,
  accountMeant,
  ensurePersonalDefault,
  actsAsFirstOwner,
  importForPerson,
  ownerForNewRow,
  ownerNamesOf,
  personalChoices,
  sees,
  setPersonalChoice,
} from './account-owners';
import type { AccountImportItem } from './account-import';
import {
  findAccount,
  accountOwnedBy,
  isDefaultAccount,
  normalizeAccountName,
  type AccountsFile,
} from '@agentbox/core';
import { readAccounts, upsertAccount } from '@agentbox/sandbox-core';

const BACKEND_UNAVAILABLE = 'hub backend unavailable (run the hub server)';

/** The in-process host backend; the hosted (Postgres) hub has none and answers 503. */
const withBackend = hub.middleware(async ({ next }) => {
  const backend = globalThis.__AGENTBOX_HUB_BACKEND;
  if (!backend) throw apiError('backend_unavailable', BACKEND_UNAVAILABLE);
  return next({ context: { backend } });
});

/** After the 503, as the routes always checked: a body that is not JSON. */
const jsonBody = hub.middleware(async ({ context, next }) => {
  if (context.invalidJsonBody) throw apiError('invalid_request', 'body is not valid JSON');
  return next();
});

/**
 * A device token imports its own accounts only: `machine` keys the mappings a
 * create resolves a PC's names through, the tombstones and the pasted-token
 * setter, so one device must not act as another. The owner's API key keeps
 * acting for any machine. Reads the raw input (it runs before validation).
 */
const ownMachineOnly = hub.middleware(async ({ context, next }, input: unknown) => {
  const actor = context.actor;
  if (actor.kind === 'device') {
    const items = (input as { items?: unknown } | null | undefined)?.items;
    const other = Array.isArray(items)
      ? items.find((i) => (i as { machine?: unknown } | null)?.machine !== actor.deviceId)
      : undefined;
    if (other !== undefined)
      throw apiError('forbidden', 'a device can only import its own accounts');
  }
  return next();
});

/**
 * An account write (sign-in, renew, remove) needs the account's owner or an
 * admin, and acts on the row the caller means (their own `work_2` when they
 * say `work`, their own default login when they say `default`): the handlers
 * read `context.accountId`. A sign-in for a name the caller does not have yet
 * creates their row first, so the new login is theirs.
 */
const ownAccount = (creates: boolean) =>
  hub.middleware(async ({ context, next }, input: unknown) => {
    const i = input as {
      agent?: unknown;
      id?: unknown;
      params?: { agent?: unknown; id?: unknown };
    };
    const agent = i?.params?.agent ?? i?.agent;
    const id = i?.params?.id ?? i?.id;
    const none: { accountId: string | undefined } = { accountId: undefined };
    if (typeof agent !== 'string' || typeof id !== 'string') return next({ context: none });
    const caller = await accountCallerOf(context);
    // A sign-in of `default` by someone with no default login row yet makes it.
    if (creates && isDefaultAccount(id) && caller.userId && !actsAsFirstOwner(caller)) {
      const row = await ensurePersonalDefault(agent, caller.userId);
      const own: { accountId: string | undefined } = { accountId: row.id };
      return next({ context: own });
    }
    const meant = accountMeant(caller, await readAccounts(), agent, id, { create: creates });
    if ('problem' in meant) throw apiError('forbidden', meant.problem);
    if ('create' in meant && creates) {
      await upsertAccount({
        agent,
        id: meant.id,
        kind: 'login',
        createdAt: new Date().toISOString(),
        ...(caller.userId ? { ownerUserId: caller.userId } : {}),
        ...(meant.name ? { name: meant.name } : {}),
      });
    }
    const resolved: { accountId: string | undefined } = { accountId: meant.id };
    return next({ context: resolved });
  });
const ownAccountOnly = ownAccount(false);
const ownAccountOrNew = ownAccount(true);

/**
 * The id a replace names: an existing row's id as given (older ids may hold
 * `-`), else the name normalized the way the backend stores a new one, so a
 * differently cased name cannot slip past the ownership check.
 */
function replaceIdOf(file: AccountsFile, agent: string, id: string): string {
  const raw = id.trim();
  if (findAccount(file, agent, raw)) return raw;
  const n = normalizeAccountName(raw);
  return n.problem === undefined ? n.name : raw;
}

function unwrap<T>(r: AccountResult<T>): T {
  if (!r.ok) throw apiError(r.code, r.error);
  return r.value;
}

/**
 * A failure of the store or the config (a corrupt accounts.json names itself):
 * the error envelope with its message, which the CLI shows, never a bare 500.
 */
async function orInternal<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ORPCError) throw e;
    throw apiError('internal', e instanceof Error ? e.message : String(e));
  }
}

/** A query parameter as `URLSearchParams.get` read it: the first value, `''` kept. */
function queryParam(input: unknown, key: string): string | undefined {
  const v = (input as Record<string, unknown> | null | undefined)?.[key];
  if (typeof v === 'string') return v;
  return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined;
}

const a = hub.accounts;

export const accountsRouter = hub.accounts.router({
  list: a.list.handler(async ({ context, input }) => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    // Host-machine state, like checkouts: the hosted/Postgres path holds none.
    if (!backend) return { accounts: [], agents: [], defaults: {} };
    const project = queryParam(input, 'project');
    const listed = await orInternal(() => backend.listAccounts(project ? { project } : {}));
    const caller = await accountCallerOf(context);
    if (!caller.firstOwner) {
      return { ...listed, accounts: listed.accounts.map(withoutOwnerId) };
    }
    // On a hub with users: a person sees their own accounts, an admin all of
    // them, each with its owner.
    const own = listed.accounts.filter((v) => sees(caller, v));
    // `default` (and any row from before owners) is the first owner's.
    const names = await ownerNamesOf([...own, { ownerUserId: caller.firstOwner }]);
    const first = caller.firstOwner;
    const accounts = own.map((v) => {
      const id = v.ownerUserId ?? first;
      return { ...withoutOwnerId(v), owner: { id, name: names.get(id) ?? id } };
    });
    if (actsAsFirstOwner(caller)) return { ...listed, accounts };
    const choices = await personalChoices(caller.userId!);
    const defaults = Object.fromEntries(
      Object.keys(listed.defaults ?? {}).map((agent) => [
        agent,
        personalDefaultView(choices[agent], personalDefaultIdOf(own, agent)),
      ]),
    );
    // The default marks follow the person's own choice, not the hub-wide one.
    const marked = accounts.map((v) => {
      const own = { ...v };
      delete own.default;
      return defaults[v.agent]?.account === v.id
        ? { ...own, default: { global: true as const } }
        : own;
    });
    return { ...listed, accounts: marked, ...(listed.defaults ? { defaults } : {}) };
  }),

  add: a.add
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () => {
        const caller = await accountCallerOf(context);
        const ownerUserId = ownerForNewRow(
          caller,
          (input as { ownerUserId?: unknown } | null)?.ownerUserId,
        );
        // Replacing a token: only on an account the caller may change, by the
        // name they gave it. The name is matched as the backend will store it
        // (`Work` is `work`), and a replace never creates a row: a name the
        // caller has no row of is refused, never resolved to someone else's.
        const b = input as { agent?: unknown; id?: unknown; replace?: unknown } | null;
        let body = input;
        if (b?.replace === true && typeof b.agent === 'string' && typeof b.id === 'string') {
          const file = await readAccounts();
          const meant = accountMeant(caller, file, b.agent, replaceIdOf(file, b.agent, b.id));
          if ('problem' in meant) throw apiError('forbidden', meant.problem);
          if ('create' in meant) {
            throw apiError('not_found', `you have no ${b.agent} account '${b.id}' to replace`);
          }
          body = { ...b, id: meant.id } as typeof input;
        }
        const { applied, ...account } = unwrap(
          await context.backend.addPastedAccount(body, {
            ...(ownerUserId ? { userId: ownerUserId } : {}),
            firstOwner: caller.firstOwner,
            ...(caller.admin ? { admin: true } : {}),
          }),
        );
        return { account, ...(applied ? { applied } : {}) };
      }),
    ),

  import: a.import
    .use(withBackend)
    .use(jsonBody)
    .use(ownMachineOnly)
    .handler(({ context, input }) =>
      orInternal(async () => {
        const caller = await accountCallerOf(context);
        // Anyone but the first owner: their logins and keys become theirs, and
        // their `default` their own default login, never the hub-wide one.
        if (!actsAsFirstOwner(caller)) {
          const items = (input as { items?: unknown } | null)?.items;
          if (!Array.isArray(items) || items.length === 0 || items.length > 64) {
            throw apiError('invalid_request', 'items must be an array of 1 to 64 entries');
          }
          return {
            results: await importForPerson(
              caller.userId!,
              items as AccountImportItem[],
              caller.firstOwner,
            ),
          };
        }
        return { results: unwrap(await context.backend.importAccounts(input)) };
      }),
    ),

  defaults: a.defaults.handler(async ({ context, input }) => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) return { defaults: {} };
    const caller = await accountCallerOf(context);
    if (!actsAsFirstOwner(caller)) {
      const choices = await personalChoices(caller.userId!);
      const rows = (await readAccounts()).accounts;
      const agents = [...new Set(rows.map((r) => r.agent))];
      return {
        defaults: Object.fromEntries(
          agents.map((agent) => [
            agent,
            personalDefaultView(
              choices[agent],
              rows.find(
                (r) => r.agent === agent && r.personalDefault && r.ownerUserId === caller.userId,
              )?.id,
            ),
          ]),
        ),
      };
    }
    const project = queryParam(input, 'project');
    return orInternal(async () => ({
      defaults: unwrap(await backend.getAccountDefaults(project ? { project } : {})),
    }));
  }),

  setDefault: a.setDefault
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () => {
        const caller = await accountCallerOf(context);
        if (!actsAsFirstOwner(caller)) {
          // A person's own choice for their boxes: one of their own accounts.
          const b = (input ?? {}) as { agent?: unknown; account?: unknown };
          if (typeof b.agent !== 'string') throw apiError('invalid_request', 'agent is required');
          if (b.account !== null && typeof b.account !== 'string') {
            throw apiError('invalid_request', 'account must be a string or null');
          }
          let chosen: string | null = b.account;
          if (typeof b.account === 'string' && b.account !== 'default') {
            const meant = accountMeant(caller, await readAccounts(), b.agent, b.account);
            const row =
              'existing' in meant
                ? findAccount(await readAccounts(), b.agent, meant.id)
                : undefined;
            if (!row || !accountOwnedBy(row, caller.userId, caller.firstOwner)) {
              throw apiError('not_found', `you have no ${b.agent} account '${b.account}'`);
            }
            chosen = row.id;
          }
          const mine = await setPersonalChoice(caller.userId!, b.agent, chosen);
          const rows = (await readAccounts()).accounts;
          return {
            defaults: {
              [b.agent]: personalDefaultView(
                mine[b.agent],
                rows.find(
                  (r) =>
                    r.agent === b.agent && r.personalDefault && r.ownerUserId === caller.userId,
                )?.id,
              ),
            },
          };
        }
        return { defaults: unwrap(await context.backend.setAccountDefault(input)) };
      }),
    ),

  policy: a.policy
    .use(withBackend)
    .handler(({ context }) => orInternal(() => context.backend.getAccountPolicy())),

  setPolicy: a.setPolicy
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () => unwrap(await context.backend.setAccountPolicy(input))),
    ),

  remove: a.remove
    .use(withBackend)
    .use(ownAccountOnly)
    .handler(({ context, input }) =>
      orInternal(async () => ({
        ok: true as const,
        ...unwrap(await context.backend.removeAccount(input.agent, context.accountId ?? input.id)),
      })),
    ),

  renew: a.renew
    .use(withBackend)
    .use(ownAccountOnly)
    .handler(({ context, input }) =>
      orInternal(async () => {
        const boxIds = (input as { boxIds?: unknown }).boxIds;
        return unwrap(
          await context.backend.renewAccount(input.agent, context.accountId ?? input.id, {
            ...(Array.isArray(boxIds)
              ? { boxIds: boxIds.filter((x) => typeof x === 'string') }
              : {}),
          }),
        );
      }),
    ),

  // An empty body is a plain start; the path params ride along in `input`,
  // which the backend ignores.
  startLogin: a.startLogin
    .use(withBackend)
    .use(ownAccountOrNew)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.startAccountLogin(
            input.agent,
            context.accountId ?? input.id,
            input,
          ),
        ),
      ),
    ),

  getLogin: a.getLogin
    .use(withBackend)
    .use(ownAccountOnly)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.getAccountLogin(
            input.agent,
            context.accountId ?? input.id,
            queryParam(input, 'session'),
          ),
        ),
      ),
    ),

  cancelLogin: a.cancelLogin
    .use(withBackend)
    .use(ownAccountOnly)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.cancelAccountLogin(
            input.params.agent,
            context.accountId ?? input.params.id,
            queryParam(input.query, 'session'),
          ),
        ),
      ),
    ),

  submitLoginCode: a.submitLoginCode
    .use(withBackend)
    .use(ownAccountOnly)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.submitAccountLoginCode(
            input.agent,
            context.accountId ?? input.id,
            input,
          ),
        ),
      ),
    ),
});

/** `agent`'s personal default row among `rows` (the caller's own), if any. */
function personalDefaultIdOf(
  rows: readonly { agent: string; id: string; personalDefault?: true }[],
  agent: string,
): string | undefined {
  return rows.find((r) => r.agent === agent && r.personalDefault)?.id;
}

/**
 * A person's default for new boxes, in the hub-wide view's shape: their own
 * choice (`source: global`), else their own default login (`source: default`).
 */
function personalDefaultView(
  choice: string | undefined,
  ownDefault: string | undefined,
): { account: string; source: 'default' | 'global'; global?: string } {
  return choice
    ? { account: choice, source: 'global', global: choice }
    : { account: ownDefault ?? 'default', source: 'default' };
}

/** A view without the raw owner id, which never leaves the hub. */
function withoutOwnerId<V extends { ownerUserId?: string }>(v: V): Omit<V, 'ownerUserId'> {
  const out = { ...v };
  delete out.ownerUserId;
  return out;
}
