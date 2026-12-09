// MCP tool input schemas from the API contract. A tool that wraps a procedure
// takes the fields it passes on from that procedure's own input, so a renamed or
// removed field fails the build and the two describe it in the same words. What
// is the tool's own (an integer where a query string carries text, a narrower
// cap, an argument the procedure lacks) stays in the tool.
import { ZodToJsonSchemaConverter } from '@orpc/zod/zod4';
import type { z } from 'zod';

interface ObjectInputProcedure {
  '~orpc': { inputSchema?: unknown };
}

type InputFields<P extends ObjectInputProcedure> =
  NonNullable<P['~orpc']['inputSchema']> extends z.ZodObject<infer Shape>
    ? Extract<keyof Shape, string>
    : never;

type JsonSchemaFields = Record<string, unknown>;

const converter = new ZodToJsonSchemaConverter();

/** Reads `procedure`'s input fields as JSON Schema; `own` wins over what it says. */
export function procedureInput<P extends ObjectInputProcedure>(
  procedure: P,
): (field: InputFields<P>, own?: JsonSchemaFields) => JsonSchemaFields {
  return schemaInput(procedure['~orpc'].inputSchema as z.ZodObject) as (
    field: InputFields<P>,
    own?: JsonSchemaFields,
  ) => JsonSchemaFields;
}

/**
 * {@link procedureInput} for a contract object schema that is one field of a
 * procedure's input (a REST body such as `createBoxSchema`).
 */
export function schemaInput<S extends z.ZodRawShape>(
  object: z.ZodObject<S>,
): (field: Extract<keyof S, string>, own?: JsonSchemaFields) => JsonSchemaFields {
  const shape = object.shape;
  return (field, own = {}) => {
    const [, schema] = converter.convert(shape[field] as unknown as z.ZodType, {
      strategy: 'input',
    });
    return { ...(schema as JsonSchemaFields), ...own };
  };
}
