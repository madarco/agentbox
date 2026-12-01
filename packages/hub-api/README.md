# @agentbox/hub-api

The hub's API contract: zod 4 schemas and oRPC routes. The hub serves it twice,
as REST at `/api/v1` (the URLs, statuses and error envelope old CLIs, the tray
and the IDE call) and as RPC at `/api/rpc` (the hub's own pages). The CLI and
the pages call it through typed clients built from it.

This package imports `zod` and `@orpc/contract` only. No `@agentbox/*`, no
server code: it ends up in the CLI bundle, the hub's Next bundle and the
browser.

## Layout

```
packages/hub-api/src/
  base.ts        hubContract (oc with HubApiMeta), NO_SECURITY
  errors.ts      the envelope: API_ERROR_STATUS, apiError, apiErrors, toApiError, fromApiErrorBody
  routes.ts      contractRoutes(): every procedure with its REST and RPC path
  as-returned.ts asReturned(): a schema that documents without reshaping
  <domain>.ts    <domain>Contract + the domain's schemas
  index.ts       hubApiContract = { <domain>: <domain>Contract, ... }

apps/hub/
  lib/orpc.ts             context (actor, organizationId, teamId, role, tenant, adminToken, headers),
                          `hub` (the implementer), member/admin/ownerProcedure, requireRole
  lib/request-scope.ts    the scope headers, requireOrg(req) for plain route handlers
  lib/access-policy.ts    the method/path role table proxy.ts enforces
  lib/orpc-router.ts      hubRouter = hub.router({ <domain>: <domain>Router })
  lib/orpc-handlers.ts    restRoute(path) for route.ts files, handleRpc for /api/rpc
  lib/orpc-openapi.ts     generated OpenAPI, merged over openapi.ts in /api/v1/openapi.json
  lib/orpc-client.ts      hubRpc, the pages' typed client
  lib/api-surface.ts      which paths proxy.ts gates as API, and the public ones
  app/api/rpc/[[...rest]]/route.ts
  app/(<domain>)/lib/procedures.ts            the handlers
  app/(<domain>)/api/v1/<domain>/.../route.ts one thin file per REST path
  app/(<domain>)/components/                  the domain's pages and components

apps/cli/src/control-plane/hub-contract-client.ts   hubApiClient + hubCall
```

Devices is the worked example: `src/devices.ts`, `apps/hub/app/(devices)/`.
System (`src/system.ts`, `apps/hub/app/(system)/`) shows nested routers, the
`detailed` input structure and pass-through outputs.

## Scope

Every request the gate (`apps/hub/proxy.ts`) lets through carries an
organization, a team and a role, resolved per actor and stamped next to
`x-agentbox-actor`:

| Header                    | Value                                        |
| ------------------------- | -------------------------------------------- |
| `x-agentbox-organization` | the organization id (`org_default` today)    |
| `x-agentbox-team`         | the active team id, absent when there is none |
| `x-agentbox-role`         | `owner`, `admin` or `member`                 |

The gate deletes client copies of all three (and server.ts deletes them on the
paths the gate does not cover), so code may trust them. Never read them
directly: use the helpers below.

Who gets what:

| Actor            | Organization and team                       | Role                      |
| ---------------- | ------------------------------------------- | ------------------------- |
| browser session  | its active organization, read on every request from the member tables (`/api/auth/hub-scope`), never the cookie cache | its membership role |
| device token     | stored on the device row when it was approved (the approver's); existing rows: the default | `admin` |
| API key          | the default organization                    | `owner`                   |
| hub token, auth off | the default organization                 | `owner`                   |

A session with no membership is refused `403` on every gated path. The
box/relay surfaces (`/remote`, `/rpc`, `/bridge`, box tokens) do no lookup and
act as the default organization.

**Access is enforced centrally.** `apps/hub/lib/access-policy.ts` decides
the least role of every request in proxy.ts: a read (`GET`, `HEAD`) needs a
member, any write an admin, and `ACCESS_EXCEPTIONS` lists what differs (owner
only, admin-only reads, member writes), each with a reason. `/api/rpc/<proc>`
is decided as its REST twin. `test/access-policy.test.ts` keeps every
route.ts decided, and records the whole table in
`apps/hub/test/fixtures/access-policy.txt`: a new route, or a changed rule,
changes that file in review. Regenerate it with
`UPDATE_GOLDEN=1 pnpm --filter @agentbox/hub exec vitest run test/access-policy.test.ts`.

### Recipe for a domain

- **Procedures.** Read the scope from the context: `context.organizationId`,
  `context.teamId`, `context.role`, `context.actor`, and `context.tenant`
  (`{ organizationId, teamId }`) for a store that takes a `TenantScope`
  (`@agentbox/core`). Build on `memberProcedure` (reads), `adminProcedure`
  (writes) or `ownerProcedure` from `lib/orpc.ts`:
  `adminProcedure.boxes.stop.use(withBackend).handler(...)`. These run first; when
  an earlier gate must answer first (a 503 before a 403, as the golden test
  records), chain `.use(requireRole('admin'))` after it instead.
- **Plain route handlers** (streams, byte downloads): `const scope = requireOrg(req)`
  from `lib/request-scope.ts` gives `{ actor, organizationId, teamId, role }`.
- **Writes** stamp `organization_id` / `team_id` from the scope. **Reads** filter
  by `organizationId`. The hub's own machinery (queue claims, sweeps, boot
  hydration) uses `ALL_ORGANIZATIONS`, never a request.
- **A payload that carries a credential** (a URL with a password or token in
  it): strip it below admin where the data leaves the hub, as
  `lib/box-redaction.ts` does for `vncUrl`, `previewUrls` and the userinfo of
  every repo URL (`originUrl`, `repoUrl`), REST and RPC alike. Admin, owner and the non-user actors keep today's bytes.
- **HEAD** follows the GET rule of the same path (Next runs the GET handler).
- **A route whose rule is not the method's** (a read-only POST, a secret behind a
  GET, an owner-only write): add it to `ACCESS_EXCEPTIONS` with its reason, and
  regenerate the fixture.
