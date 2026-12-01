// The history routes that are not contract procedures: raw transcript bytes and
// the chunk upload.
import type { PlainOperations } from '@/lib/openapi-document';

export const plainOperations: PlainOperations = {
  paths: {
    '/history/sessions/{ref}/raw': {
      get: {
        tags: ['History'],
        summary: 'Download one transcript file',
        description:
          'One file of the session, streamed and byte-identical to what the edge shipped (secrets masked at the edge, length kept). Default: the main transcript; `path` picks one of the detail route `files`. The `x-agentbox-history-path` header names the file.',
        parameters: [
          {
            name: 'ref',
            in: 'path',
            required: true,
            schema: { type: 'string' },
            description: 'Session id, an id prefix of 8+ characters, or `<agent>:<id>`.',
          },
          {
            name: 'path',
            in: 'query',
            schema: { type: 'string' },
            description: "A file path from the session's `files` list.",
          },
        ],
        responses: {
          '200': {
            description: 'The file bytes',
            content: { 'application/x-ndjson': { schema: { type: 'string', format: 'binary' } } },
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
    '/history/chunks': {
      post: {
        tags: ['History'],
        summary: 'Ingest one transcript frame',
        description:
          "One slice of an agent transcript file, shipped by a relay or an in-box shipper. Accepted only at the offset the hub holds for `(origin.boxId, agent, path)`, with `sha256Prefix` equal to the hash it recorded; otherwise the answer is `ok: false, code: offset_mismatch` carrying the hub's `offset` and `sha256`, and the shipper resumes from there (or re-ships from 0 with `reset: true` when its file was rewritten). `data` is base64 of bytes already redacted at the edge; hashes cover the raw file. The hub's own relay calls the same ingest in-process. Always 200 for a well-formed frame, whatever the outcome.",
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  origin: {
                    type: 'object',
                    description:
                      "A box session names `boxId`. A session run directly on a PC (`kind: host`) names `hostId` instead; a device-token caller's `hostId` is replaced with its verified device id.",
                    properties: {
                      kind: { type: 'string', enum: ['box', 'host'] },
                      boxId: { type: 'string' },
                      boxName: { type: 'string' },
                      provider: { type: 'string' },
                      hostId: { type: 'string' },
                      projectRepoUrl: { type: 'string' },
                    },
                  },
                  agent: { type: 'string', description: 'Agent id, e.g. `claude`.' },
                  path: {
                    type: 'string',
                    description:
                      'Relative to the agent config dir, e.g. `projects/-workspace/<sessionId>.jsonl`. No empty or `..` segments.',
                  },
                  offset: { type: 'integer', minimum: 0 },
                  sha256Prefix: {
                    type: 'string',
                    description: 'sha256 hex of raw bytes [0, offset); empty at 0.',
                  },
                  sha256: {
                    type: 'string',
                    description: 'sha256 hex of raw bytes [0, offset + length).',
                  },
                  data: {
                    type: 'string',
                    format: 'byte',
                    description: 'base64, at most 8 MiB decoded.',
                  },
                  reset: {
                    type: 'boolean',
                    description: 'The file was rewritten: start a new generation at 0.',
                  },
                },
                required: ['origin', 'agent', 'path', 'offset', 'sha256Prefix', 'sha256', 'data'],
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'The ingest result',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    ok: { type: 'boolean' },
                    offset: { type: 'integer' },
                    sha256: { type: 'string' },
                    code: {
                      type: 'string',
                      enum: ['offset_mismatch', 'disabled', 'invalid', 'unavailable'],
                    },
                    message: { type: 'string' },
                  },
                  required: ['ok'],
                },
              },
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
          '503': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
  },
};
