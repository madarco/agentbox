// The frame of the published OpenAPI document (`/api/v1/openapi.json`): what is
// said once for the whole API, and the shape of a domain's hand-described
// operations (streams, byte routes: anything that is not a contract procedure).

type Json = Record<string, unknown>;

/** A domain's routes outside the contract, as OpenAPI path items and the schemas they name. */
export interface PlainOperations {
  paths: Record<string, Json>;
  schemas?: Record<string, Json>;
}

export const SECURITY_SCHEMES = {
  bearerAuth: {
    type: 'http',
    scheme: 'bearer',
    description:
      'The hub token (local hub), the API key `AGENTBOX_HUB_API_KEY` (deployed hub), or the token of a device enrolled with `agentbox hub login`.',
  },
};

export const OPENAPI_FRAME = {
  openapi: '3.1.0',
  info: {
    title: 'AgentBox Hub API',
    version: '1.0.0',
    description:
      'Launch and manage AgentBox sandboxes ("boxes") programmatically. Every endpoint except /health, /openapi.json, /docs and the two device-enrollment calls (/devices/code, /devices/token) requires an Authorization: Bearer header: the local hub token (~/.agentbox/hub/token), the API key of a deployed hub, or a device token from `agentbox hub login`. Errors always return { error: { code, message, details? } }.',
  },
  servers: [{ url: '/api/v1' }],
  security: [{ bearerAuth: [] }],
  tags: [
    { name: 'System', description: 'Liveness and API version.' },
    { name: 'Boxes', description: 'Create, inspect, and run lifecycle actions on boxes.' },
    { name: 'Box git', description: "Git state and operations on a box's branch." },
    { name: 'Box services', description: "A box's agentbox.yaml service/task/port status." },
    { name: 'Projects', description: 'Register folders as projects and list their branches.' },
    { name: 'Providers', description: 'Sandbox providers: status, credentials, base-image bake.' },
    { name: 'Agents', description: 'Coding agents this hub can start, and host setup for each.' },
    { name: 'Hosts', description: 'Remote-docker host aliases (name -> SSH connection).' },
    {
      name: 'Devices',
      description:
        'PCs enrolled on a deployed or exposed hub with `agentbox hub login`, each holding its own revocable token.',
    },
    { name: 'Approvals', description: 'Pending host-action approvals.' },
    { name: 'Jobs', description: 'Async create/bake job status and log streams.' },
    {
      name: 'Checkpoints',
      description: 'Durable per-project checkpoints (docker image / cloud snapshot).',
    },
    { name: 'Fleet', description: 'Fleet-wide maintenance (prune orphan boxes and resources).' },
    {
      name: 'Custody',
      description: 'What the control box holds in custody (metadata only — never values).',
    },
    {
      name: 'Skills',
      description:
        'The skills library: skills seeded from a PC or uploaded with `agentbox skills`, stored in the custody `skills` scope, one tarball per version.',
    },
    {
      name: 'Accounts',
      description:
        'Named LLM accounts (several logins, setup tokens or API keys per agent) of the machine whose store this hub owns. Never a secret.',
    },
    {
      name: 'Checkouts',
      description:
        'Which machine has which repo checked out where, keyed by machine id and repo key.',
    },
    {
      name: 'History',
      description:
        'Agent session history: transcript ingest from the edges, and the sessions, transcripts and search read from it.',
    },
    {
      name: 'Workspaces',
      description:
        'Folders grouping one or more projects, each owning a task list and its manager sessions.',
    },
    {
      name: 'Tasks',
      description: 'Units of work, prioritized by list order and assigned to boxes.',
    },
    {
      name: 'Managers',
      description:
        'Host agent sessions that create and watch boxes: detected from your terminal, or run by the hub in tmux.',
    },
  ],
};

export const ERROR_SCHEMA: Json = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          enum: [
            'invalid_request',
            'unauthorized',
            'not_found',
            'conflict',
            'manager_unreachable',
            'wrong_host',
            'backend_unavailable',
            'internal',
          ],
        },
        message: { type: 'string' },
        details: {
          type: 'object',
          description:
            'Machine-readable context for the codes that carry it. `wrong_host` and `manager_unreachable` carry `host`: the machine the op has to run on. A refusal about a WORKSPACE (start, sessions) also carries `hosts` — every machine with a checkout of it — because a workspace mapped from several machines has no single right answer, and `host` is only the first of them. Retry against the hub on your own machine when it is `host` or is in `hosts`.',
          properties: {
            host: { type: 'string' },
            hosts: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['code', 'message'],
    },
  },
  required: ['error'],
};

/** The public reference page (`/api/v1/docs`), rendered by Scalar from the document. */
export function docsHtml(): string {
  return `<!doctype html>
<html>
  <head>
    <title>AgentBox Hub API</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script id="api-reference" data-url="/api/v1/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
  </body>
</html>`;
}
