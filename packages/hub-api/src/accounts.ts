// Accounts: the named LLM accounts (subscriptions) of the machine whose store
// this hub owns, their defaults, the on-limit policy and the hub-driven sign-in.
// Served at /api/v1/accounts/* and /api/rpc/accounts/*.
//
// The backend validates every body itself (it predates the contract, and the
// CLI shows its messages as they are), so the input schemas here describe and
// type the wire without refusing anything: {@link asReturned} hands the raw value on
// when it does not match. Outputs go through it too, so a row the schema did
// not foresee (a hand-edited accounts.json) still answers as it always did.
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';

const isoDate = z.iso.datetime();

export const accountKindSchema = z.enum(['login', 'setup-token', 'api-key']);
export type AccountKind = z.infer<typeof accountKindSchema>;

export const accountIdentitySchema = z
  .object({
    email: z.string().optional(),
    org: z.string().optional(),
    plan: z.string().optional(),
  })
  .describe('Read off the login. Display only.');
export type AccountIdentity = z.infer<typeof accountIdentitySchema>;

export const accountLimitWindowSchema = z.object({
  id: z.string(),
  label: z.string().describe('`5-hour`, `Weekly`, `Weekly, Fable`, …'),
  pct: z.number().describe('Percent used; 100 or more is at the limit.'),
  resetsAt: isoDate.optional(),
  windowMinutes: z.number().int().optional(),
});
export type AccountLimitWindow = z.infer<typeof accountLimitWindowSchema>;

// Key order is the producers' own (apps/hub/app/(subscriptions)/lib/account-limits.ts): `stale` is
// appended last when a read ages out.
export const accountLimitsSchema = z
  .object({
    windows: z.array(accountLimitWindowSchema),
    atLimit: z.boolean(),
    updatedAt: isoDate.describe('When the source reported these values.'),
    source: z.enum(['usage-api', 'transcript']),
    stale: z.boolean().optional().describe('No newer read for 10 minutes: the last known values.'),
  })
  .describe(
    'Plan limits: one window per limit the source reports, never a fixed set. Absent = no data, never 0%.',
  );
export type AccountLimits = z.infer<typeof accountLimitsSchema>;

export const accountAuthSchema = z
  .object({
    state: z.enum(['ok', 'expiring', 'revoked']),
    since: isoDate.optional().describe('The refusal, or the setup token expiry.'),
    box: z.string().optional().describe('The box still failing (the newest, when several are).'),
    detail: z.string().optional().describe("The agent's error code (`authentication_failed`)."),
    source: z
      .enum(['transcript', 'box'])
      .optional()
      .describe(
        "`transcript`: the agent's refusal on a turn; `box`: the box's login file seen signed out.",
      ),
  })
  .describe(
    'Whether the credential works, from what the boxes saw: `revoked` (renew it), `expiring` (a setup token in the last 30 days of its one-year life), `ok`.',
  );
export type AccountAuth = z.infer<typeof accountAuthSchema>;

export const accountSchema = z.object({
  agent: z.string(),
  id: z
    .string()
    .describe(
      "The account's name: `default` or a named one (lowercase letters, digits, `_`; older names may hold inner dashes).",
    ),
  kind: accountKindSchema,
  identity: accountIdentitySchema.optional(),
  hasSecret: z.boolean().describe('Whether a secret is stored (it is never returned).'),
  boxes: z
    .array(z.string())
    .describe(
      "Names of the boxes whose usage counts under this account: running it (the default account included), or borrowing it as another agent's model auth.",
    ),
  limits: accountLimitsSchema.optional(),
  auth: accountAuthSchema,
  default: z
    .object({ global: z.boolean().optional(), project: z.boolean().optional() })
    .optional()
    .describe("Present when this account is the agent's default for new boxes, per config layer."),
  importedFrom: z
    .array(z.object({ machine: z.string(), machineLabel: z.string().optional(), id: z.string() }))
    .optional()
    .describe(
      "The PC accounts imported into this hub account: each PC machine id, its label, and the PC's own name for it.",
    ),
  owner: z
    .object({ id: z.string(), name: z.string() })
    .optional()
    .describe(
      "Whose subscription it is, on a hub with accounts. A person lists their own; an admin lists everyone's.",
    ),
  name: z
    .string()
    .optional()
    .describe(
      "The name its owner asked for, when the id had to differ: a second person's `work` is `work_2`, and `--account work` from them still finds it.",
    ),
  personalDefault: z
    .literal(true)
    .optional()
    .describe(
      "A person's own default login (every person but the hub's first owner has one per agent). Show it as \"<owner>'s default\".",
    ),
});
export type Account = z.infer<typeof accountSchema>;

