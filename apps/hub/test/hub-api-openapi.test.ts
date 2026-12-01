// The generated description of every converted route against the hand-written
// one it replaces in the served document (lib/orpc-openapi.ts). Wording may
// differ; the wire may not: same paths and methods, same request and success
// shapes, same success status, the same error statuses or more, and the same
// public operations.
import { describe, expect, it } from 'vitest';
import { API_ERROR_STATUS } from '@agentbox/hub-api';
import { buildOpenApi } from '../app/(dashboard)/api/v1/lib/openapi';
import { contractOpenApi, restRoutes, servedOpenApi } from '../lib/orpc-openapi';

type Json = Record<string, unknown>;

/**
 * Error statuses the generated document lists that the hand-written one left
 * out, each one a status the route always answered.
 */
const DOCUMENTED_NOW: Record<string, string[]> = {
  // The workspaces writes below answered 503 without a backend, like every sibling.
  'post /workspaces/{id}/managers/register': ['503'],
  'post /managers/{id}/pin': ['503'],
  'post /managers/{id}/heartbeat': ['503'],
  'post /managers/{id}/attach-box': ['503'],
  'patch /devices/{id}': ['403'],
  'post /devices/{id}/revoke': ['403'],
  'get /activity': ['401'],
  'get /checkouts': ['500'],
  'put /checkouts': ['403', '500'],
  'get /checkpoints': ['404', '409'],
  'delete /checkpoints': ['409'],
  'put /checkpoints/default': ['409'],
  'get /accounts': ['500'],
  'post /accounts': ['500', '503'],
  'post /accounts/import': ['403', '500', '503'],
  'get /accounts/default': ['409', '500'],
  'put /accounts/default': ['409', '500', '503'],
  'get /accounts/policy': ['500'],
  'put /accounts/policy': ['500'],
  'delete /accounts/{agent}/{id}': ['500', '503'],
  'post /accounts/{agent}/{id}/renew': ['500', '503'],
  'post /accounts/{agent}/{id}/login': ['500', '503'],
  'get /accounts/{agent}/{id}/login': ['400', '500', '503'],
  'delete /accounts/{agent}/{id}/login': ['400', '500', '503'],
  'post /accounts/{agent}/{id}/login/code': ['500', '503'],
  // A refused remove or bake is a 409, an unknown provider plugin's bake a 404.
  'delete /hosts/{alias}': ['409'],
  'post /hosts/{alias}/bake': ['409'],
  'post /providers/{id}/prepare': ['404'],
};

/** Contract domains that never had a hand-written route: nothing to compare against. */
const BORN_ON_CONTRACT = new Set(['iam', 'user']);

function deref(doc: Json, s: unknown): unknown {
  const ref = (s as Json | undefined)?.$ref;
  if (typeof ref !== 'string') return s;
  const name = ref.replace('#/components/schemas/', '');
  return ((doc.components as Json).schemas as Json)[name];
}

/** A schema reduced to what decides the wire: types, nullability, keys, required, items. */
function shape(doc: Json, raw: unknown): unknown {
  const s = deref(doc, raw) as Json | undefined;
  if (!s) return undefined;
  // `oneOf` and `anyOf` accept the same bodies here (the branches never overlap).
  const union = (s.anyOf ?? s.oneOf) as Json[] | undefined;
  if (Array.isArray(union)) {
    const branches = union.map((b) => shape(doc, b) as Json);
    const nonNull = branches.filter((b) => b.type !== 'null');
    if (nonNull.length === 1 && branches.length === 2) {
      return { ...nonNull[0], nullable: true };
    }
    return { anyOf: branches };
  }
  let type = s.type;
  // OpenAPI 3.0's `nullable: true` spells the same as a `'null'` type.
  let nullable = s.nullable === true;
  if (Array.isArray(type)) {
    nullable = type.includes('null');
    const rest = type.filter((t) => t !== 'null');
    type = rest.length === 1 ? rest[0] : rest;
  }
  // An integer is a number on the wire; the hand-written document said `number` for both.
  if (type === 'integer') type = 'number';
  const out: Json = { type };
  if (nullable) out.nullable = true;
  if (s.format) out.format = s.format;
  if (s.properties) {
    out.properties = Object.fromEntries(
      Object.entries(s.properties as Json).map(([k, v]) => [k, shape(doc, v)]),
    );
    out.required = [...((s.required as string[] | undefined) ?? [])].sort();
  }
  if (s.items) out.items = shape(doc, s.items);
  return out;
}