- **Role checks beyond the table** (an actor rule, like "a device may revoke only
  itself"): a function on `lib/permissions.ts` taking the `Caller`
  (`{ actor, role }`), as `canApproveDevices` and `canManageDevice` do.
- **Tests** that call a handler directly stamp what the gate would:
  `x-agentbox-actor`, `x-agentbox-organization`, `x-agentbox-role`. Without
  them a session falls back to `member` and other actors to their role above.

## Converting a domain

1. **Record the wire first.** Before touching a route, write a golden test that
   calls each route handler and records status and body for every success and
   error path, then commit it on its own. Copy `apps/hub/test/devices-routes-golden.test.ts`
   and `test/_devices-dispatch.ts`; normalize random values (tokens, ids)
   to placeholders. Generate with `UPDATE_GOLDEN=1`, never again after.
   Cover: no backend (503), each forbidden actor, a missing, wrong-typed,
   non-object and unparseable body, not found, and the success path.

2. **Write `src/<domain>.ts`.** One `hubContract.route({...})` per route:
   - `method` and `path` exactly as today, relative to `/api/v1`, params as
     `{id}`. Input stays `compact`: path params and body keys share one object.
   - `successStatus` when it is not 200 (`201` for a create).
   - `tags`, `summary`, `description`, `successDescription` copied from the
     route's entry in `apps/hub/app/(dashboard)/api/v1/lib/openapi.ts`.
   - `.errors(apiErrors(...))` with every code the route answers. This only
     documents statuses; a handler may throw any code.
   - `.meta({ access: 'public' })` and `spec: NO_SECURITY` on a route that
     needs no credentials, and add its two paths to `API_PUBLIC` in
     `apps/hub/lib/api-surface.ts` (a test keeps them equal).
   - Input schemas carry the old validator's messages:
     `z.string({ error: MSG }).min(1, MSG)` and `z.object({...}, { error: MSG })`.
     A validation failure answers `invalid_request` with the **first issue's
     message** and no details, which is how old clients read it.
   - A field the old route tolerated in any type (and ignored) must still be
     tolerated: `z.string().optional().catch(undefined)`.
   - Output schemas list every key the route returns. Output is validated and
     zod strips unknown keys, so a missing key silently disappears from the wire.
   - Shared shapes that the hand-written document names (`Device`) go in
     `commonSchemas` in `lib/orpc-openapi.ts`, so `$ref`s keep their names.

   Add the domain to `hubApiContract` in `src/index.ts` and export its schemas.

3. **Write `app/(<domain>)/lib/procedures.ts`.** Build on `hub.<domain>.<proc>`:
   - Gates are middlewares: `.use(withBackend).use(ownerOnly(...))`. They run
     **before** input validation (`initialInputValidationIndex: Infinity` in
     `lib/orpc.ts`), so the order of the old route (503, then 403, then 400) holds.
     A middleware therefore sees the **raw** input; read it defensively.
   - Throw `apiError(code, message, details?)` for every refusal. Never return a
     `Response`, never call `fail()`.
   - Read the caller from `context.actor` / `context.role` / `context.adminToken`,
     never from headers. Use `context.tenant` for anything organization-scoped
     (see Scope above).

   Add the router to `lib/orpc-router.ts`.

4. **Replace the route files.** Delete `app/(dashboard)/api/v1/<domain>/`, and
   create one `route.ts` per path under `app/(<domain>)/api/v1/<domain>/`:

   ```ts
   import { restRoute } from '@/lib/orpc-handlers';

   export const runtime = 'nodejs';
   export const dynamic = 'force-dynamic';

   const handler = restRoute('/devices/{id}/revoke');
   export const POST = handler;
   ```

   Export only the methods the path serves, so Next still answers 405 for the
   others. Keep the file per path (not one catch-all): `openapi-coverage.test.ts`
   walks route files, and static segments (`/devices/pending`) must keep
   beating dynamic ones (`/devices/{id}`).

5. **Point the golden test at the new files** (only the dispatcher's imports
   change) and run it. It must pass without touching the fixture.

6. **OpenAPI.** `test/hub-api-openapi.test.ts` compares every converted route's
   generated operation with the hand-written one: parameters, request body,
   success status and shape, error statuses, security and tags. If it reports
   an error status the old document forgot, list it in `DOCUMENTED_NOW` there.
   Leave the hand-written section in `openapi.ts` until Phase 4 ends: it is the
   reference the test compares against, and `servedOpenApi()` replaces it in
   the served document.

7. **Clients.** Move the domain's pages into `app/(<domain>)/components/` and
   leave a one-line `page.tsx` re-export where the URL lives (so the page keeps
   the dashboard layout). Replace `fetch('/api/v1/...')` with
   `hubRpc.<domain>.<proc>(input)`; errors are `ORPCError` with the envelope's
   `code`, `status` and `message`. In the CLI use
   `hubCall(hubApiClient(url, { token, adminToken }).<domain>.<proc>(input))`
   and branch on `ok`, `status`, `code`.

8. **Gates.** `pnpm --filter @agentbox/hub-api build` (the hub and CLI read its
   `dist`), hub `typecheck`, `lint`, `test`, `build:standalone`, and an old
   CLI build against the new hub.

## Gotchas

- **Rebuild this package after every edit.** The hub, its tests and the CLI
  resolve `@agentbox/hub-api` through `dist/`. A stale `dist` makes a test pass
  or fail against the old contract. `pnpm --filter @agentbox/hub-api dev` watches.
- **oRPC rejects an unparseable body before any middleware** with a generic
  "Malformed request". `restRoute` reads the body as JSON whatever its content
  type and drops it when unparseable, which is what the hand-written
  `jsonBody()` did, so the schema's own message answers instead.
- **A body that is not a JSON object disappears.** Compact input merges path
  params and body keys, so a `[]`, `null`, `"y"` or `5` body reaches the schema
  as `{ id }` and answers the first missing field's message, not "body must be
  a JSON object". An old route that refused those with that message checks
  `context.nonObjectJsonBody` (REST only) in a middleware after its 503 gate,
  next to `invalidJsonBody`; see `jsonObjectBody` in
  `app/(approvals)/lib/procedures.ts`.
- **A repeated query key arrives as an array.** `?type=a&type=b` is
  `['a', 'b']`, which a `z.string()` refuses; `URLSearchParams.get` took the
  first. Keep that with `z.preprocess((v) => (Array.isArray(v) ? v[0] : v), ...)`.
- **Route files are bound to their contract path.** `restRoute(path)` fills the
  path from Next's `ctx.params`, not from the request URL. Next already matched
  the file. This also keeps tests that call a handler with a made-up URL working.
- **Errors on `/api/rpc` use oRPC's RPC body**, not the envelope, because
  `RPCLink` must decode them. Code, status and message are the same as on REST.
- **Unknown codes.** Anything that is not an `ApiErrorCode` (oRPC's own
  `BAD_REQUEST`, `NOT_FOUND`, an uncaught throw) is mapped by `toApiError`. An
  uncaught throw is logged and answers `500 internal` without its message.
- **`z.iso.datetime()` for timestamps** keeps `format: date-time` in the
  generated document; nullable fields come out as `anyOf [..., null]` where the
  hand-written one used `type: [..., 'null']`. The comparison test treats both
  the same.
- **`access: 'private'`** keeps a procedure out of the generated document, but
  `restRoute` would still serve it if a route file pointed at it. Give a private
  procedure no route file.
- **Proxy.** `/api/rpc` is the API surface in `lib/api-surface.ts`: JSON 401,
  Bearer and device tokens accepted, CSRF on cookie writes. Nothing else to do
  per domain except public paths.
- **Response headers on errors** (`Retry-After`): set `context.resHeaders`
  (oRPC's `ResponseHeadersPlugin`, on both handlers) before throwing.
- **Two success statuses on one route** (a run answers 202, its dry-run plan
  200): `outputStructure: 'detailed'` and return `{ status, body }`. The RPC
  client then gets the same `{ status, body }`.
- **Owner-only routes kept out of the document** (the bench lab):
  `.meta({ unlisted: true })`. Served over REST and RPC, left out of the
  generated document and of `restRoutes()`.
- **A query parameter the document must not list** (the lab-only `source` of
  `/perf/ranking`): a `z.looseObject` input keeps it in the input without a
  property in the schema.
- **A bare `{ type: 'object' }` response** in the hand-written document: a
  `z.record(z.string(), z.any())` output keeps every key, in its order, and
  compares equal. `z.any()` (not `unknown`) lets a service's interface fit it.
- **Nested objects the hand-written document left unrequired** get optional
  fields, or the comparison sees extra `required` keys. The comparison treats
  `nullable: true` and an absent `required` on a parameter as the hand-written
  document meant them.
- **Bundle.** The CLI inlines `@agentbox/hub-api` and `@orpc/*` (devDependencies,
  tsup bundles them). Do not add them to the CLI's `dependencies`.
- **A backend that validates `unknown` itself** (accounts): its messages and
  their order (an unknown agent before a bad kind, per-item refusals in a list)
  cannot be restated in a schema without drifting. Wrap the input in
  `asIs(schema)` (`src/accounts.ts`): the schema documents and types the wire,
  and a value it does not match reaches the handler unchanged for the backend
  to refuse. Outputs read from user-editable files (accounts.json) go through
  it too, so an unforeseen row answers as before instead of a 500.
- **`body is not valid JSON`.** `restRoute` drops an unparseable body, so a
  route that answered that message (the hand-written `readJson()`) checks
  `context.invalidJsonBody` in a middleware after its 503 gate (projects:
  `rejectInvalidJson`). Only `restRoute` sets the flag; a client cannot. An empty body
  was `{}` to `readJson()` but is `undefined` to a schema.
- **A DELETE (or any non-GET) with query parameters** needs
  `inputStructure: 'detailed'`: a compact input is read from the query only on
  a GET, from the body otherwise. The input is then `{ params, query }`.
- **`z.literal(true)` has no `type`** in the generated schema (only `const`);
  use `z.boolean()` where the hand-written document says `type: boolean`.
- **Path-level `parameters`** in the hand-written document apply to each
  operation; the comparison test merges them.
- **Record the wire as text.** zod emits an object's keys in schema order, so
  an output schema must list them in the order the backend builds them. Compare
  the golden fixture as text (`JSON.stringify`), not with `toEqual`, or a
  reordered key passes (`apps/hub/test/skills-routes-golden.test.ts`).
- **`opaque<T>()` for an answer documented as `{type: object}`.** It passes the
  object through untouched (keys and order) and types it for clients, and the
  document still says `{type: object}`. Use a full schema only where the
  hand-written document lists properties, and then list every key the route
  sends (add the ones the document forgot to both).
- **`unchecked(schema)` when the old route's checks can't be a schema.** The
  document shows `schema`; the handler gets the raw value and runs the old code
  (a list it filtered before "needs names", a query error that must beat a body
  error). `.catch` is transparent to the OpenAPI converter.
- **A path param plus a non-object body.** oRPC's compact input then drops the
  body and passes the params alone, so a field's "missing" message must equal
  the route's "body must be ..." message (it usually is the same check). Where
  it is not, use `inputStructure: 'detailed'` (projects: restore, preflight).
- **Query and body on one non-GET route** (`PUT /skill-bindings?scope=`): compact
  input ignores the query there; use `inputStructure: 'detailed'` and read
  `input.query` / `input.body`.
- **Hand-written parameters.** The comparison test reads an operation's own
  `parameters`, not the path item's, and oRPC writes an optional query param
  without `required`. Give each converted operation its params, with
  `required: true` on path params only.
- **Moved backend files that `server.ts` imports** (directly or through
  `lib/hub-backend.ts`) keep relative imports: the custom server is bundled by
  esbuild outside Next.
- **Gates that need more than `context.adminToken`.** Custody's elevated read
  (skills' diff, SKILL.md, the machine gates) also accepts an enrolled device's
  token in the admin-token header and the server's loopback stamp. Those come
  from `context.headers` through the same helper the plain routes use
  (`app/(skills)/lib/http.ts`), so both paths decide alike.
- **Cross-field checks keep their order and messages** when the input is
  `z.preprocess(parse, schema)`: `parse` is the old validator (first message
  wins, value normalized), `schema` documents the wire (projects: `checked()`).
- **Outputs that keep unknown keys**: `z.looseObject`, typed as `z.ZodObject`
  so a backend interface without an index signature satisfies it (projects:
  `open()`). Known keys still come out in schema order.
- **Middleware short-circuit.** A route that answered before reading its input
  (`GET /checkouts` with no backend answers `[]`) uses the middleware's third
  argument: `(opts, input, output) => output(value)`.
- **`server-only`.** A procedure that reaches `lib/boxes/source.ts` imports it;
  vitest resolves it to `test/_server-only-shim.ts`.
- **Pass-through payloads: `asReturned(schema)`** (`src/as-returned.ts`). Unlike
  `asIs` or `lenient`, a value that matches is not rebuilt either: zod would
  put its keys in schema order and drop unlisted ones. For a payload the
  contract does not own (a provider row read from a control box, a descriptor
  another package builds, records whose key order varies row to row) wrap the
  top-level schema: the document and the client types follow the schema, the
  value goes out as the handler returned it, unvalidated. On an input it
  documents a body the backend parses (and words the errors for) itself. Only
  the top level is affected. `system.ts` and `workspaces.ts` use it for every output; `apps/hub/test/workspaces-wire.test.ts` holds such a schema to the wire by parsing every recorded success body against it.
- **A body that is absent, `null` or not an object on a path with params**
  reaches a compact input as the params alone, and a body key named like a
  param is overwritten. Where the route words those cases apart ("body must be
  valid JSON" vs "body must be a JSON object"), use `inputStructure: 'detailed'`
  (`{ params, query, body }`); the RPC client then passes `{ params, body }`.
- **The hand-written section may need completing.** It is the reference, but
  it forgot keys some routes always sent (`version` on `/health`, `deploy`'s
  fields on `/system`). Add them there rather than leave them out of the
  contract; write a `z.literal(true)` field there as `{ const: true }`.
- **Only files, no tables?** A domain whose state is files under
  `~/.agentbox` (system) has nothing to scope: files stay hub-wide.
- **Agent accept-lists from the registry** (workspaces): the contract cannot
  import the hub, so `setManagerAgents(fn)` lets the hub supply the list the
  schema and its message read at validation time.
- **`asIs` lives in `base.ts`** (`accounts.ts` still has its own copy). For a
  GET, wrap each query parameter rather than the whole input: a parameter sent
  twice arrives as an array, and the handler reads the first value the way
  `URLSearchParams.get` did (`queryParam` in `app/(history)/lib/procedures.ts`).
  A required parameter (`required: true` in the document) is `asIs(z.string())`:
  it still documents as required, and its absence reaches the handler's own check.
- **Two success statuses** (a preview answering 200, a post 201): use
  `outputStructure: 'detailed'` with a union of `{ status: z.literal(...), body }`.
  The RPC client gets the same `{ status, body }` back.
- **A response header** (`Retry-After` on a 429): a procedure sets none; wrap
  the route file's handler (`app/(usage)/lib/retry-after.ts`).
- **A byte cap read before the body is parsed** (`POST /history/chunks`,
  `POST /usage/contributions`) cannot be a procedure: `restRoute` parses first.
  Such a route stays a plain handler next to the converted ones and takes the
  organization from `contextFromRequest(req).tenant`.
- **The hand-written document was loose** about `required` and left out keys
  the routes always sent. Where the comparison test reports them, fix the
  hand-written entry to the real wire (the golden test says what that is)
  rather than loosening the schema.