export const accountAgentSchema = z.object({
  id: z.string(),
  kinds: z.array(accountKindSchema).readonly(),
  /** Its login is signed in from a terminal (`agentbox credentials add|renew`), never by the hub. */
  terminalLogin: z.boolean().optional(),
});
export type AccountAgent = z.infer<typeof accountAgentSchema>;

export const accountDefaultSchema = z.object({
  account: z.string(),
  source: z.enum(['project', 'global', 'default']),
  project: z.string().optional().describe('The project setting, when set.'),
  global: z.string().optional().describe('The global setting, when set.'),
});
export type AccountDefault = z.infer<typeof accountDefaultSchema>;

const accountDefaultsSchema = z
  .record(z.string(), accountDefaultSchema)
  .describe(
    "Per agent, the account a new box gets with no `--account` and where that comes from: the project's `<agent>.account` (only with `?project=`), else the global one, else `default` (the agent's own login).",
  );

export const accountPolicySchema = z.object({ onLimit: z.enum(['ask', 'switch']) });
export type AccountPolicy = z.infer<typeof accountPolicySchema>;

export const accountImportResultSchema = z.object({
  agent: z.string(),
  id: z.string().describe("The PC's own name."),
  hubId: z.string().optional().describe('The hub account it is now.'),
  action: z.enum(['created', 'merged', 'updated', 'kept', 'renamed', 'removed', 'refused']),
  reason: z.string(),
});
export type AccountImportResult = z.infer<typeof accountImportResultSchema>;

export const accountRenewSchema = z.object({
  pushed: z.number(),
  failed: z.number(),
  output: z.array(z.string()).describe("The fan-out's own lines (one per target)."),
});
export type AccountRenew = z.infer<typeof accountRenewSchema>;

export const accountLoginSchema = z.object({
  session: z.string(),
  agent: z.string(),
  account: z.string(),
  mode: z.enum(['add', 'renew']),
  state: z.enum([
    'starting',
    'awaiting-code',
    'awaiting-approval',
    'exchanging',
    'pushing',
    'done',
    'error',
  ]),
  url: z.string().optional(),
  userCode: z.string().optional(),
  input: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('code') }),
      z.object({ kind: z.literal('secret'), label: z.string() }),
    ])
    .optional(),
  lastError: z.string().optional(),
  error: z.string().optional(),
  identity: accountIdentitySchema.optional(),
  mismatch: z.object({ stored: accountIdentitySchema, signedIn: accountIdentitySchema }).optional(),
  renew: accountRenewSchema.extend({ error: z.string().optional() }).optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type AccountLogin = z.infer<typeof accountLoginSchema>;

const accountPath = { agent: z.string(), id: z.string() };

const LOGIN_DESCRIPTION =
  "Starts the agent's own login on the hub's machine (a throwaway container held by a detached worker) and answers the session once it shows the page to open, or still `starting` after ~20 s (poll GET). claude: open `url`, then post the code the browser shows to `…/login/code`. codex: open `url` and enter `userCode`; nothing to post. A new name adds the account (normalized like `POST /accounts`); an existing login is renewed. Once stored, the login is fanned out to the account's boxes (`…/renew`) and the session ends `done` with `renew: { pushed, failed, output }`. One sign-in per account: a second start answers the one in flight.";

