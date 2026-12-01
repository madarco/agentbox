// Two schema shapes for converting a route whose hand-written validation or
// answer a plain zod schema cannot reproduce byte for byte.
import { z } from 'zod';

/**
 * The schema the document shows, without the check: the handler receives the
 * raw value and runs the route's own validation, whose messages and their
 * order (scope before body, a filtered list before "needs names") a schema
 * cannot reproduce. `.catch` is transparent to the OpenAPI converter.
 */
export function unchecked<T extends z.ZodType>(schema: T): z.ZodType<unknown> {
  return schema.catch((ctx) => ctx.value as z.output<T>) as unknown as z.ZodType<unknown>;
}

/**
 * An object answer the hand-written document describes only as `{type: object}`.
 * Passed through as is (keys and their order untouched); typed for clients.
 */
export function opaque<T>(): z.ZodType<T> {
  return z.record(z.string(), z.unknown()) as unknown as z.ZodType<T>;
}

/**
 * An output schema that never fails the call: a value that does not match (a
 * stored record older than the schema, a size that is not an integer) is sent
 * with its fields as they are instead of answering 500, as the hand-written
 * route did. zod hands `.catch` the value parsed so far, so only keys the schema
 * does not know are dropped. The document and the client type stay `schema`'s.
 */
export function tolerant<T extends z.ZodType>(schema: T): z.ZodType<z.output<T>> {
  return schema.catch((ctx) => ctx.value as z.output<T>) as unknown as z.ZodType<z.output<T>>;
}
