// The generated OpenAPI document against the last hand-written one, frozen in
// fixtures/openapi-hand-written.json when its source was deleted: the wire the
// API had before the contract. Wording may differ; the wire may not: same paths
// and methods, same request and success shapes, same success status, the same
// error statuses or more, and the same public operations. A route added since
// is not in it: list it in ADDED_SINCE.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_ERROR_STATUS } from '@agentbox/hub-api';
import { contractOpenApi, PLAIN_OPERATIONS, restRoutes, servedOpenApi } from '../lib/orpc-openapi';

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
  // A computer another person holds (multi-user Phase 2).
  'post /devices/approve': ['409'],
  'get /activity': ['401'],
  // A listing prefix naming another person's slot (multi-user Phase 5).
  'get /custody': ['403'],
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
  // An MCP project request answered as an approval (mcp Phase 4): its refusals.
  'post /approvals/{id}/answer': ['403', '409'],
};

/** Contract domains that never had a hand-written route: nothing to compare against. */
const BORN_ON_CONTRACT = new Set(['iam', 'user', 'mcp', 'mcpClients']);

/** Operations (`get /x`) of the other domains that are newer than the frozen document. */
const ADDED_SINCE: readonly string[] = [
  // Cancel a create job (destroy of a box that is still creating).
  'post /jobs/{id}/cancel',
  // A box's agent refused its login at launch (credentials ls marks the account).
  'post /boxes/{id}/login-refused',
  'post /devices/{id}/confirm-owner',
  'get /folders',
  'get /projects/{id}',
  'post /projects/multi-repo',
  'post /projects/repo',
  'put /projects/{id}/repos',
  'get /projects/{id}/config',
  'put /projects/{id}/config',
  // Reassign and the attach check (multi-user).
  'post /boxes/{id}/assign',
  'get /boxes/{id}/assign',
  'post /boxes/{id}/attach',
  // A person's skill into the team library (multi-user Phase 8).
  'post /skills/{name}/team',
  'delete /skills/{name}/team',
  // A person's own box instructions.
  'get /settings/box-instructions',
  'put /settings/box-instructions',
  'post /boxes/{id}/instructions/apply',
  // A vz box's native window on the hub's Mac (apple-vz plan Phase 4).
  'post /boxes/{id}/display',
  // A box's library MCP servers and their sync (mcp-servers plan Phase 5).
  'get /boxes/{id}/mcp',
  'post /boxes/{id}/mcp/sync',
  // A usage share's card as a PNG, for the Share dialog's Copy image.
  'post /usage/share/image',
  // The one-time star and benchmark prompts under the topbar.
  'get /prompts',
  'post /prompts/answer',
];

/** Optional payload fields newer than the frozen document, by its schema. */
const PR_SHAPE: Json = {
  type: 'object',
  properties: {
    repo: { type: 'string' },
    number: { type: 'number' },
    url: { type: 'string' },
    state: { type: 'string', enum: ['open', 'ready', 'merged', 'closed'] },
  },
  required: ['number', 'repo', 'state'],
};

const FIELDS_ADDED_SINCE: Record<string, Json> = {
  Box: {
    projectName: { type: 'string' },
    // vz-macos and vz-omarchy boxes (apple-vz plan Phase 4).
    nativeScreen: { type: 'boolean' },
    // Web/VNC are SSH forwards, resolved on the client's machine (hetzner, DO).
    sshForwardLinks: { type: 'boolean' },
    // The PC hub runs the box itself (local-hub-exception plan Phase 1).
    hostedHere: { type: 'boolean' },
    // The create-time skip-permissions choice per agent (antigravity Phase 3).
    skipPermissions: {
      type: 'object',
      propertyNames: { type: 'string' },
      additionalProperties: { type: 'boolean' },
    },
    // The create-time Remote Control choice per agent (antigravity Phase 5).
    remoteControl: {
      type: 'object',
      propertyNames: { type: 'string' },
      additionalProperties: { type: 'boolean' },
    },
    // A running vz box's memory (vz-memory-plan Phase 1).
    memory: {
      type: 'object',
      properties: {
        usedMiB: { type: 'number' },
        sizeMiB: { type: 'number' },
        // The guest's own use, from its resource samples.
        guestUsedMiB: { type: 'number' },
      },
      required: ['sizeMiB', 'usedMiB'],
    },
    // Multi-repo boxes (multi-repo-plan Phase 7): present only with 2+ repos.
    repos: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          repoKey: { type: 'string' },
          branch: { type: 'string' },
          primary: { type: 'boolean' },
          pr: PR_SHAPE,
        },
        required: ['branch', 'path'],
      },
    },
  },
  GitOpBody: { repo: { type: 'string' } },
};

