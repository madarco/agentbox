// The boxes routes that are not contract procedures: two event streams, the
// service log, which answers JSON or a stream, and the exec and raw file
// routes a computer uses for a `docker:hub` box it cannot dial.
import type { PlainOperations } from '@/lib/openapi-document';

const ERROR = {
  description: 'Error',
  content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
};
const ERRORS = { '400': ERROR, '401': ERROR, '403': ERROR, '404': ERROR, '409': ERROR };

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
    '/boxes/{id}/screenshot': {
      get: {
        tags: ['Boxes'],
        summary: "A PNG of the box's native window on the hub's Mac",
        description:
          "Captures the VM window of a box whose payload carries `nativeScreen` (vz-macos, vz-omarchy). When the window is closed it is opened for the capture and closed again, so it flashes on the hub's Mac. 409 for any other box, a box that is not running, and while the Mac's screen is locked (the window server captures nothing then).",
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'PNG',
            content: { 'image/png': { schema: { type: 'string', format: 'binary' } } },
          },
          '401': ERROR,
          '404': ERROR,
          '409': ERROR,
          '503': ERROR,
        },
      },
    },
    '/boxes/{id}/exec': {
      post: {
        tags: ['Boxes'],
        summary: 'Run one command in a docker:hub box (for a computer that cannot dial its engine)',
        description:
          'Runs `cmd` with `bash -lc` in a remote-docker box this hub owns, as `user` (default `vscode`), in `cwd`, with `env`, for at most `timeoutMs` (default 5 minutes, at most 30). For a `docker:hub` box reached from a computer that did not deploy this control box: that computer may not dial the engine, so its exec goes through here. The box is started first if it is not running. Owner only, like attach (`403 not_box_owner`); `409 conflict` for a box of any other provider, which a computer reaches directly.',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['cmd'],
                properties: {
                  cmd: { type: 'string' },
                  user: { type: 'string' },
                  cwd: { type: 'string' },
                  env: { type: 'object', additionalProperties: { type: 'string' } },
                  timeoutMs: { type: 'number' },
                },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'The command ran (whatever its exit code)',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['exitCode', 'stdout', 'stderr'],
                  properties: {
                    exitCode: { type: 'integer' },
                    stdout: { type: 'string' },
                    stderr: { type: 'string' },
                  },
                },
              },
            },
          },
          ...ERRORS,
        },
      },
    },
    '/boxes/{id}/file': {
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
        {
          name: 'path',
          in: 'query',
          required: true,
          schema: { type: 'string' },
          description: 'Absolute path inside the box.',
        },
      ],
      get: {
        tags: ['Boxes'],
        summary: 'Read one file out of a docker:hub box',
        description:
          'Raw `application/octet-stream`. The file at `path` in a remote-docker box this hub owns, for a computer that cannot dial its engine (`agentbox cp <box>:… ./` to a `docker:hub` box). Owner only, like attach.',
        responses: {
          '200': {
            description: 'The file',
            content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            },
          },
          ...ERRORS,
        },
      },
      put: {
        tags: ['Boxes'],
        summary: 'Write one file into a docker:hub box',
        description:
          'Raw `application/octet-stream` body, written to `path` in a remote-docker box this hub owns (parent folders created), at most `box.cpMaxBytes` (100 MiB by default). For a computer that cannot dial the engine (`agentbox cp ./x <box>:…` to a `docker:hub` box). Owner only, like attach.',
        requestBody: {
          required: true,
          content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
        },
        responses: {
          '200': {
            description: 'Written',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { path: { type: 'string' }, size: { type: 'integer' } },
                },
              },
            },
          },
          ...ERRORS,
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
