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
  list: a.list.handler(async ({ input }) => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    // Host-machine state, like checkouts: the hosted/Postgres path holds none.
    if (!backend) return { accounts: [], agents: [], defaults: {} };
    const project = queryParam(input, 'project');
    return orInternal(() => backend.listAccounts(project ? { project } : {}));
  }),

  add: a.add
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () => ({ account: unwrap(await context.backend.addPastedAccount(input)) })),
    ),

  import: a.import
    .use(withBackend)
    .use(jsonBody)
    .use(ownMachineOnly)
    .handler(({ context, input }) =>
      orInternal(async () => ({ results: unwrap(await context.backend.importAccounts(input)) })),
    ),

  defaults: a.defaults.handler(async ({ input }) => {
    const backend = globalThis.__AGENTBOX_HUB_BACKEND;
    if (!backend) return { defaults: {} };
    const project = queryParam(input, 'project');
    return orInternal(async () => ({
      defaults: unwrap(await backend.getAccountDefaults(project ? { project } : {})),
    }));
  }),

  setDefault: a.setDefault
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () => ({
        defaults: unwrap(await context.backend.setAccountDefault(input)),
      })),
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

  remove: a.remove.use(withBackend).handler(({ context, input }) =>
    orInternal(async () => ({
      ok: true as const,
      ...unwrap(await context.backend.removeAccount(input.agent, input.id)),
    })),
  ),

  renew: a.renew
    .use(withBackend)
    .handler(({ context, input }) =>
      orInternal(async () => unwrap(await context.backend.renewAccount(input.agent, input.id))),
    ),

  // An empty body is a plain start; the path params ride along in `input`,
  // which the backend ignores.
  startLogin: a.startLogin
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(await context.backend.startAccountLogin(input.agent, input.id, input)),
      ),
    ),

  getLogin: a.getLogin
    .use(withBackend)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.getAccountLogin(
            input.agent,
            input.id,
            queryParam(input, 'session'),
          ),
        ),
      ),
    ),

  cancelLogin: a.cancelLogin
    .use(withBackend)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(
          await context.backend.cancelAccountLogin(
            input.params.agent,
            input.params.id,
            queryParam(input.query, 'session'),
          ),
        ),
      ),
    ),

  submitLoginCode: a.submitLoginCode
    .use(withBackend)
    .use(jsonBody)
    .handler(({ context, input }) =>
      orInternal(async () =>
        unwrap(await context.backend.submitAccountLoginCode(input.agent, input.id, input)),
      ),
    ),
});
