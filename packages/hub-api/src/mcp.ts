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
    '`box`: runs in the box, its secrets land in the box (only for that server). `hub`: the hub calls it with the real credentials (Phase 2). `pc`: runs on an enrolled PC (Phase 3).',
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
  z.object({ kind: z.literal('project'), repoKey: z.string() }),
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
    pcHostId: z.string().optional(),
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

export const mcpServerRecordSchema = z.object({
  def: mcpServerDefSchema,
  secrets: z.array(mcpSecretStatusSchema),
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
    .describe('The box holds another version than the library (it missed a sync)'),
});
export type BoxMcpServer = z.infer<typeof boxMcpServerSchema>;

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
};
