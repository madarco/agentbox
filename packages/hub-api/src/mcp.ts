// MCP servers: the hub's library of MCP servers (docs/mcp-servers-plan.md),
// served at /api/v1/mcp/* and /api/rpc/mcp/*. A definition never carries a
// secret value: `env` / `headers` values are `{literal}` or `{secret: KEY}`, and
// the values behind the keys are written with `PUT /mcp/servers/{name}/secrets`
// and never read back. Bindings use the skill bindings routes with `kind=mcp`.
import { z } from 'zod';
import { asReturned } from './as-returned.js';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';

export const mcpTransportSchema = z.enum(['stdio', 'http', 'sse']);
export const mcpPlacementSchema = z
  .enum(['box', 'hub', 'pc'])
  .describe(
    "`box`: runs in the box, its secrets land in the box (only for that server). `hub`: the hub calls it with the real credentials. `pc`: runs on a PC (the box's origin PC, or `pcHostId`), only once that PC grants it with `agentbox mcp grant`.",
  );

export const mcpValueSchema = z
  .union([z.object({ literal: z.string() }), z.object({ secret: z.string() })])
  .describe('An inline value, or the key of a secret stored for this server');

export const mcpToolPolicySchema = z.object({
  allow: z.array(z.string()).optional(),
  deny: z.array(z.string()).optional(),
  confirm: z.array(z.string()).optional(),
});

export const mcpServerSourceSchema = z.union([
  z.object({ kind: z.literal('pc-scan'), hostId: z.string(), file: z.string() }),
  z.object({ kind: z.literal('manual') }),
  z.object({
    kind: z.literal('project'),
    repoKey: z.string(),
    organizationId: z
      .string()
      .optional()
      .describe('The organization whose yes to a project request added it'),
    edited: z
      .boolean()
      .optional()
      .describe('An admin changed what it runs since: a project request can no longer replace it'),
  }),
]);

export const mcpServerDefSchema = z
  .object({
    name: z.string(),
    transport: mcpTransportSchema,
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    url: z.string().optional(),
    env: z.record(z.string(), mcpValueSchema).optional(),
    headers: z.record(z.string(), mcpValueSchema).optional(),
    placement: mcpPlacementSchema,
    pcHostId: z
      .string()
      .optional()
      .describe(
        "pc placement: the enrolled PC (or the hub's own machine) that runs it, an id from GET /skill-machines. Absent: the box's origin PC. A write naming an unknown machine is refused.",
      ),
    tools: mcpToolPolicySchema.optional(),
    enabled: z.boolean().optional().describe('Absent = on'),
    timeoutMs: z
      .number()
      .int()
      .optional()
      .describe(
        'hub and pc placement: the time limit for one proxied message, 1000 to 840000 ms. Absent = 300000 (5 min).',
      ),
    agents: z.array(z.string()).optional().describe('The agents whose PC config it came from'),
    source: mcpServerSourceSchema,
    version: z
      .string()
      .describe(
        'Changes exactly when the definition or a secret value does (values enter as hashes)',
      ),
    userId: z.string().nullable().optional(),
    teamId: z.string().nullable().optional(),
  })
  .describe('An MCP server definition. Holds secret keys, never secret values.');
export type McpServerDefView = z.infer<typeof mcpServerDefSchema>;

export const mcpSecretStatusSchema = z
  .object({
    key: z.string(),
    set: z.boolean(),
    updatedAt: z.string().optional(),
  })
  .describe('A secret of the server: whether a value is stored, never the value');
export type McpSecretStatusView = z.infer<typeof mcpSecretStatusSchema>;

export const mcpAuthStateSchema = z
  .object({
    kind: z.enum(['none', 'oauth']),
    state: z.enum(['connected', 'login', 'expired']).optional(),
    connectedAt: z.string().optional(),
  })
  .describe(
    'hub placement: `oauth` once the server asked for (or got) a hub login. Never the token.',
  );

