// The boxes routes that are not contract procedures: two event streams, and the
// service log, which answers JSON or a stream.
import type { PlainOperations } from '@/lib/openapi-document';

export const plainOperations: PlainOperations = {
  paths: {
    '/boxes/{id}/stream': {
      get: {
        tags: ['Approvals'],
        summary: "Subscribe to a box's live event stream (SSE)",
        description:
          "Payload-carrying Server-Sent Events for one box — the attach footer's channel. Emits `open` (first frame of every connect, followed by a backlog flush of everything still live), `prompt-ask` (the full pending-approval payload), `prompt-resolved` (`{ id }`), `notice-set`/`notice-clear`, `box-status` (the in-box daemon's latest snapshot: agent activity, session titles, service/task states), and a `ping` heartbeat. `box-status` is the only status source for a box this hub owns but the client does not — the durable status file is written by whichever relay the box reports to. Distinct from GET /api/events, which carries refetch signals only (`data: {}`). Degrades to open + heartbeat on a hub topology with no in-process relay.",
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'SSE stream (text/event-stream)',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
          '401': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/boxes/{id}/logs': {
      get: {
        tags: ['Boxes'],
        summary: "Read (or follow) a box's service log",
        description:
          'One of two shapes on one route. `follow=0` (default) returns a JSON `{ output }` snapshot — a bounded `--tail` dump. `follow=1` returns an SSE stream (`open` / `log`* / `end`) the hub pipes live from the in-box `agentbox-ctl logs --follow`. Pass `service=<name>` for a declared service, or `daemon=1` for the ctl-daemon log.',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'service',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'A declared service name (required unless daemon=1).',
          },
          {
            name: 'daemon',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['1'] },
            description: 'Tail the ctl-daemon log instead of a service.',
          },
          {
            name: 'follow',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['1'] },
            description: 'Stream the log as SSE instead of returning a snapshot.',
          },
          {
            name: 'tail',
            in: 'query',
            required: false,
            schema: { type: 'integer' },
            description: 'Lines of history (default 200).',
          },
        ],
        responses: {
          '200': {
            description: 'Log snapshot (JSON) or SSE stream (text/event-stream when follow=1)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { output: { type: 'string' } },
                  required: ['output'],
                },
              },
              'text/event-stream': { schema: { type: 'string' } },
            },
          },
          '400': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '401': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '404': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '409': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '503': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/jobs/{id}/logs': {
      get: {
        tags: ['Jobs'],
        summary: 'Stream a create job log (SSE)',
        description:
          'text/event-stream. Emits `open`, then `log` events per line, then a terminal `end` event with the final status.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'SSE stream', content: { 'text/event-stream': {} } },
          '401': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '404': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '503': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
};
