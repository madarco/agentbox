// The workspaces, managers and tasks outputs are `asReturned()`: served
// untouched, documented by a zod schema nothing runs at request time. This holds the
// documentation to the wire: every success body the golden test recorded must
// parse against the schema its procedure documents.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ContractProcedure } from '@orpc/contract';
import { contractRoutes, hubApiContract } from '@agentbox/hub-api';

interface Recorded {
  call: string;
  status: number;
  body: unknown;
}

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'workspaces-routes.golden.json',
);

const routes = contractRoutes(hubApiContract)
  .filter((r) => /^\/(workspaces|managers|tasks)\b/.test(r.path))
  .map((r) => ({
    ...r,
    // Static segments before `{param}` ones, as Next matches them.
    re: new RegExp(`^${r.path.replace(/\{\w+\}/g, '[^/]+')}$`),
    weight: (r.path.match(/\{/g) ?? []).length,
  }))
  .sort((a, b) => a.weight - b.weight);

function procedureOf(name: string): ContractProcedure<never, never, never, never> {
  let node: unknown = hubApiContract;
  for (const k of name.split('.')) node = (node as Record<string, unknown>)[k];
  return node as ContractProcedure<never, never, never, never>;
}

// The fixture normalized machine ids and other UUIDs to placeholders.
const UUID_PLACEHOLDER = /^<(machineId|otherMachine|S\d|uuid#\d+)>$/;
function withUuids(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withUuids);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withUuids(x)]));
  }
  return typeof v === 'string' && UUID_PLACEHOLDER.test(v)
    ? '11111111-2222-4333-8444-555555555555'
    : v;
}

const recorded = (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Recorded[]).filter(
  (r) => r.status < 400,
);

describe('workspaces wire outputs match their documented schemas', () => {
  it.each(recorded.map((r) => [r.call, r] as const))('%s', (_call, r) => {
    const [, method, rawPath] = /: (\w+) (\S+)$/.exec(r.call)!;
    const path = rawPath!.split('?')[0]!;
    const route = routes.find((x) => x.method === method && x.re.test(path));
    expect(route, `no contract route for ${method} ${path}`).toBeDefined();
    const def = procedureOf(route!.name)['~orpc'] as {
      outputSchema?: unknown;
      route: { outputStructure?: string };
    };
    // `asReturned` only replaces `~standard`; zod's own parse still checks the shape.
    const schema = def.outputSchema as {
      safeParse(v: unknown): { success: boolean; error?: { issues: unknown[] } };
    };
    const body = withUuids(r.body);
    const value = def.route.outputStructure === 'detailed' ? { status: r.status, body } : body;
    const parsed = schema.safeParse(value);
    expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
  });
});