export const mcpPcHostSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    self: z.boolean().describe("The hub's own machine"),
    online: z.boolean().describe('Its AgentBox relay is connected to this hub now'),
    known: z
      .boolean()
      .describe('False when the id names no enrolled PC (revoked, or never enrolled)'),
  })
  .describe(
    "pc placement with a pcHostId: the PC that runs the server and whether it is connected. Absent: the box's origin PC runs it.",
  );
export type McpPcHostView = z.infer<typeof mcpPcHostSchema>;

export const mcpServerRecordSchema = z.object({
  def: mcpServerDefSchema,
  secrets: z.array(mcpSecretStatusSchema),
  auth: mcpAuthStateSchema.optional(),
  pcHost: mcpPcHostSchema.optional(),
});
export type McpServerRecordView = z.infer<typeof mcpServerRecordSchema>;

export const mcpListingSchema = z.object({
  seeded: z.boolean().describe('False until the first seed from a PC or the first server added'),
  servers: z.array(mcpServerRecordSchema),
});
export type McpListingView = z.infer<typeof mcpListingSchema>;

/** The box's servers as the Box payload carries them. */
export const boxMcpServerSchema = z.object({
  name: z.string(),
  placement: mcpPlacementSchema,
  behind: z
    .boolean()
    .optional()
    .describe(
      'Its next sync changes it: removed (turned off or unbound for the box), another placement, or a `box` server at another version. A server the box is about to gain is not in `mcpServers`: `GET /mcp-status` `boxes` names it.',
    ),
});
export type BoxMcpServer = z.infer<typeof boxMcpServerSchema>;

/** One server on `GET /boxes/{id}/mcp`: what the box holds against what it would get now. */
export const boxMcpStateSchema = z.object({
  name: z.string(),
  placement: mcpPlacementSchema.describe('The library placement (or the held one, when gone)'),
  held: z.boolean().describe('The box was served it at its last sync'),
  wanted: z
    .boolean()
    .describe('The box gets it at its next sync (bindings, create flags, enabled)'),
  version: z.string().optional().describe('The version the box was served'),
  current: z.string().optional().describe("The library's version; absent once deleted"),
  behind: z.boolean().describe('Its next sync changes it (added, removed or updated)'),
  enabled: z.boolean().describe('False when the library turned it off for every box'),
  binding: z
    .enum(['include', 'exclude'])
    .nullable()
    .describe('The box-scope binding: on, off, or null to inherit'),
  lastCall: z
    .object({
      at: z.string(),
      tool: z.string(),
      decision: z.enum(['allowed', 'approved', 'refused', 'denied']),
      durationMs: z.number(),
      error: z.string().optional(),
    })
    .optional()
    .describe(
      "The box's last proxied call to it (hub and pc placement; since the hub started). A box server runs in the box and is not audited.",
    ),
});
export type BoxMcpStateView = z.infer<typeof boxMcpStateSchema>;

export const boxMcpStatusSchema = z.object({
  boxId: z.string(),
  library: z.boolean().describe('False on a hub with no MCP library (custody off or never seeded)'),
  recordedAt: z
    .string()
    .optional()
    .describe('When the box last pulled a changed set; absent = it never pulled from this hub'),
  servers: z.array(boxMcpStateSchema),
});
export type BoxMcpStatusView = z.infer<typeof boxMcpStatusSchema>;

export const boxMcpSyncSchema = z.object({
  boxId: z.string(),
  status: z.enum(['synced', 'failed', 'not-running']),
  detail: z.string().optional(),
});
export type BoxMcpSyncView = z.infer<typeof boxMcpSyncSchema>;

/** `opts.mcp` on create: the `--mcp`, `--skip-mcp` and `--no-mcp` flags. */
export const mcpSelectionSchema = z.object({
  include: z.array(z.string()).optional().describe('`--mcp`: only these servers'),
  exclude: z.array(z.string()).optional().describe('`--skip-mcp`: all bound servers but these'),
  none: z.boolean().optional().describe('`--no-mcp`: no library server at all'),
});
export type McpSelectionView = z.infer<typeof mcpSelectionSchema>;

