// The OpenAPI document `/api/v1/openapi.json` serves, generated from the
// contract. The few routes that are not contract procedures describe themselves
// in their domain's `lib/openapi.ts`.
import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import {
  accountPolicySchema,
  API_ERROR_STATUS,
  approvalSchema,
  benchmarksComponents,
  boxesCommonSchemas,
  contractRoutes,
  deviceSchema,
  hubApiContract,
  projectsCommonSchemas,
  workspacesCommonSchemas,
  skillsCommonSchemas,
  systemCommonSchemas,
  type HubApiMeta,
} from '@agentbox/hub-api';
import { plainOperations as boxesPlain } from '@/app/(boxes)/lib/openapi';
import { plainOperations as historyPlain } from '@/app/(history)/lib/openapi';
import { plainOperations as skillsPlain } from '@/app/(skills)/lib/openapi';
import { plainOperations as systemPlain } from '@/app/(system)/lib/openapi';
import { plainOperations as usagePlain } from '@/app/(usage)/lib/openapi';
import {
  ERROR_SCHEMA,
  OPENAPI_FRAME,
  SECURITY_SCHEMES,
  type PlainOperations,
} from './openapi-document';

type Json = Record<string, unknown>;

/** Left out of the published document: private (RPC only) and unlisted (owner-only) procedures. */
function published(meta: HubApiMeta): boolean {
  return meta.access !== 'private' && meta.unlisted !== true;
}

/** The procedures the published document describes. */
export function restRoutes() {
  return contractRoutes(hubApiContract).filter((r) => r.access !== 'private' && !r.unlisted);
}

let generated: Promise<Json> | undefined;

/** The contract's own OpenAPI document (paths relative to `/api/v1`). Built once. */
export function contractOpenApi(): Promise<Json> {
  generated ??= new OpenAPIGenerator({ schemaConverters: [new ZodToJsonSchemaConverter()] })
    .generate(hubApiContract, {
      filter: ({ contract }) => published(contract['~orpc'].meta as HubApiMeta),
      // Named the way the hand-written document names them, so a `$ref` reads the same.
      commonSchemas: {
        Device: { schema: deviceSchema },
        Approval: { schema: approvalSchema },
        AccountPolicy: { schema: accountPolicySchema },
        ...benchmarksComponents,
        ...boxesCommonSchemas,
        ...workspacesCommonSchemas,
        ...systemCommonSchemas,
        ...skillsCommonSchemas,
        ...projectsCommonSchemas,
      },
      customErrorResponseBodySchema: () => ({ $ref: '#/components/schemas/Error' }),
    })
    .then((doc) => {
      const paths = (doc.paths ?? {}) as Record<string, Record<string, Json>>;
      for (const ops of Object.values(paths)) {
        for (const op of Object.values(ops)) {
          const responses = (op.responses ?? {}) as Record<string, Json>;
          for (const [status, res] of Object.entries(responses)) {
            if (Number(status) >= 400) res.description = 'Error';
          }
        }
      }
      return doc as unknown as Json;
    })
    .catch((err: unknown) => {
      // Not cached: a failed build is retried by the next request.
      generated = undefined;
      throw err;
    });
  return generated;
}

/** The routes that are not contract procedures, each described by its domain. */
export const PLAIN_OPERATIONS: readonly PlainOperations[] = [
  boxesPlain,
  historyPlain,
  usagePlain,
  skillsPlain,
  systemPlain,
];

/** The served document: the contract's operations, and the plain routes next to them. */
export async function servedOpenApi(): Promise<Json> {
  const gen = await contractOpenApi();
  const paths = { ...(gen.paths as Record<string, Json>) };
  const schemas: Json = { ...((gen.components as Json | undefined)?.schemas as Json | undefined) };
  for (const plain of PLAIN_OPERATIONS) {
    for (const [path, ops] of Object.entries(plain.paths)) paths[path] = { ...paths[path], ...ops };
    Object.assign(schemas, plain.schemas);
  }
  return {
    ...OPENAPI_FRAME,
    paths,
    components: {
      securitySchemes: SECURITY_SCHEMES,
      schemas: { ...schemas, Error: withAllErrorCodes(ERROR_SCHEMA) },
    },
  };
}

/** The envelope's `code` enum, from the one table every handler answers with. */
function withAllErrorCodes(error: unknown): Json {
  const e = (error ?? {}) as Json;
  const props = (e.properties ?? {}) as Json;
  const inner = (props.error ?? {}) as Json;
  const innerProps = (inner.properties ?? {}) as Json;
  return {
    ...e,
    properties: {
      ...props,
      error: {
        ...inner,
        properties: {
          ...innerProps,
          code: { type: 'string', enum: Object.keys(API_ERROR_STATUS) },
        },
      },
    },
  };
}