export const accountsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/accounts',
      tags: ['Accounts'],
      summary: "List this machine's LLM accounts",
      description:
        "The named LLM accounts of the machine whose store this hub owns (`~/.agentbox/accounts.json`), plus the agents that can hold them and each agent's default for new boxes. A remote control box lists its own store, which holds the logins and keys PCs imported into it (`POST /accounts/import`). Never a secret.",
      successDescription: 'Accounts',
    })
    .errors(apiErrors('unauthorized', 'internal'))
    .input(
      asReturned(
        z.object({
          project: z
            .string()
            .optional()
            .describe(
              "An absolute project folder on this machine: `defaults` and each account's `default` then include that project's `<agent>.account`. An unknown folder is ignored.",
            ),
        }),
      ),
    )
    .output(
      asReturned(
        z.object({
          accounts: z.array(accountSchema),
          agents: z.array(accountAgentSchema),
          defaults: accountDefaultsSchema.optional(),
          defaultsError: z
            .string()
            .optional()
            .describe(
              'Set instead of `defaults` (and no account carries `default`) when the hub cannot read the config.',
            ),
          storeError: z
            .string()
            .optional()
            .describe(
              "Set when the machine's `accounts.json` exists but cannot be trusted. The message names the file; only the `default` accounts are listed, and every add or remove is refused until the file is fixed or moved aside.",
            ),
          machine: z
            .string()
            .optional()
            .describe(
              "This hub machine's id. Custody holds a named account's login under `agents/<agent>/accounts/<machine>/<id>/`, so a client joins those entries to these accounts only when the machine matches.",
            ),
        }),
      ),
    ),

  add: hubContract
    .route({
      method: 'POST',
      path: '/accounts',
      tags: ['Accounts'],
      summary: 'Add a setup token or API key account',
      description:
        'Store a pasteable account (`api-key` / `setup-token`). A `login` is interactive and runs on the machine (`agentbox credentials add <agent>/<id> --login`), so it is refused here. With `replace: true` the token goes over an existing account of the same kind (a rotated or expiring setup token); the boxes on it stay on it, and the hub rewrites the agent env of every running one (`applied`): each agent uses the new token from its next start (`POST /accounts/{agent}/{id}/renew` with `boxIds` restarts them now). `409` when the id exists and `replace` is not set, or the existing account is of another kind; `404` for `replace` on no account. The token is never echoed back.',
      successDescription: 'The stored account (no secret)',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(
      asReturned(
        z.object({
          agent: z.string(),
          id: z
            .string()
            .describe(
              'The name. A new one is normalized (lowercased, runs of spaces or `-` become `_`: "Work Max" is stored as `work_max`); anything else outside letters, digits and `_` is a 400. An existing name is matched as is.',
            ),
          kind: z.enum(['api-key', 'setup-token']),
          token: z.string(),
          replace: z
            .boolean()
            .optional()
            .describe(
              'A new token for an existing account of the same kind (backs `credentials add --replace` and renewing a pasted kind)',
            ),
          ownerUserId: z
            .string()
            .optional()
            .describe(
              'An admin adding the account for another member. Default: the caller. Ignored for anyone else.',
            ),
        }),
      ),
    )
    .output(
      asReturned(
        z.object({
          account: accountSchema,
          applied: accountRenewSchema
            .optional()
            .describe(
              '`replace` only: one line per box on the account (its agent env rewritten, or not running).',
            ),
        }),
      ),
    ),

  import: hubContract
    .route({
      method: 'POST',
      path: '/accounts/import',
      tags: ['Accounts'],
      summary: "Import a PC's logins and keys into this hub",
      description:
        "On a remote hub a subscription belongs to the hub: every PC sees and creates on the same list. A PC sends each of its logins and keys; the hub decides per item. A login of the same identity (email) as a hub login merges into it; the item's earlier import (same `machine` + `id`) updates that account; an id taken by another subscription gets a suffixed id (`second_2`), and a create from that PC naming its own id still resolves to it. A login's secret is newest-wins (an older copy is `kept`, never written over a refreshed one). `default` goes into the hub's own default login. An account removed on the hub answers `removed` until the item is sent with `force`. The secret is never echoed back. A device token may only send its own `machine` (403 otherwise).",
      successDescription: '`{ results: [{agent, id, hubId?, action, reason}] }`, one per item',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable', 'internal'),
    )
    .input(
      asReturned(
        z.object({
          items: z
            .array(
              z.object({
                agent: z.string(),
                id: z.string().describe("The PC's own name (`default` for the agent's own login)"),
                kind: accountKindSchema,
                identity: accountIdentitySchema.optional(),
                secret: z
                  .string()
                  .describe('The login file, or the `{kind, token}` encoding of a pasted kind'),
                machine: z.string().describe("The PC's machine id"),
                machineLabel: z.string().optional(),
                force: z.boolean().optional().describe('Bring back an account removed on the hub'),
              }),
            )
            .max(64),
        }),
      ),
    )
    .output(asReturned(z.object({ results: z.array(accountImportResultSchema) }))),

  defaults: hubContract
    .route({
      method: 'GET',
      path: '/accounts/default',
      tags: ['Accounts'],
      summary: 'The default account per agent',
      description:
        'Per agent, the account a new box gets and where that comes from (backs `agentbox credentials use`). Without `project` only the global setting counts.',
      successDescription: '`{ defaults }`',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'conflict', 'internal'))
    .input(
      asReturned(
        z.object({
          project: z.string().optional().describe('An absolute project folder on this machine.'),
        }),
      ),
    )
    .output(asReturned(z.object({ defaults: accountDefaultsSchema }))),

  setDefault: hubContract
    .route({
      method: 'PUT',
      path: '/accounts/default',
      tags: ['Accounts'],
      summary: 'Set or clear the default account of an agent',
      description:
        "Writes `<agent>.account` in this machine's global config (`scope: 'global'`, the default) or in a project's config (`scope: 'project'` with `project`, an absolute folder). `account: null` clears that layer's setting. The account must exist in the store (`default` always does). Answers the new `defaults` (of that project, for a project write). Backs `agentbox credentials use`, the web Subscriptions page's Make default, and the tray.",
      successDescription: '`{ defaults }`',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(
      asReturned(
        z.object({
          agent: z.string(),
          account: z.string().nullable(),
          scope: z.enum(['global', 'project']).optional(),
          project: z.string().optional(),
        }),
      ),
    )
    .output(asReturned(z.object({ defaults: accountDefaultsSchema }))),

  policy: hubContract
    .route({
      method: 'GET',
      path: '/accounts/policy',
      tags: ['Accounts'],
      summary: 'What the hub does when an account hits its limit',
      description:
        "`accounts.onLimit` from this machine's global config: `ask` (default) raises an approval offering the next account of the same agent that is not at its limit; `switch` moves the box on its own.",
      successDescription: 'The policy',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable', 'internal'))
    .output(asReturned(accountPolicySchema)),

  setPolicy: hubContract
    .route({
      method: 'PUT',
      path: '/accounts/policy',
      tags: ['Accounts'],
      summary: 'Set what the hub does when an account hits its limit',
      successDescription: 'The policy',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable', 'internal'))
    .input(asReturned(accountPolicySchema))
    .output(asReturned(accountPolicySchema)),

  remove: hubContract
    .route({
      method: 'DELETE',
      path: '/accounts/{agent}/{id}',
      tags: ['Accounts'],
      summary: 'Remove a named account',
      description:
        "Removes the stored secret and the account's docker config volume. Refused (409) while a box records the account; the `default` account cannot be removed.",
      successDescription:
        '`{ ok: true, volumeRemoved, volumeError?, defaultsCleared? }`: `defaultsCleared` lists the `<agent>.account` settings that named the account and were dropped (`global`, or a project folder).',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(z.object(accountPath))
    .output(
      asReturned(
        z.object({
          ok: z.boolean(),
          volumeRemoved: z.boolean(),
          volumeError: z.string().optional(),
          defaultsCleared: z.array(z.string()).optional(),
          defaultsError: z.string().optional(),
        }),
      ),
    ),

  renew: hubContract
    .route({
      method: 'POST',
      path: '/accounts/{agent}/{id}/renew',
      tags: ['Accounts'],
      summary: "Fan an account's login out to its boxes",
      description:
        "Pushes the account's stored login into every box on it: docker config volumes, and each running cloud box over its transport (a stopped one is reconciled on resume). Run after signing the login in again (`agentbox credentials renew`, which signs in on the machine first). A setup token or API key is an env var instead: its stored token is written into the agent env of every running box on it (or only `boxIds`), and the agent restarts on the `boxIds` ones; a box that is not running gets it when it starts.",
      successDescription: '`{ pushed, failed, output: string[] }` (one output line per target)',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(
      z.object({
        ...accountPath,
        boxIds: z
          .array(z.string())
          .optional()
          .describe(
            'Push only to these boxes (each must be on the account). Default: every box on it.',
          ),
      }),
    )
    .output(asReturned(accountRenewSchema)),

  startLogin: hubContract
    .route({
      method: 'POST',
      path: '/accounts/{agent}/{id}/login',
      tags: ['Accounts'],
      summary: 'Sign an account in from the hub',
      description: LOGIN_DESCRIPTION,
      successDescription:
        '`{ session, agent, account, mode, state, url?, userCode?, input?, lastError?, error?, mismatch?, identity?, renew?, startedAt, updatedAt }`; `state` is `starting | awaiting-code | awaiting-approval | exchanging | pushing | done | error`',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(
      asReturned(
        z.object({
          ...accountPath,
          mode: z.enum(['add', 'renew']).optional(),
          replace: z
            .boolean()
            .optional()
            .describe(
              'Store the login even when the browser signed in another identity than the account holds (otherwise the session ends `error` with `mismatch`).',
            ),
        }),
      ),
    )
    .output(asReturned(accountLoginSchema)),

  getLogin: hubContract
    .route({
      method: 'GET',
      path: '/accounts/{agent}/{id}/login',
      tags: ['Accounts'],
      summary: "The account's newest hub sign-in",
      successDescription: 'the session (see POST)',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable', 'internal'),
    )
    .input(asReturned(z.object({ ...accountPath, session: z.string().optional() })))
    .output(asReturned(accountLoginSchema)),

  // Detailed input: a DELETE's compact input is read from the body, and the
  // session of this one has always been a query parameter.
  cancelLogin: hubContract
    .route({
      method: 'DELETE',
      path: '/accounts/{agent}/{id}/login',
      inputStructure: 'detailed',
      tags: ['Accounts'],
      summary: 'Cancel the sign-in in flight',
      successDescription: 'the session, `error: cancelled`',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable', 'internal'),
    )
    .input(
      asReturned(
        z.object({
          params: z.object(accountPath),
          query: z.object({
            session: z.string().optional().describe("Only this sign-in (another client's stays)."),
          }),
        }),
      ),
    )
    .output(asReturned(accountLoginSchema)),

  submitLoginCode: hubContract
    .route({
      method: 'POST',
      path: '/accounts/{agent}/{id}/login/code',
      tags: ['Accounts'],
      summary: 'Finish a hub sign-in with the browser code',
      description:
        'Hands the code to the sign-in waiting for it (`state: awaiting-code`). Answers once it is taken (`pushing` / `done`), refused (`awaiting-code` with `lastError`: post a fresh one) or failed (`error`). The code is never logged or echoed; 409 when the sign-in is not waiting for one.',
      successDescription: 'the session (see `POST …/login`)',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'not_found',
        'conflict',
        'backend_unavailable',
        'internal',
      ),
    )
    .input(
      asReturned(z.object({ ...accountPath, code: z.string(), session: z.string().optional() })),
    )
    .output(asReturned(accountLoginSchema)),
};