const serverName = z.string().describe('Server name (its key in every agent config)');
const secretChanges = z
  .record(z.string(), z.string().nullable())
  .describe('`{KEY: value | null}`; null removes the key');

const serverBody = z.looseObject({
  name: z.string(),
  transport: mcpTransportSchema.optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  env: z.record(z.string(), mcpValueSchema).optional(),
  headers: z.record(z.string(), mcpValueSchema).optional(),
  placement: mcpPlacementSchema.optional(),
  pcHostId: z.string().optional(),
  tools: mcpToolPolicySchema.optional(),
  enabled: z.boolean().optional(),
  timeoutMs: z.number().int().optional(),
  agents: z.array(z.string()).optional(),
  source: mcpServerSourceSchema.optional(),
  secrets: secretChanges.optional().describe('Stored with the definition in the same call'),
});

export const mcpToolPolicyResultSchema = z.object({
  decision: z.enum(['allow', 'ask', 'deny']),
  why: z
    .enum(['deny', 'not-allowed', 'confirm', 'allow', 'read-only', 'destructive', 'no-hints'])
    .describe('The rule that decided: a `tools` list, or the annotations'),
  readOnly: z.boolean().describe('`readOnlyHint: true`'),
  safe: z
    .boolean()
    .describe(
      'An ask `autoApproveSafeHostActions` may answer. Never a `confirm` ask: the admin asked for a person.',
    ),
});

export const mcpLiveToolSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  annotations: z.record(z.string(), z.unknown()).optional(),
  policy: mcpToolPolicyResultSchema,
});
export type McpLiveToolView = z.infer<typeof mcpLiveToolSchema>;

export const mcpTestResultSchema = z.object({
  ok: z.boolean(),
  serverInfo: z.record(z.string(), z.unknown()).optional(),
  protocolVersion: z.string().optional(),
  toolCount: z.number().optional(),
  error: z.string().optional(),
  needsAuth: z.enum(['missing', 'login', 'expired']).optional(),
});
export type McpTestResultView = z.infer<typeof mcpTestResultSchema>;

export const mcpCallRecordSchema = z
  .object({
    at: z.string(),
    boxId: z.string(),
    boxName: z.string(),
    server: z.string(),
    tool: z.string(),
    decision: z
      .enum(['allowed', 'approved', 'refused', 'denied'])
      .describe(
        '`allowed` by policy, `approved` or `refused` by a person (or auto-approval), `denied` by policy',
      ),
    why: z.string(),
    durationMs: z.number(),
    error: z.string().optional(),
  })
  .describe('One proxied tools/call. Never its arguments or result.');
export type McpCallRecordView = z.infer<typeof mcpCallRecordSchema>;

export const mcpStatusSchema = z
  .object({
    needsAuth: z.array(
      z.object({ name: z.string(), reason: z.enum(['missing', 'login', 'expired']) }),
    ),
    requests: z
      .array(z.object({ name: z.string(), project: z.string() }))
      .describe('Project requests waiting on an answer (`GET /mcp/requests`)'),
    boxes: z
      .array(z.object({ boxId: z.string(), behind: z.array(z.string()) }))
      .describe(
        "Running boxes of the caller's organization whose next MCP sync changes their set: each server it adds, removes or updates (a box that never pulled is behind on everything it would get). Paused and stopped boxes are left out: the hub syncs a box when it resumes it, and a stopped box reads its set when it starts.",
      ),
  })
  .describe('One call for the tray: what needs a person.');
export type McpStatusView = z.infer<typeof mcpStatusSchema>;

export const mcpOauthStartSchema = z.object({
  authorizeUrl: z.string().describe('Open in a browser; the redirect lands on the hub'),
  state: z.string().describe('Poll `GET /mcp/oauth/flows/{state}` for the outcome'),
  redirectUri: z.string(),
  expiresAt: z.string(),
});

export const mcpMachineSchema = z.object({
  id: z.string(),
  label: z.string(),
  self: z.boolean().describe("The hub's own machine"),
  online: z.boolean(),
});