/** Optional parameters newer than the frozen document, by operation. */
const PARAMS_ADDED_SINCE: Record<string, Json[]> = {
  'get /boxes/{id}/git': [{ in: 'query', name: 'repo' }],
  'get /boxes/{id}/branches': [{ in: 'query', name: 'repo' }],
  'get /workspaces/{id}/tasks': [{ in: 'query', name: 'assigneeUserId' }],
  'get /tasks': [{ in: 'query', name: 'assigneeUserId' }],
  // The box owner whose own skills join the team ones (multi-user Phase 8).
  // `kind=mcp` previews the MCP servers (mcp-servers plan Phase 5).
  'get /skill-bindings/resolve': [
    { in: 'query', name: 'ownerUserId' },
    { in: 'query', name: 'kind' },
  ],
  // MCP server bindings share the skill bindings routes (mcp-servers plan Phase 1).
  'get /skill-bindings': [{ in: 'query', name: 'kind' }],
  'put /skill-bindings': [{ in: 'query', name: 'kind' }],
  // One person's sessions, for their member page (multi-user Phase 11b).
  'get /history/sessions': [{ in: 'query', name: 'user' }],
  // The Gantt day the usage page picked, its lanes loaded on demand.
  'get /usage/stats': [{ in: 'query', name: 'day' }],
};

/**
 * Optional fields newer than the frozen document whose shape is the generated
 * one (copied from it): the multi-repo project fields.
 */
const GENERATED_FIELDS_ADDED_SINCE: Record<string, string[]> = {
  Project: ['kind', 'repos', 'hosts'],
  WorkspaceProject: ['projectId'],
  // multi-repo Phase 6: several repos in one create.
  // Phase 6b: a folder of clones' top agentbox.yaml.
  // Owners (multi-user): the member a box is for.
  CreateBox: ['repos', 'config', 'ownerUserId', 'ownerEmail', 'tasks'],
  // Owners (multi-user): whose it is, who asked, what the caller may do, and a
  // reassign that did not finish.
  Box: [
    'owner',
    'createdBy',
    'triggeredBy',
    'access',
    'loginMismatch',
    'assignIncomplete',
    // The box's library MCP servers (mcp-servers plan Phase 1).
    'mcpServers',
  ],
  Job: ['owner', 'createdBy', 'triggeredBy'],
  JobListItem: ['owner', 'createdBy', 'triggeredBy'],
  Manager: ['owner', 'createdBy', 'access'],
  // Approvals come to the box's owner first (multi-user Phase 4).
  // And where an open-link may open, plus its login callback (box-links plan).
  Approval: ['owner', 'mine', 'targets', 'preferredTarget', 'callback'],
  // A device's owner (multi-user Phase 2).
  Device: ['user', 'ownerUnconfirmed'],
  // Whose list a task is on, and who added it (multi-user Phase 9).
  WorkTask: ['assigneeUserId', 'assignee', 'authorUserId', 'author'],
  // A person's own skill, and their request to share it (multi-user Phase 8).
  SkillSummary: ['owner', 'teamRequest'],
};

/**
 * Optional fields newer than the frozen document in a success response's inline
 * schema: `[method path, json path to its properties, fields]`.
 */
