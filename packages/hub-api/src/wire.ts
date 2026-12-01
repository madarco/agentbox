// An output the handler's own value IS: documented by a zod schema, served
// untouched. A zod output schema rebuilds every object in schema key order and
// drops keys it does not list; for a record whose keys come from data (spread
// from a file, patched over time) that changes the bytes on the wire. `wire()`
// keeps the old wire exactly, and the generator still describes it: the hub's
// OpenAPI converter reads `doc` (lib/orpc-openapi.ts).
import type { Schema } from '@orpc/contract';
import type { z } from 'zod';

export const WIRE_VENDOR = 'agentbox-wire';

export interface WireSchema<T> extends Schema<T, T> {
  /** The shape the generated document describes; never run against the value. */
  readonly doc: z.ZodType;
}

export function wire<S extends z.ZodType>(doc: S): WireSchema<z.output<S>> {
  return {
    doc,
    '~standard': {
      version: 1,
      vendor: WIRE_VENDOR,
      validate: (value) => ({ value: value as z.output<S> }),
    },
  };
}

export function isWireSchema(schema: unknown): schema is WireSchema<unknown> {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    (schema as { '~standard'?: { vendor?: unknown } })['~standard']?.vendor === WIRE_VENDOR &&
    'doc' in schema
  );
}
