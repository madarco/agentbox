// A schema that documents a shape without reshaping the value.
import type { z } from 'zod';

/**
 * `schema`, as far as the generated OpenAPI document and the typed clients are
 * concerned; at runtime the value goes through untouched. A zod object rebuilds
 * its value in the schema's key order and drops keys it does not list, which
 * is right for a value this contract owns, and wrong for one that passes
 * through: a provider row read from a control box, a descriptor another
 * package builds, a record whose key order differs from row to row, or a body
 * the backend parses (and words the errors for) itself. Those keep the wire the
 * hand-written route served, byte for byte.
 *
 * Only the top level is affected: zod validates a nested schema through its own
 * internals, not through `~standard`.
 */
export function asReturned<T extends z.ZodType>(schema: T): T {
  const served = Object.create(schema) as T;
  Object.defineProperty(served, '~standard', {
    value: { ...schema['~standard'], validate: (value: unknown) => ({ value }) },
  });
  return served;
}