export const mcpInstallTargetSchema = z
  .enum(['claude', 'codex', 'opencode', 'mcp.json'])
  .describe(
    '`claude`: ~/.claude.json user scope; `codex`: ~/.codex/config.toml; `opencode`: ~/.config/opencode/opencode.json(c); `mcp.json`: ~/.config/mcp/mcp.json',
  );
export type McpInstallTargetView = z.infer<typeof mcpInstallTargetSchema>;

export const mcpCompareRowSchema = z
  .object({
    name: z.string(),
    status: z
      .enum(['same', 'differs', 'local-only', 'hub-only', 'unknown'])
      .describe('`unknown`: the machine could not be asked (see `error`); hub rows only'),
    differs: z
      .array(z.enum(['transport', 'command', 'args', 'url', 'env', 'headers']))
      .optional()
      .describe(
        '`differs` only: what differs. env and header values (secret or not) are compared by a one-time digest',
      ),
    pcUnreadable: z
      .string()
      .optional()
      .describe(
        '`hub-only` only: the machine holds an entry of that name it cannot read as a server (why); a send has to replace it',
      ),
    agents: z
      .array(z.string())
      .describe('The agents whose machine config holds it (or the hub record says it came from)'),
    hub: z
      .object({
        placement: mcpPlacementSchema,
        enabled: z.boolean(),
        version: z.string(),
        transport: mcpTransportSchema,
        target: z.string().describe('The command line or the url'),
      })
      .optional(),
    pc: z
      .object({
        transport: mcpTransportSchema,
        target: z.string(),
        file: z.string().describe('The first config it was found in (`~/`-relative)'),
        secretKeys: z.array(z.string()).describe('Key names only'),
        placement: mcpPlacementSchema.describe('The placement a pull would give it'),
      })
      .optional(),
  })
  .describe('One server name on the hub, the machine, or both. Never a secret value.');
export type McpCompareRowView = z.infer<typeof mcpCompareRowSchema>;

export const mcpCompareSchema = z.object({
  machine: mcpMachineSchema,
  error: z.string().optional().describe('Why the machine side is missing'),
  rows: z.array(mcpCompareRowSchema),
  outOfSync: z.number().describe('Rows `differs`, `local-only` or `hub-only`'),
  skipped: z
    .array(z.object({ name: z.string(), file: z.string(), reason: z.string() }))
    .describe("The machine's entries that can not be pulled as written, with why"),
  grants: z
    .array(
      z.object({
        name: z.string(),
        state: z.enum(['granted', 'changed', 'none']),
        differences: z
          .array(z.string())
          .optional()
          .describe('`changed`: what differs from what was granted (names, never values)'),
      }),
    )
    .optional()
    .describe(
      "pc-placement library servers: whether this machine's global grant (`agentbox mcp grant <name> --global`) covers the current definition. A project grant is per checkout and not seen here.",
    ),
  grantsError: z.string().optional().describe("The machine's global grants file is broken"),
});
export type McpCompareView = z.infer<typeof mcpCompareSchema>;

export const mcpPullResultSchema = z.object({
  name: z.string(),
  status: z.enum(['imported', 'unchanged', 'failed']),
  reason: z.string().optional(),
});
export type McpPullResultView = z.infer<typeof mcpPullResultSchema>;

export const mcpSendResultSchema = z.object({
  name: z.string(),
  status: z.enum(['sent', 'failed']).describe('`sent`: the machine answered; see `targets`'),
  reason: z.string().optional(),
  targets: z
    .array(
      z.object({
        target: mcpInstallTargetSchema,
        file: z.string(),
        status: z.enum(['installed', 'replaced', 'unchanged', 'refused', 'failed']),
        reason: z.string().optional(),
      }),
    )
    .optional(),
});
export type McpSendResultView = z.infer<typeof mcpSendResultSchema>;

