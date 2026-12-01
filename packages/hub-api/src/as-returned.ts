// A schema that documents a shape without checking or reshaping the value.
import type { z } from 'zod';

/**
 * `schema`, as far as the generated OpenAPI document and the typed clients are
 * concerned; at runtime the value goes through untouched, wherever the schema
 * sits (a whole input or output, or one field of it). A zod object rebuilds its
 * value in the schema's key order and drops keys it does not list, which is
 * right for a value this contract owns, and wrong for one that passes through:
 * a provider row read from a control box, a descriptor another package builds,
 * a record older than the schema, whose key order differs from row to row, or a
 * body the backend parses (and words the errors for) itself. On an input, a
 * key the schema requires is documented as required and may still be absent.
 *
 * Wrap last: a method on the result (`.optional()`, `.describe()`) starts again
 * from the checking schema, so write `asReturned(schema.optional())`.
 *
 * `check` is the part of an input that is still validated (path params an RPC
 * caller could leave out); its failure answers as any schema's does.
 */
export function asReturned<T extends z.ZodType>(schema: T, opts?: { check?: z.ZodType }): T {
  // A fresh schema whose parsing is replaced. `.catch` is transparent to the
  // OpenAPI converter, keeps the inner schema's identity (its `$ref`), and lets
  // a key be absent.
  const served = schema.catch((ctx) => ctx.input as z.output<T>);
  const pass: typeof served._zod.run = (payload) => payload;
  served._zod.run = pass;
  served._zod.parse = pass;
  Object.defineProperty(served, '~standard', {
    value: {
      ...schema['~standard'],
      validate: (value: unknown) => {
        const checked = opts?.check?.safeParse(value);
        return checked && !checked.success ? { issues: checked.error.issues } : { value };
      },
    },
  });
  return served as unknown as T;
}
