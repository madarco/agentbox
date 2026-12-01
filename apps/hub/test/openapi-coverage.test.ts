import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildOpenApi } from '../app/(dashboard)/api/v1/lib/openapi';
import { servedOpenApi } from '../lib/orpc-openapi';

// The OpenAPI document is hand-authored (no zod/codegen convention in this repo),
// so it drifts silently when a route lands without a matching entry. This test is
// the "verification checklist asserts every route appears here" the openapi.ts
// header promises: it diffs the actual App-Router route files against the paths
// the document declares. Fails loudly on a new route that forgot its docs.

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_DIR = join(HERE, '..', 'app');
// Each route group (`(dashboard)`, and a domain module like `(devices)`) holds
// its own slice of the /api/v1 tree; Next merges them into one URL space.
const V1_DIRS = readdirSync(APP_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\(.+\)$/.test(e.name))
  .map((e) => join(APP_DIR, e.name, 'api', 'v1'))
  .filter((d) => existsSync(d));

// These two routes SERVE the API description itself — the spec JSON and the
// Scalar docs page — rather than being documented API endpoints.
const SELF_DESCRIBING = new Set(['/openapi.json', '/docs']);
// Owner-only (docs/bench-lab-plan.md): the lab routes answer 404 unless
// AGENTBOX_BENCH_LAB=1, and are kept out of the published API on purpose.
const OWNER_ONLY = (p: string): boolean => p.startsWith('/bench/lab/');

// dir segment -> OpenAPI path segment. `[id]`/`[action]` -> `{id}`/`{action}`;
// a catch-all `[...path]` -> `{path}`.
function segToPath(seg: string): string {
  const catchAll = seg.match(/^\[\.\.\.(.+)\]$/);
  if (catchAll) return `{${catchAll[1]}}`;
  const dynamic = seg.match(/^\[(.+)\]$/);
  if (dynamic) return `{${dynamic[1]}}`;
  return seg;
}

// Walk the route tree, collecting the API path for every `route.ts`.
function collectRoutePaths(dir: string, root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      out.push(...collectRoutePaths(join(dir, entry.name), root));
    } else if (entry.name === 'route.ts') {
      const rel = relative(root, dir);
      const apiPath = rel === '' ? '/' : '/' + rel.split('/').map(segToPath).join('/');
      out.push(apiPath);
    }
  }
  return out;
}

describe('OpenAPI route coverage', () => {
  it('documents every /api/v1 route (except the self-describing spec/docs pages)', async () => {
    const spec = await servedOpenApi();
    const documented = new Set(Object.keys(spec.paths as Record<string, unknown>));
    const routes = V1_DIRS.flatMap((d) => collectRoutePaths(d, d)).filter(
      (p) => !SELF_DESCRIBING.has(p) && !OWNER_ONLY(p),
    );

    const missing = routes.filter((p) => !documented.has(p)).sort();
    expect(missing, `undocumented routes in openapi.ts:\n${missing.join('\n')}`).toEqual([]);
  });

  it('has no documented path that no longer has a route file', async () => {
    const spec = await servedOpenApi();
    const documented = Object.keys(spec.paths as Record<string, unknown>);
    const routes = new Set(V1_DIRS.flatMap((d) => collectRoutePaths(d, d)));

    const stale = documented.filter((p) => !routes.has(p)).sort();
    expect(stale, `documented paths with no route file:\n${stale.join('\n')}`).toEqual([]);
  });
});

describe('OpenAPI documents the location fields', () => {
  type Obj = Record<string, unknown>;
  const at = (o: unknown, ...keys: string[]): Obj =>
    keys.reduce<Obj>((acc, k) => (acc?.[k] ?? {}) as Obj, o as Obj);

  it('size-check body names every key parseSizeCheck reads', () => {
    const body = at(
      buildOpenApi(),
      'paths',
      '/providers/{id}/size-check',
      'post',
      'requestBody',
      'content',
      'application/json',
      'schema',
      'properties',
    );
    expect(Object.keys(body).sort()).toEqual(['agent', 'location', 'projectId', 'size']);
  });

  it('the create body opts carry size, location and locationPinned', () => {
    const opts = at(
      buildOpenApi(),
      'components',
      'schemas',
      'CreateBox',
      'properties',
      'opts',
      'properties',
    );
    for (const k of ['size', 'location', 'locationPinned']) expect(opts, k).toHaveProperty(k);
  });
});
