// The OpenAPI document `/api/v1/openapi.json` serves: the hand-written one
// (app/(dashboard)/api/v1/lib/openapi.ts) with every path the contract serves
// replaced by the generated description of that procedure. Phase 4 of the
// multi-user plan converts the rest domain by domain, then drops openapi.ts.
import { OpenAPIGenerator } from '@orpc/openapi';
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import {
  accountPolicySchema,
  API_ERROR_STATUS,
  approvalSchema,
  benchmarksComponents,
  contractRoutes,
  deviceSchema,
  hubApiContract,
  projectsCommonSchemas,
  workspacesCommonSchemas,
  skillsCommonSchemas,
  type HubApiMeta,
} from '@agentbox/hub-api';
import { buildOpenApi } from '@/app/(dashboard)/api/v1/lib/openapi';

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
        ...workspacesCommonSchemas,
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

/** The served document: hand-written, with the converted paths and their schemas generated. */
export async function servedOpenApi(): Promise<Json> {
  const doc = buildOpenApi();
  const gen = await contractOpenApi();
  const paths = { ...(doc.paths as Json) };
  for (const [path, ops] of Object.entries(gen.paths as Json)) {
    paths[path] = { ...(paths[path] as Json | undefined), ...(ops as Json) };
  }
  const components = (doc.components ?? {}) as Json;
  const schemas = {
    ...((components.schemas ?? {}) as Json),
    ...(((gen.components as Json | undefined)?.schemas ?? {}) as Json),
  };
  return {
    ...doc,
    paths,
    components: { ...components, schemas: { ...schemas, Error: withAllErrorCodes(schemas.Error) } },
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