const RESPONSE_FIELDS_ADDED_SINCE: [string, string[], string[], string[]?][] = [
  // The signed-in person behind a task change on the timeline, and their name.
  [
    'get /workspaces/{id}/timeline',
    ['properties', 'items', 'items', 'properties'],
    ['actorUserId', 'author'],
  ],
  ['post /managers/{id}/notes', ['properties'], ['actorUserId']],
  // The keys an MCP project request approved here still needs (mcp Phase 4).
  ['post /approvals/{id}/answer', ['properties'], ['missingSecrets']],
  // `anyOf` in the generated document, `oneOf` in the hand-written one (the 4th entry).
  [
    'post /managers/{id}/message',
    ['properties', 'event', 'anyOf', '0', 'properties'],
    ['actorUserId'],
    ['properties', 'event', 'oneOf', '0', 'properties'],
  ],
  // Whose subscription it is, and a person's own default login (multi-user Phase 6).
  [
    'get /accounts',
    ['properties', 'accounts', 'items', 'properties'],
    ['owner', 'name', 'personalDefault'],
  ],
  // The signed-in person behind an activity row.
  // And a reassign's previous and new owner.
  [
    'get /activity',
    ['properties', 'events', 'items', 'properties'],
    ['actorUserId', 'fromUserId', 'toUserId'],
  ],
  // The person a session ran for, and who wrote a memory version (multi-user Phase 8).
  ['get /history/sessions', ['properties', 'sessions', 'items', 'properties'], ['user']],
  ['get /history/sessions/{ref}', ['properties', 'session', 'properties'], ['user']],
  [
    'get /history/memory',
    ['properties', 'files', 'items', 'properties', 'origin', 'properties'],
    ['user'],
  ],
  [
    'get /history/memory/versions',
    ['properties', 'versions', 'items', 'properties', 'origin', 'properties'],
    ['user'],
  ],
  [
    'get /history/memory/file',
    ['properties', 'file', 'properties', 'origin', 'properties'],
    ['user'],
  ],
  // Every day with work, for the usage page's day picker.
  ['get /usage/stats', ['properties'], ['ganttDays', 'cost']],
];

/** Operations that gained an optional body since the frozen document (it had none). */
const BODIES_ADDED_SINCE: readonly string[] = [
  // `credentials renew --box` (multi-user Phase 6).
  'post /accounts/{agent}/{id}/renew',
];

