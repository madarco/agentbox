// MCP clients: the OAuth grants people gave MCP clients (Claude Code, Codex,
// claude.ai connectors) to use the hub's MCP server, served at
// /api/v1/mcp-clients/* and /api/rpc/mcpClients/*.
//
// The OAuth protocol endpoints themselves (metadata, registration, token,
// revocation) are not here: they speak RFC 6749 / 7591 / 8414 / 9728, not this
// contract. These are what the hub's own pages need: the list, revoking one,
// and the consent screen's read and answer.
import { z } from 'zod';
import { hubContract } from './base.js';
import { apiErrors } from './errors.js';

const isoDate = z.iso.datetime();

export const MCP_CLIENT_SCOPES = ['read', 'boxes:write'] as const;
export const mcpClientScopeSchema = z
  .enum(MCP_CLIENT_SCOPES)
  .describe(
    '`read`: history, memory, skills, and reading boxes, projects, jobs and approvals. `boxes:write`: creating boxes and starting, stopping, pausing and resuming them.',
  );

export const mcpClientGrantSchema = z
  .object({
    id: z.string(),
    clientId: z.string(),
    clientName: z.string().describe('What the client called itself when it registered.'),
    redirectHost: z.string().describe('Where its sign-in returned to (`localhost:33418`).'),
    scopes: z.array(z.string()),
    createdAt: isoDate,
    lastUsedAt: isoDate.nullable(),
    revokedAt: isoDate.nullable(),
    userId: z
      .string()
      .nullable()
      .describe('The person who approved it; null on a hub without users (its operator).'),
    user: z.object({ id: z.string(), name: z.string() }).optional(),
  })
  .describe(
    'One MCP client a person approved over OAuth. It acts as that person, with their current role, on /api/mcp only.',
  );
export type McpClientGrant = z.infer<typeof mcpClientGrantSchema>;

const authorizeQuery = z
  .object({
    client_id: z.string().optional(),
    redirect_uri: z.string().optional(),
    response_type: z.string().optional(),
    code_challenge: z.string().optional(),
    code_challenge_method: z.string().optional(),
    state: z.string().optional(),
    scope: z.string().optional(),
    resource: z.string().optional(),
  })
  .describe('The authorization request exactly as the client sent it to /oauth/authorize.');

export const mcpClientAuthorizeViewSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    clientName: z.string(),
    redirectUri: z.string(),
    redirectHost: z.string(),
    redirectLoopback: z
      .boolean()
      .describe('The redirect is a program on the same computer as the browser.'),
    scopes: z.array(mcpClientScopeSchema).describe('The scopes the client asked for.'),
    mcpUrl: z.string(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    description: z.string(),
    redirectTo: z
      .string()
      .optional()
      .describe('Send the browser here: the error goes back to the client.'),
  }),
]);
export type McpClientAuthorizeView = z.infer<typeof mcpClientAuthorizeViewSchema>;

export const mcpClientsContract = {
  list: hubContract
    .route({
      method: 'GET',
      path: '/mcp-clients',
      tags: ['MCP clients'],
      summary: 'List MCP client grants',
      description:
        "Your own grants; an owner sees everyone's, with the person named. Revoked ones stay listed for 30 days.",
      successDescription: 'Grants',
    })
    .errors(apiErrors('unauthorized', 'backend_unavailable'))
    .output(z.object({ grants: z.array(mcpClientGrantSchema) })),

  revoke: hubContract
    .route({
      method: 'POST',
      path: '/mcp-clients/{id}/revoke',
      tags: ['MCP clients'],
      summary: 'Revoke an MCP client grant',
      description:
        "Immediate: the client's next call to /api/mcp is a 401, and its refresh token is dead. A member revokes their own; an owner anyone's. Idempotent.",
      successDescription: 'Revoked',
    })
    .errors(apiErrors('unauthorized', 'not_found', 'backend_unavailable'))
    .input(z.object({ id: z.string() }))
    .output(z.object({ ok: z.literal(true) })),

  authorizeView: hubContract
    .route({
      method: 'POST',
      path: '/mcp-clients/authorize/check',
      tags: ['MCP clients'],
      summary: 'Check an authorization request',
      description:
        'What the consent screen shows: the client, where it returns to, the scopes it asks for. An invalid request says so, with `redirectTo` when the error belongs to the client. Signed-in people only (the hub cookie on a hub without users).',
      successDescription: 'The request, checked',
    })
    .errors(apiErrors('unauthorized', 'forbidden', 'backend_unavailable'))
    .input(authorizeQuery)
    .output(mcpClientAuthorizeViewSchema),

  authorize: hubContract
    .route({
      method: 'POST',
      path: '/mcp-clients/authorize',
      tags: ['MCP clients'],
      summary: 'Answer an authorization request',
      description:
        'Approve (with the scopes chosen, a subset of those asked) or deny. Returns where to send the browser: the client with a single-use code, or with `access_denied`. The grant acts as the caller, in their organization. Signed-in people only.',
      successDescription: 'Where to go next',
    })
    .errors(apiErrors('invalid_request', 'unauthorized', 'forbidden', 'backend_unavailable'))
    .input(
      authorizeQuery.extend({
        approve: z.boolean(),
        scopes: z.array(mcpClientScopeSchema).optional(),
      }),
    )
    .output(z.object({ redirectTo: z.string() })),
};