const machineIdParam = z.string().describe('Machine id (`GET /skill-machines`)');
const OWNER_MACHINE =
  'Owner only: the signed-in session, the admin token (`X-Agentbox-Admin-Token`), or loopback on a token hub; a device token is refused.';

export const mcpRequestOriginSchema = z
  .enum(['agentbox.yaml', '.mcp.json', 'claude-project'])
  .describe(
    "Where the project asks for it: `agentbox.yaml`'s `mcp:`, the project's `.mcp.json`, or claude's per-project servers on the PC",
  );

/** A request as the CLI reports it: parsed on the PC, never a secret value. */
export const mcpRequestInputSchema = z.object({
  name: z.string(),
  origin: mcpRequestOriginSchema,
  def: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'The server, as a library definition with `{secret: KEY}` references only. Absent: bind the library server of that name.',
    ),
});

export const mcpRequestSchema = z
  .object({
    id: z.string().describe('This version of the request: a changed request gets a new id'),
    project: z.string().describe('The repo key, e.g. github.com/owner/repo'),
    projectLabel: z.string().optional(),
    name: z.string(),
    origin: mcpRequestOriginSchema,
    kind: z.enum(['define', 'bind']),
    def: mcpServerDefSchema
      .omit({ version: true })
      .optional()
      .describe('`define`: the server it asks for (secret keys, never values)'),
    summary: z.string().describe('One line: name, transport, command or url host, key names'),
    secretKeys: z.array(z.string()).describe('The secret keys the server reads'),
    state: z.enum(['pending', 'approved', 'declined']),
    changed: z
      .boolean()
      .describe(
        'An earlier version of this request was answered: it asks again because it changed',
      ),
    conflict: z
      .string()
      .optional()
      .describe('Why a yes would be refused now (a library server of that name is another server)'),
    reportedAt: z.string(),
    answeredAt: z.string().optional(),
  })
  .describe("A project's request for an MCP server. Inert until someone says yes.");
export type McpRequestView = z.infer<typeof mcpRequestSchema>;

const ADMIN_WRITE =
  'Admin: a write. Secret values are accepted here and never returned by any route.';