/** Same, for a request body's inline item schema: `[method path, json path to its properties, fields]`. */
const BODY_FIELDS_ADDED_SINCE: [string, string[], string[]][] = [
  ['post /workspaces', ['properties', 'projects', 'items', 'properties'], ['repos']],
  ['post /managers/detect', ['properties', 'projects', 'items', 'properties'], ['repos']],
  ['post /workspaces/{id}/tasks', ['properties'], ['assigneeUserId', 'assigneeEmail']],
  ['post /workspaces/{id}/tasks/{taskId}', ['properties'], ['assigneeUserId', 'assigneeEmail']],
  // An admin adding an account for another member (multi-user Phase 6).
  ['post /accounts', ['properties'], ['ownerUserId']],
  // Open an open-link in the box's own browser (box-links plan).
  ['post /approvals/{id}/answer', ['properties'], ['openIn']],
];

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
  const hand = JSON.parse(
    readFileSync(new URL('./fixtures/openapi-hand-written.json', import.meta.url), 'utf8'),
  ) as Json;
  const handSchemas = (hand.components as Json).schemas as Record<string, Json>;
  for (const [name, fields] of Object.entries(FIELDS_ADDED_SINCE)) {
    Object.assign(handSchemas[name]!.properties as Json, fields);
  }
  const gen = await contractOpenApi();
  const served = await servedOpenApi();
  const genSchemas = (gen.components as Json).schemas as Record<string, Json>;
  // Components the copied fields reference (`ProjectRepo`) are new as well.
  for (const [name, schema] of Object.entries(genSchemas)) handSchemas[name] ??= schema;
  for (const [name, fields] of Object.entries(GENERATED_FIELDS_ADDED_SINCE)) {
    const from = genSchemas[name]!.properties as Json;
    for (const f of fields) (handSchemas[name]!.properties as Json)[f] = from[f];
  }
  const bodyAt = (doc: Json, key: string, at: string[]): Json => {
    const [method, path] = key.split(' ') as [string, string];
    let cur = jsonSchemaOf(
      (((doc.paths as Json)[path] as Json)[method] as Json & { requestBody: Json }).requestBody
        .content,
    ) as Json;
    for (const k of at) cur = cur[k] as Json;
    return cur;
  };
  for (const [key, at, fields] of BODY_FIELDS_ADDED_SINCE) {
    const from = bodyAt(gen, key, at);
    const to = bodyAt(hand, key, at);
    for (const f of fields) to[f] = from[f];
  }
  const responseAt = (doc: Json, key: string, at: string[]): Json => {
    const [method, path] = key.split(' ') as [string, string];
    const responses = (((doc.paths as Json)[path] as Json)[method] as Json).responses as Json;
    const ok = Object.keys(responses).find((st) => Number(st) < 400)!;
    let cur = deref(doc, jsonSchemaOf((responses[ok] as Json).content)) as Json;
    for (const k of at) cur = deref(doc, cur[k]) as Json;
    return cur;
  };
  for (const [key, at, fields, handAt] of RESPONSE_FIELDS_ADDED_SINCE) {
    const from = responseAt(gen, key, at);
    const to = responseAt(hand, key, handAt ?? at);
    for (const f of fields) to[f] = from[f];
  }

  const all = restRoutes().map((r) => ({ key: `${r.method.toLowerCase()} ${r.path}`, r }));
  // Domains born on the contract have no hand-written description to match.
  const isNew = (name: string) => BORN_ON_CONTRACT.has(name.split('.')[0] ?? '');
  const isBorn = (o: (typeof all)[number]) => isNew(o.r.name) || ADDED_SINCE.includes(o.key);
  const ops = all.filter((o) => !isBorn(o));
  const born = all.filter(isBorn);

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
      params((hand.paths as Json)[r.path] as Json, {
        ...h,
        parameters: [
          ...((h.parameters as Json[] | undefined) ?? []),
          ...(PARAMS_ADDED_SINCE[`${method} ${r.path}`] ?? []),
        ],
      }),
    );

    const body = (doc: Json, o: Json) => {
      const rb = o.requestBody as Json | undefined;
      return rb ? { required: rb.required, schema: shape(doc, jsonSchemaOf(rb.content)) } : null;
    };
    // An optional body newer than the frozen document, on an operation that had none.
    if (BODIES_ADDED_SINCE.includes(`${method} ${r.path}`)) {
      expect(body(hand, h)).toBeNull();
      expect((body(gen, g) as { required?: boolean } | null)?.required).toBe(false);
    } else {
      expect(body(gen, g)).toEqual(body(hand, h));
    }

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

  it('serves the generated operations and the plain ones, and nothing else', () => {
    const operations = (paths: Json) =>
      Object.entries(paths).flatMap(([p, o]) =>
        Object.keys(o as Json)
          .filter((m) => m !== 'parameters')
          .map((m) => `${m} ${p}`),
      );
    const plain = PLAIN_OPERATIONS.flatMap((d) => operations(d.paths));
    expect(operations(served.paths as Json).sort()).toEqual(
      [...all.map((o) => o.key), ...plain].sort(),
    );
    for (const p of PLAIN_OPERATIONS) {
      for (const [path, item] of Object.entries(p.paths)) {
        expect((served.paths as Json)[path], path).toMatchObject(item);
      }
    }
    expect(operations(served.paths as Json).sort()).toEqual(
      [...operations(hand.paths as Json), ...born.map((o) => o.key)].sort(),
    );
  });

  it('resolves every $ref', () => {
    const names = new Set(Object.keys((served.components as Json).schemas as Json));
    const refs = JSON.stringify(served).match(/#\/components\/schemas\/\w+/g) ?? [];
    for (const ref of refs) expect(names, ref).toContain(ref.split('/').pop());
  });

  it('lists every envelope code in the served Error schema', () => {
    const error = ((served.components as Json).schemas as Json).Error as Json;
    const code = (((error.properties as Json).error as Json).properties as Json).code as Json;
    expect(code.enum).toEqual(Object.keys(API_ERROR_STATUS));
  });
});
