// The skills routes that are not contract procedures: tarballs in and out.
import type { PlainOperations } from '@/lib/openapi-document';

export const plainOperations: PlainOperations = {
  paths: {
    '/skills/{name}': {
      parameters: [
        {
          name: 'name',
          in: 'path',
          required: true,
          schema: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
          description: 'Skill name (the Agent Skills `name`). `agentbox-*` is reserved.',
        },
      ],
      put: {
        tags: ['Skills'],
        summary: 'Store a version of a skill',
        description:
          "Raw gzip tarball body of the normalized skill tree. Metadata rides the `X-AgentBox-Skill-Meta` header as base64 JSON: `{sha256, description, size, files, source?: {host, machineId, path}}`, where `sha256` is the tree hash the PC computed (the version id). Under the skill's `auto` policy the version becomes current and running boxes behind on it sync; under `manual` it waits as `pending`. `linked: true` in the metadata marks a PC's linked-folder upload. The newest 5 versions are kept, never dropping current or pending. The body is received whole and checked before anything is stored: a length other than `Content-Length` or a tarball that does not unpack to the tree `sha256` names is refused 400, one over the hub custody blob cap (`AGENTBOX_CUSTODY_MAX_BLOB_BYTES`, default 100 MiB) or over 100 MiB unpacked 413. A skipped name (`/skill-skips`) is refused with 409. The first import ever marks the library seeded. Backs `agentbox skills --upload` and the automatic first seed.",
        parameters: [
          {
            name: 'X-AgentBox-Skill-Meta',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'base64-encoded JSON metadata (see description)',
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/gzip': { schema: { type: 'string', format: 'binary' } } },
        },
        responses: {
          '200': {
            description: 'Stored',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/SkillImport' } },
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
          '409': {
            description: 'Error',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          '413': {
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
    '/skills/{name}/tarball': {
      parameters: [
        {
          name: 'name',
          in: 'path',
          required: true,
          schema: { type: 'string' },
          description: 'Skill name',
        },
        {
          name: 'version',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Tree hash of a stored version (default: current)',
        },
      ],
      get: {
        tags: ['Skills'],
        summary: 'Download a version of a skill',
        description:
          'Streams the gzip tarball. `X-AgentBox-Skill-Version` carries the tree hash; the CLI re-derives it from the extracted files before installing. ELEVATED like custody byte reads: the admin token or an enrolled device token in `X-Agentbox-Admin-Token` (a local hub: loopback), or a signed-in owner session (skill content only; custody itself keeps the stricter rule); the API key alone gets `401`. Backs `agentbox skills --download`. A skipped skill (`/skill-skips`) answers 409.',
        responses: {
          '200': {
            description: 'The tarball',
            content: { 'application/gzip': { schema: { type: 'string', format: 'binary' } } },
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
        },
      },
    },
    '/skills/{name}/propose': {
      parameters: [
        {
          name: 'name',
          in: 'path',
          required: true,
          schema: { type: 'string' },
          description: 'Skill name (must match the SKILL.md frontmatter)',
        },
      ],
      post: {
        tags: ['Skills'],
        summary: 'Propose a skill written in a box for the library',
        description:
          "Body: the skill's gzip tarball. `X-AgentBox-Skill-Proposal`: base64 JSON `{ box: {id, name}, agent?, source?: {host?, machineId?, path?} }`. The hub reads the tarball itself (tree hash, frontmatter, secret scan) and parks ONE approval (default no, 24 h) under the box's id in `/api/v1/approvals`; nothing is stored until it is approved. `unchanged` = the library's current version is already this tree. Backs the propose step of `agentbox download <agent>`.",
        responses: {
          '200': {
            description: 'Proposal state',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    version: { type: 'string', description: 'Tree hash the hub derived' },
                    status: { type: 'string', enum: ['pending', 'unchanged'] },
                    isNew: { type: 'boolean' },
                    findings: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: {
                          rule: { type: 'string' },
                          path: { type: 'string' },
                          line: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          '400': {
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
  schemas: {
    SkillImport: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        version: { type: 'string' },
        changed: { type: 'boolean', description: 'false when this version was already current' },
        skill: { $ref: '#/components/schemas/SkillSummary' },
      },
      required: ['name', 'version', 'changed', 'skill'],
    },
  },
};