export const mcpContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/mcp/servers',
      tags: ['MCP'],
      summary: 'List MCP servers',
      description:
        'Every server in the library with its secrets as `{key, set, updatedAt}`. Never returns a secret value.',
      successDescription: 'The library',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(mcpListingSchema)),

  get: hubContract
    .route({
      method: 'GET',
      path: '/mcp/servers/{name}',
      tags: ['MCP'],
      summary: 'Read one MCP server',
      successDescription: 'The server',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ name: serverName }))
    .output(asReturned(mcpServerRecordSchema)),

  put: hubContract
    .route({
      method: 'PUT',
      path: '/mcp/servers/{name}',
      inputStructure: 'detailed',
      tags: ['MCP'],
      summary: 'Create or replace an MCP server',
      description: `The body is the definition (\`version\` is computed and ignored), optionally with \`secrets\`. Transport defaults to http when a url is given, else stdio; placement defaults to box. ${ADMIN_WRITE}`,
      successDescription: 'The stored server',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable'))
    .input(z.object({ params: z.object({ name: serverName }), body: asReturned(serverBody) }))
    .output(asReturned(mcpServerRecordSchema)),

  patch: hubContract
    .route({
      method: 'PATCH',
      path: '/mcp/servers/{name}',
      inputStructure: 'detailed',
      tags: ['MCP'],
      summary: 'Change an MCP server',
      description:
        'Merges the fields given (command, args, url, env, headers, placement, pcHostId, tools, enabled, timeoutMs, agents); a field set to null is removed. The name and source never change.',
      successDescription: 'The stored server',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: z.object({ name: serverName }),
        body: asReturned(z.record(z.string(), z.unknown())),
      }),
    )
    .output(asReturned(mcpServerRecordSchema)),

  remove: hubContract
    .route({
      method: 'DELETE',
      path: '/mcp/servers/{name}',
      tags: ['MCP'],
      summary: 'Remove an MCP server',
      description:
        'Removes the definition, its secrets, its hub-held OAuth tokens and every binding naming it. Boxes drop it at their next `agentbox-ctl mcp sync`.',
      successDescription: 'Removed',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ name: serverName }))
    .output(z.object({ ok: z.literal(true), name: z.string() })),

  seed: hubContract
    .route({
      method: 'POST',
      path: '/mcp/seed',
      tags: ['MCP'],
      summary: "Seed the MCP library from a PC's agent configs",
      description: `The first seed only: stores every server given (each with its \`secrets\`) and marks the library seeded. On a library that was seeded already it stores nothing and answers \`seeded: false\`, so a server removed from the hub is never uploaded again. \`agentbox mcp\` and the first create send it. ${ADMIN_WRITE}`,
      successDescription: 'What was stored',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable'))
    .input(z.object({ servers: z.array(asReturned(serverBody)).max(200) }))
    .output(
      z.object({
        seeded: z.boolean(),
        stored: z.array(z.string()),
        skipped: z.array(z.object({ name: z.string(), reason: z.string() })),
      }),
    ),

  putSecrets: hubContract
    .route({
      method: 'PUT',
      path: '/mcp/servers/{name}/secrets',
      inputStructure: 'detailed',
      tags: ['MCP'],
      summary: "Set an MCP server's secrets",
      description: `Write-only: \`{KEY: value | null}\` sets or removes values; the answer lists every key as \`{key, set, updatedAt}\`. ${ADMIN_WRITE}`,
      successDescription: 'The secrets after the write',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ params: z.object({ name: serverName }), body: secretChanges }))
    .output(
      asReturned(
        z.object({
          name: z.string(),
          version: z.string(),
          secrets: z.array(mcpSecretStatusSchema),
        }),
      ),
    ),

  test: hubContract
    .route({
      method: 'POST',
      path: '/mcp/servers/{name}/test',
      tags: ['MCP'],
      summary: 'Test an MCP server',
      description:
        'hub placement: a throwaway session, `initialize` + `tools/list`, with the hub-held credentials. Answers `ok: false` with the reason (and `needsAuth` when a key or a login is missing) rather than an HTTP error. pc placement answers `ok: false` until Phase 3.',
      successDescription: 'The outcome',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ name: serverName }))
    .output(asReturned(mcpTestResultSchema)),

  tools: hubContract
    .route({
      method: 'GET',
      path: '/mcp/servers/{name}/tools',
      tags: ['MCP'],
      summary: "List an MCP server's tools",
      description:
        "hub placement: the tool list with each tool's annotations and the policy it resolves to under the server's `tools` lists. Members read the last list the hub fetched; `live=1` (admin) fetches it now with the hub's login.",
      successDescription: 'The tools',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        name: serverName,
        live: z
          .enum(['1', 'true', '0', 'false'])
          .optional()
          .describe('Admin: `1` fetches the list now instead of serving the last one'),
      }),
    )
    .output(
      asReturned(
        z.object({
          name: z.string(),
          fetchedAt: z.string().optional().describe('When the hub fetched this list'),
          tools: z.array(mcpLiveToolSchema),
        }),
      ),
    ),

  calls: hubContract
    .route({
      method: 'GET',
      path: '/mcp/servers/{name}/calls',
      tags: ['MCP'],
      summary: "An MCP server's recent calls",
      description:
        'The audit of proxied `tools/call`s, newest first (the last 200 per server since the hub started): box, tool, decision, duration. Never arguments or results.',
      successDescription: 'The calls',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({ name: serverName, limit: z.coerce.number().int().min(1).max(200).optional() }),
    )
    .output(asReturned(z.object({ calls: z.array(mcpCallRecordSchema) }))),

  oauthStart: hubContract
    .route({
      method: 'POST',
      path: '/mcp/servers/{name}/oauth/start',
      tags: ['MCP'],
      summary: 'Start an OAuth login for an MCP server',
      description:
        "hub placement: discovery, dynamic client registration when offered, PKCE. The redirect lands on the hub's public URL, or on its own loopback listener for a local hub. The token stays on the hub.",
      successDescription: 'Where to send the browser',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ name: serverName }))
    .output(asReturned(mcpOauthStartSchema)),

  oauthFinish: hubContract
    .route({
      method: 'POST',
      path: '/mcp/servers/{name}/oauth/finish',
      inputStructure: 'detailed',
      tags: ['MCP'],
      summary: 'Finish an OAuth login for an MCP server',
      description:
        "For a redirect the hub could not receive itself: `{state, code}`, or the whole `callbackUrl` the browser was sent to. The hub's own callback route does this when the redirect reaches it.",
      successDescription: 'Connected',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(
      z.object({
        params: z.object({ name: serverName }),
        body: z.object({
          state: z.string().optional(),
          code: z.string().optional(),
          callbackUrl: z.string().optional(),
        }),
      }),
    )
    .output(z.object({ ok: z.literal(true), name: z.string() })),

  oauthFlow: hubContract
    .route({
      method: 'GET',
      path: '/mcp/oauth/flows/{state}',
      tags: ['MCP'],
      summary: 'Where a started OAuth login stands',
      successDescription: 'The login',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ state: z.string() }))
    .output(
      asReturned(
        z.object({
          name: z.string(),
          status: z.enum(['waiting', 'connected', 'failed', 'expired']),
          error: z.string().optional(),
        }),
      ),
    ),

  oauthLogout: hubContract
    .route({
      method: 'DELETE',
      path: '/mcp/servers/{name}/oauth',
      tags: ['MCP'],
      summary: "Forget an MCP server's hub login",
      successDescription: 'Removed',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ name: serverName }))
    .output(z.object({ ok: z.literal(true), name: z.string() })),

  machineCompare: hubContract
    .route({
      method: 'GET',
      path: '/mcp/machines/{id}/compare',
      tags: ['MCP'],
      summary: 'Compare the MCP library with a machine',
      description:
        "One row per server name: `same | differs | local-only | hub-only`, or `unknown` (with `error`) when the machine could not be asked. Compared without secret values: shapes, key names, and per-request digests of the values. Only the machine's user-scope configs (claude user scope, codex, opencode, ~/.config/mcp/mcp.json). Takes the owner auth of pull and send, except that a device may compare its own machine.",
      successDescription: 'The comparison',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'not_found', 'backend_unavailable'))
    .input(z.object({ id: machineIdParam }))
    .output(asReturned(mcpCompareSchema)),

  machinePull: hubContract
    .route({
      method: 'POST',
      path: '/mcp/machines/{id}/pull',
      tags: ['MCP'],
      summary: 'Pull MCP servers from a machine into the library',
      description: `"Pull to Hub": read each named server off that machine's agent config (the seed's rules: secret-looking values become secrets, a credential in a plain field is refused) and store it with its secrets. A server the hub has keeps its placement, pin, tool policy, enabled and timeout. A device confirms on its own side first. ${OWNER_MACHINE}`,
      successDescription: 'Per-server results',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(z.object({ id: machineIdParam, names: asReturned(z.array(z.string()).max(100)) }))
    .output(z.object({ results: z.array(mcpPullResultSchema) })),

  machineSend: hubContract
    .route({
      method: 'POST',
      path: '/mcp/machines/{id}/send',
      tags: ['MCP'],
      summary: 'Send library MCP servers to a machine',
      description: `"Send to <machine>": write each named server, its secrets resolved, into the machine's agent configs named in \`targets\`. A file that does not parse or that a rewrite would reformat is left alone (that target says why); a different entry of the same name is replaced only with \`overwrite\` (never in codex's TOML). Refused before anything is sent when a referenced secret is not set. A device confirms on its own side first. ${OWNER_MACHINE}`,
      successDescription: 'Per-server results',
    })
    .errors(
      apiErrors('invalid_request', 'unauthorized', 'forbidden', 'not_found', 'backend_unavailable'),
    )
    .input(
      z.object({
        id: machineIdParam,
        names: asReturned(z.array(z.string()).max(100)),
        targets: asReturned(z.array(mcpInstallTargetSchema).min(1).max(4)),
        overwrite: z.boolean().optional(),
      }),
    )
    .output(z.object({ results: z.array(mcpSendResultSchema) })),

  status: hubContract
    .route({
      method: 'GET',
      path: '/mcp-status',
      tags: ['MCP'],
      summary: 'MCP summary for the tray',
      description:
        '`needsAuth`: enabled hub-placement servers missing a key (`missing`), a login (`login`) or with an expired one (`expired`). `requests`: project requests waiting on an answer. `boxes` fills in with Phase 1.',
      successDescription: 'The summary',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(asReturned(mcpStatusSchema)),

  requestsReport: hubContract
    .route({
      method: 'POST',
      path: '/mcp/requests',
      tags: ['MCP'],
      summary: "Report a project's MCP server requests",
      description:
        "The CLI sends what a project's files ask for at create time (parsed on the PC: `${VAR}` stays a `{secret}` reference, a literal credential never leaves it). A request answered before and unchanged keeps its answer; a new or changed one is `pending` and shows as an approval. A name the project no longer asks for is dropped (an approved one keeps its binding). Members: it stores nothing in the library.",
      successDescription: "The project's requests with their state",
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        project: z.string().describe('The repo key the PC computed (github.com/owner/repo)'),
        label: z.string().optional().describe('A name to show, e.g. the folder'),
        requests: z.array(mcpRequestInputSchema).max(64),
      }),
    )
    .output(
      asReturned(
        z.object({
          requests: z.array(mcpRequestSchema),
          refused: z.array(z.object({ name: z.string(), reason: z.string() })),
        }),
      ),
    ),

  requests: hubContract
    .route({
      method: 'GET',
      path: '/mcp/requests',
      tags: ['MCP'],
      summary: 'List MCP server requests',
      description:
        'The pending requests of every project (the Settings page and `agentbox mcp requests`), or every state with `state=all`.',
      successDescription: 'The requests',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'backend_unavailable'))
    .input(
      z.object({
        state: z.enum(['pending', 'approved', 'declined', 'all']).optional(),
        project: z.string().optional().describe('Only this repo key'),
      }),
    )
    .output(asReturned(z.object({ requests: z.array(mcpRequestSchema) }))),

  requestAnswer: hubContract
    .route({
      method: 'POST',
      path: '/mcp/requests/{id}/answer',
      inputStructure: 'detailed',
      tags: ['MCP'],
      summary: 'Answer an MCP server request',
      description:
        "`approve: true` stores the server in the library (unless the same server is there) and binds it to the project (`kind: mcp`, project scope); the answer lists the secret keys still to set. A yes is refused (`conflict`, with the reason) when the library server of that name is another server, was added by another project or organization, was edited by an admin since, or is bound anywhere else. A member answers only for a project the hub knows in their organization (a box of it or a registered repo project); anything else is admin-only (`forbidden`). `canSetSecrets` says whether the caller may set the missing keys. `approve: false` remembers the no until the request changes; with `remember: false` it is only 'not now' and stays pending. The same answer as the request's approval.",
      successDescription: 'The request after the answer',
    })
    .errors(
      apiErrors(
        'invalid_request',
        'unauthorized',
        'forbidden',
        'not_found',
        'conflict',
        'backend_unavailable',
      ),
    )
    .input(
      z.object({
        params: z.object({ id: z.string() }),
        body: z.object({
          approve: z.boolean(),
          remember: z.boolean().optional().describe('No only: false = not now. Default true'),
        }),
      }),
    )
    .output(
      asReturned(
        z.object({
          request: mcpRequestSchema,
          missingSecrets: z
            .array(z.string())
            .describe('A yes: the keys the server reads that have no value in the library yet'),
          canSetSecrets: z
            .boolean()
            .describe('The caller may set them (`PUT /mcp/servers/{name}/secrets` is admin-only)'),
        }),
      ),
    ),
};
