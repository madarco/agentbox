// The system routes that are not contract procedures: custody bytes.
import type { PlainOperations } from '@/lib/openapi-document';

export const plainOperations: PlainOperations = {
  paths: {
    '/custody/{path}': {
      parameters: [
        {
          name: 'path',
          in: 'path',
          required: true,
          schema: { type: 'string' },
          description:
            "Custody path, e.g. `agents/claude/.credentials.json` or `boxes/box-abc/ssh/id_ed25519`. On a hub with users, `agents/<agent>/<file>` is the caller's own login (stored in their slot); another person's slot (`users/<id>/...`) is `403` to everyone but the API key or the admin token, and project files and shared named accounts need an admin.",
        },
      ],
      get: {
        tags: ['Custody'],
        summary: 'Read a stored blob (ELEVATED — admin token required on a control box)',
        description:
          'Returns the entry metadata AND its bytes (`data`, base64). This is the ONE byte-returning custody route, so it is gated beyond the hub API key: on a control box (password profile) it additionally requires the admin token in `X-Agentbox-Admin-Token` — a byte-read with only the API key is `401`, so a value never leaves the box to a thin client. A localhost hub (token profile) needs no admin token: its hub token is a machine-local secret that already gates the whole surface. Backs `agentbox hub credentials pull` / `custody pull` and per-box SSH-key adoption.',
        responses: {
          '200': {
            description: 'The stored entry + its base64 bytes',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CustodyValue' } },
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
          '403': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '404': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
      put: {
        tags: ['Custody'],
        summary: 'Store bytes at a custody path (metadata-only response)',
        description:
          'Stores `data` (base64) at the path. Content-addressed: `changed` is false when the identical bytes were already there. The response is METADATA ONLY — it never echoes the stored value. Backs `agentbox hub credentials/secrets/project push`.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['data'],
                properties: { data: { type: 'string', description: 'base64-encoded bytes' } },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'Stored (metadata only)',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CustodyPutResult' } },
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
          '403': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
      delete: {
        tags: ['Custody'],
        summary: 'Delete a custody entry',
        description: 'Removes one entry. Backs `agentbox hub custody rm`.',
        responses: {
          '204': { description: 'Deleted' },
          '400': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '401': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '403': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '404': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/custody/blob/{path}': {
      parameters: [
        {
          name: 'path',
          in: 'path',
          required: true,
          schema: { type: 'string' },
          description: 'Custody path, e.g. `projects/acme__web/seed/carry.tar.gz`.',
        },
      ],
      get: {
        tags: ['Custody'],
        summary: 'Stream a stored blob (ELEVATED — admin token required on a control box)',
        description:
          'Raw `application/octet-stream` counterpart of GET /custody/{path}, for values too large to buffer as base64. Same elevated gate, for the same reason (custody holds credentials and SSH private keys) — streaming changes the transport, never the trust. `X-Agentbox-Sha256` carries the digest.',
        responses: {
          '200': {
            description: 'The stored bytes',
            content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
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
          '403': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '404': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
      put: {
        tags: ['Custody'],
        summary: 'Stream bytes into a custody path',
        description:
          "Raw `application/octet-stream` counterpart of PUT /custody/{path}. The JSON route stays the simple, general-purpose API for small values (credentials, .env, SSH keys); this one exists for payloads where base64-in-JSON costs several times the payload in peak memory on both ends — chiefly a project's `carry:` material, which can run to `box.cpMaxBytes` (100 MiB). Capped by AGENTBOX_CUSTODY_MAX_BLOB_BYTES and enforced mid-stream, so an over-cap upload is cut off rather than landed. Returns metadata only, and is content-addressed (`changed: false` when the bytes were already stored).",
        requestBody: {
          required: true,
          content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
        },
        responses: {
          '200': {
            description: 'Stored (metadata only)',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CustodyPutResult' } },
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
          '403': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
  schemas: {
    CustodyValue: {
      type: 'object',
      description: 'A stored entry AND its bytes — only the elevated byte-read GET returns this.',
      allOf: [
        { $ref: '#/components/schemas/CustodyEntry' },
        {
          type: 'object',
          properties: { data: { type: 'string', description: 'base64-encoded stored bytes' } },
          required: ['data'],
        },
      ],
    },
    CustodyPutResult: {
      type: 'object',
      description: 'A store result — metadata only, never the stored value.',
      allOf: [
        { $ref: '#/components/schemas/CustodyEntry' },
        {
          type: 'object',
          properties: {
            changed: {
              type: 'boolean',
              description: 'false when the identical bytes were already stored (content-addressed)',
            },
          },
          required: ['changed'],
        },
      ],
    },
  },
};