function jsonSchemaOf(content: unknown): unknown {
  return ((content as Json | undefined)?.['application/json'] as Json | undefined)?.schema;
}

describe('generated OpenAPI matches the hand-written description', async () => {
  const hand = buildOpenApi();
  const gen = await contractOpenApi();
  const served = await servedOpenApi();

  const all = restRoutes().map((r) => ({ key: `${r.method.toLowerCase()} ${r.path}`, r }));
  // Domains born on the contract have no hand-written description to match.
  const isNew = (name: string) => BORN_ON_CONTRACT.has(name.split('.')[0] ?? '');
  const ops = all.filter((o) => !isNew(o.r.name));
  const born = all.filter((o) => isNew(o.r.name));

  it('covers the routes the contract serves, and only those', () => {
    const genOps = Object.entries(gen.paths as Json).flatMap(([p, o]) =>
      Object.keys(o as Json).map((m) => `${m} ${p}`),
    );
    expect(genOps.sort()).toEqual(all.map((o) => o.key).sort());
  });

  it.each(born)('$key is new, and served', ({ r }) => {
    const m = r.method.toLowerCase();
    expect(((hand.paths as Json)[r.path] as Json | undefined)?.[m]).toBeUndefined();
    expect(((served.paths as Json)[r.path] as Json)[m]).toBe(
      ((gen.paths as Json)[r.path] as Json)[m],
    );
  });

  it.each(ops)('$key', ({ r }) => {
    const method = r.method.toLowerCase();
    const h = ((hand.paths as Json)[r.path] as Json | undefined)?.[method] as Json | undefined;
    const g = ((gen.paths as Json)[r.path] as Json)[method] as Json;
    expect(h, `hand-written openapi.ts has no ${method} ${r.path}`).toBeDefined();
    if (!h) return;

    // A path item's own `parameters` apply to each of its operations, which may
    // repeat one to override it.
    const params = (item: Json, o: Json) => {
      const byName = new Map<string, string>();
      for (const p of [
        ...((item.parameters as Json[] | undefined) ?? []),
        ...((o.parameters as Json[] | undefined) ?? []),
      ]) {
        const id = `${String(p.in)}:${String(p.name)}`;
        byName.set(id, `${id}:${String(p.required === true)}`);
      }
      return [...byName.values()].sort();
    };
    expect(params((gen.paths as Json)[r.path] as Json, g)).toEqual(
      params((hand.paths as Json)[r.path] as Json, h),
    );

    const body = (doc: Json, o: Json) => {
      const rb = o.requestBody as Json | undefined;
      return rb ? { required: rb.required, schema: shape(doc, jsonSchemaOf(rb.content)) } : null;
    };
    expect(body(gen, g)).toEqual(body(hand, h));

    const responses = (o: Json) => o.responses as Record<string, Json>;
    const success = (o: Json) => Object.keys(responses(o)).filter((s) => Number(s) < 400);
    expect(success(g)).toEqual(success(h));
    const status = success(h)[0] ?? '';
    const hs = jsonSchemaOf(responses(h)[status]?.content);
    // A hand-written `{ description }`-only success left the body undocumented.
    if (hs)
      expect(shape(gen, jsonSchemaOf(responses(g)[status]?.content))).toEqual(shape(hand, hs));

    const errors = (o: Json) =>
      Object.keys(responses(o))
        .filter((s) => Number(s) >= 400)
        .sort();
    const extra = DOCUMENTED_NOW[`${method} ${r.path}`] ?? [];
    expect(errors(g)).toEqual([...errors(h), ...extra].sort());
    for (const s of errors(g)) {
      expect(jsonSchemaOf(responses(g)[s]?.content)).toEqual({
        $ref: '#/components/schemas/Error',
      });
    }

    expect(g.security).toEqual(h.security);
    expect(g.tags).toEqual(h.tags);
  });

  it('serves the generated operations in place of the hand-written ones', () => {
    for (const { r } of ops) {
      const m = r.method.toLowerCase();
      expect(((served.paths as Json)[r.path] as Json)[m]).toBe(
        ((gen.paths as Json)[r.path] as Json)[m],
      );
    }
    expect(Object.keys(served.paths as Json).sort()).toEqual(
      [...new Set([...Object.keys(hand.paths as Json), ...born.map((o) => o.r.path)])].sort(),
    );
  });

  it('lists every envelope code in the served Error schema', () => {
    const error = ((served.components as Json).schemas as Json).Error as Json;
    const code = (((error.properties as Json).error as Json).properties as Json).code as Json;
    expect(code.enum).toEqual(Object.keys(API_ERROR_STATUS));
  });
});
