# Hub MCP access: box tools, and OAuth for MCP clients

Status: Phase 0 done (findings below), Phase 1 in review (`feat/mcp-box-tools`, PR #709),
Phase 2 built (`feat/mcp-oauth-clients`; where it differs from the design below is listed under
"Phase 2 as built"). Live backlog: [`hub-mcp-access-backlog.md`](./hub-mcp-access-backlog.md).

## Why

The hub's MCP server (`POST /api/mcp`, `agentbox mcp` over stdio, `agentbox-ctl mcp` in a box;
[`docs/agent-history-plan.md`](../agent-history-plan.md) Phase 6) serves read tools only:
`sessions_*`, `memory_*`, `skills_*`. Two things are missing:

1. **An agent cannot launch or drive boxes.** Claude Code, Codex or an OpenClaw bot connected
   to the hub can read history but cannot say "make a box for this repo and start it on this
   prompt". The REST API can; the MCP surface cannot.
2. **Only an enrolled PC can connect.** `/api/mcp` takes the same Bearer as `/api/v1`: the hub
   token, the deployer API key, or a device token from `agentbox hub login`. A client that is not
   on an enrolled PC (Claude Code on another machine, claude.ai or the desktop app's remote
   connectors, a bot) has no clean way in. The MCP authorization spec answers this with OAuth:
   `claude mcp add --transport http agentbox https://<hub>/api/mcp` opens a browser, the person
   signs in to the hub and approves the client, and the client acts as that person.

## What exists, and what this builds on

- **The MCP server** (`apps/hub/lib/mcp-server.ts`): one JSON-RPC handler, tool sets
  registered in `server.ts`, two scopes: `hub` (a `/api/mcp` caller) and `box` (the relay's
  `mcp.message`, limited to the box's repo). Stateless JSON replies, no SSE.
- **The gate** (`apps/hub/proxy.ts`): resolves a credential to an actor (`session`, `api-key`,
  `hub-token`, `device:<id>`, `open`) and stamps the organization, team, role and person as
  headers. `/api/mcp` needs a member (`lib/access-policy.ts`).
- **The contract** (`packages/hub-api`, oRPC): every `/api/v1` route is a procedure with a
  `HubRpcContext` (`lib/orpc.ts`: actor, role, userId, tenant, headers); role middleware
  (`memberProcedure`, `adminProcedure`, ...) and the per-route checks (tenant ownership of a
  box, owner stamping, redaction by role) live in the procedure.
- **Device tokens** (`app/(devices)/`, `lib/devices-sqlite.ts`): a per-person, revocable,
  hashed credential with a last-seen time, acting with its owner's current role, enrolled through
  a device-code flow (`agentbox hub login`). An OAuth grant is the same kind of thing.
- **The hub as an OAuth client** (`app/(mcp)/`, [`docs/mcp-servers-plan.md`](../mcp-servers-plan.md)):
  it already does discovery (protected-resource and authorization-server metadata), DCR and PKCE
  toward library servers. The metadata and PKCE helpers are reusable in reverse; the token store
  is not (it holds upstream tokens, we issue ours).
- **better-auth 1.7.27** (`lib/auth.ts`): sessions, organizations, passkeys, 2FA. It ships no
  `mcp` or `oidcProvider` plugin in this version; see Phase 0.

## Phase 0: what the real clients need (done, 2026-12-09)

A minimal authorization server + protected MCP resource (~100 lines of node, auto-approving
`/authorize`) was driven from this box by the real CLIs, the browser step done with `curl`
following the printed authorize URL to the client's loopback listener.

**Claude Code 2.1.332** (`claude mcp add --transport http poc http://localhost:8799/mcp`, then
`claude mcp login poc --no-browser` in a PTY):

- First request is a JSON-RPC `server/discover` probe (`protocolVersion` `2026-07-28` in
  `_meta`); a `401` with `WWW-Authenticate: Bearer resource_metadata="<url>"` starts auth. Our
  server answers `server/discover` with `-32601` today, which claude accepts and falls back to
  `initialize` (it asked for `2025-11-25`; we answer `2025-06-18`, accepted).
- Discovery: `GET /.well-known/oauth-protected-resource/mcp` (path-suffixed form, from the
  header), then `GET /.well-known/oauth-authorization-server` (root, no suffix since the issuer
  has no path). It never asked for `openid-configuration`.
- **DCR is required**: `POST /register` with `client_name: "Claude Code (<server name>)"`,
  `redirect_uris: ["http://localhost:<port>/callback"]`, `token_endpoint_auth_method: "none"`,
  `application_type: "native"`, and `scope` taken from `scopes_supported`. It keeps the client id
  and reuses it on the next login (same port, too).
- Authorize: `response_type=code`, PKCE `S256`, `state`, `scope`, and the RFC 8707 `resource`
  parameter (`resource=<hub>/api/mcp`); the token request carries `resource` too.
- **Refresh tokens are used**: after the access token was dropped server-side, the next session
  got a `401`, refreshed (`grant_type=refresh_token`, with `resource`), accepted a rotated refresh
  token, and the tool call went through without a person.
- **Revocation works as wanted**: with the refresh token gone too, the refresh failed with
  `invalid_grant` and claude reported the server as "Needs authentication"; `claude -p` told the
  user to re-authorize. No crash, no retry loop.
- A tool call ran end to end (`claude -p ... --allowedTools mcp__poc__whoami`). Claude also
  opens a `GET /mcp` (SSE) after `initialized`; our `405` is fine.

**Codex 0.175.0** (`codex mcp add poc --url ...`, `codex mcp login poc --no-browser`):

- Discovery probes with `GET /mcp` (no auth), then the same two metadata documents.
- **`codex mcp add` starts the OAuth flow itself** when it detects OAuth support, opening a
  browser. In a box (or over SSH) use `codex mcp add` and then `codex mcp login --no-browser`.
- DCR is required; `client_name: "Codex"`, redirect `http://127.0.0.1:<random port>/callback/<id>`.
  **It registers a new client on every add and login**, each with a different port. So the
  server must (a) accept any port on a loopback redirect (RFC 8252 §7.3), and (b) drop
  registered clients that never got a grant.
- Authorize and token as for claude (PKCE S256, `resource`). The tool call was not run: it
  needs an OpenAI login the PoC did not set up. The handshake is what matters here.

**better-auth.** 1.7.27 has no `mcp` / `oidcProvider` plugin (the `plugins/` dir lists
`device-authorization`, `generic-oauth`, `jwt`, `bearer`, ...). The successor,
`@better-auth/oauth-provider` (1.7.30), peers on `better-auth ^1.7.30`, so it means a
better-auth upgrade, plus its own client, token and consent tables, its own idea of who may
consent, and JWT access tokens by default. None of that knows our organizations, the role a
grant acts with, or the device-token store the gate already reads.

**Decision: a small own implementation.** The flow the two clients need is short (two metadata
documents, DCR, authorize with consent, token with PKCE + refresh rotation, revoke) and every
piece of policy in it is ours: who may approve, which role and organization the grant acts
with, what the page lists, how a revoke takes effect on the next call. Tokens are opaque,
hashed at rest, looked up by the gate like device tokens, so a revoke is immediate (a JWT would
live until it expired).

## Phase 1: box tools (PR 1, `feat/mcp-box-tools`)

A new tool set, `app/(boxes)/lib/mcp-boxes.ts`, registered beside history and skills:

| Tool                                               | Procedure                                     |
| -------------------------------------------------- | --------------------------------------------- |
| `boxes_list` (`project`, `state`, `limit`)         | `boxes.list`, then a compact row per box      |
| `box_get` (`box`)                                  | `boxes.get`                                   |
| `projects_list`                                    | `projects.list` (for `box_create`'s ids)      |
| `box_create` (`projectId`/`repoUrl`, `agent`, `provider`, `name`, `prompt`, `fromBranch`) | `boxes.create`; returns the job id |
| `job_get` (`jobId`)                                | `jobs.get`                                    |
| `box_start` / `box_stop` / `box_pause` / `box_resume` (`box`) | `boxes.action`                     |
| `approvals_list`                                   | `approvals.list` (read only)                  |

- **One code path.** Each tool runs the procedure itself with `call(procedure, input, {context})`
  from `@orpc/server`. `POST /api/mcp` builds the same `HubRpcContext` `/api/v1` builds
  (`contextFromRequest`) and hands it, with the router, to the server as `scope.rpc`. So the
  role middleware, tenant ownership (`boxInOrganization`), owner stamping (`createdBy` from the
  caller), role redaction and every refusal are REST's own. The route passes the router in rather
  than the custom server importing it, so `server.ts`'s esbuild bundle does not pull the
  procedures in.
- **A box is named the way the CLI names one** (`box`: id, unique id prefix or name) through
  `boxes.list?ref=`; an ambiguous ref is refused with the matches named.
- **Inputs** take their JSON Schema from the contract (`createBoxSchema` fields via
  `schemaInput` in `lib/mcp-input.ts`), so a renamed field fails the build. The tool checks what
  is its own (exactly one of `projectId`/`repoUrl`, strings) before the backend sees anything.
- **Not offered in boxes.** A tool can be `hubOnly`; the server neither lists nor calls it for a
  `box` scope, so `agentbox-ctl mcp` keeps exactly the tools it had. Box tools in boxes are
  Phase 3, opt-in.
- **No destroy.** Destroy is the one lifecycle action that loses work; it is left out of
  Phase 1 and comes back in Phase 2 only behind its own `boxes:destroy` scope, which the
  consent screen shows separately and which `agentbox mcp` (a hub credential) never gets
  implicitly.
- **No `box_prompt`.** There is no route that sends a prompt to a running box's agent (the
  manager has `POST /managers/{id}/message`; a box does not). `box_create`'s `prompt` covers the
  first one. Backlog.
- **Carry.** A project whose `agentbox.yaml` has a `carry:` block needs an answer the MCP
  caller cannot give (it copies files from a PC); such a create fails and the job says why.
  Backlog: decide whether `carryYes` belongs behind a scope.

`agentbox mcp` (the CLI's stdio bridge) needs no change: it forwards to `/api/mcp` with the
PC's credential, so the tools act with that device's (its owner's) role on whichever hub it
points at, local or a control box.

Docs: `cli.mdx` ("Boxes for agents on your PC (MCP)"), `api.mdx` (the MCP paragraph).

## Phase 2: OAuth for MCP clients + Settings > MCP clients (PR 2, `feat/mcp-oauth-clients`)

### Credential model

An **MCP grant** is a credential like a device token: one person, one client, revocable, shown
on a page, acting with the person's **current** role in the organization the grant was made in
(read at each request, as a device's owner role is). Stored in the hub DB beside devices:

- `mcp_oauth_client`: `client_id`, `client_name`, `redirect_uris` (JSON), `created_at`. Created
  by DCR. A client with no grant is deleted after 24 h (Codex registers one per login).
- `mcp_oauth_grant`: `id`, `client_id`, `user_id`, `organization_id`, `team_id`, `scopes`,
  `created_at`, `last_used_at`, `revoked_at`, `access_hash`, `access_expires_at`,
  `refresh_hash`, `refresh_expires_at`.
- `mcp_oauth_code`: `code_hash`, `grant_id`, `code_challenge`, `redirect_uri`, `resource`,
  `expires_at` (60 s, single use).

Tokens are opaque (`abmcp_at_…`, `abmcp_rt_…`), only their SHA-256 is stored. Access tokens
live 1 h; refresh tokens rotate on use and live 30 days from last use. A revoke sets
`revoked_at` and clears both hashes, so the next call (or refresh) is refused.

### Scopes

| Scope           | Tools                                                                  |
| --------------- | ---------------------------------------------------------------------- |
| `read`          | history, memory, skills, `boxes_list`, `box_get`, `projects_list`, `job_get`, `approvals_list`; also `memory_propose`, which writes nothing until a person approves |
| `boxes:write`   | `box_create`, `box_start`, `box_stop`, `box_pause`, `box_resume`       |
| `boxes:destroy` | a later `box_destroy`; never pre-checked on the consent screen          |

A tool declares its scope; `tools/list` shows only what the grant allows and `tools/call`
refuses the rest with the scope it needs. Existing Bearer credentials (hub token, API key,
device token) carry every scope, as now. The role still applies on top: a scope never raises
what the person may do over REST.

### Endpoints (all public in `lib/api-surface.ts` except where noted)

- `GET /.well-known/oauth-protected-resource` and `…/api/mcp`: `{resource: <hub>/api/mcp,
  authorization_servers: [<hub>], scopes_supported, bearer_methods_supported: ["header"]}`.
- `GET /.well-known/oauth-authorization-server`: issuer, `authorization_endpoint`
  (`/oauth/authorize`), `token_endpoint` (`/api/oauth/token`), `registration_endpoint`
  (`/api/oauth/register`), `revocation_endpoint`, `code_challenge_methods_supported: ["S256"]`,
  `token_endpoint_auth_methods_supported: ["none"]`, grant types code + refresh.
- `POST /api/oauth/register` (DCR, RFC 7591): accepts redirect URIs that are loopback `http`
  (`localhost`, `127.0.0.1`, `[::1]`, any port, matched port-insensitively) or `https`; refuses
  the rest. Rate limited per IP. A registration grants nothing by itself.
- `GET /oauth/authorize` (a page, behind the session): signs the person in (the normal sign-in,
  2FA included) and shows a consent modal: the client's name, **the redirect host** in full, the
  organization, the scopes as checkboxes (`read` and `boxes:write` checked, `boxes:destroy`
  never). Approve posts to `POST /api/v1/mcp-clients/authorize` (a session-only procedure, so
  CSRF and the role gate apply), which mints the code and returns the redirect URL.
- `POST /api/oauth/token`: `authorization_code` (PKCE S256 required, `redirect_uri` and
  `resource` must match) and `refresh_token` (rotating). Errors per RFC 6749.
- `POST /api/oauth/revoke` (RFC 7009).
- `POST /api/mcp` without a valid credential answers `401` with
  `WWW-Authenticate: Bearer resource_metadata="<hub>/.well-known/oauth-protected-resource/api/mcp"`.

The hub's public origin comes from its configured URL (the control box domain, or the local
`127.0.0.1:8787`), never from the request's `Host`, so a rebinding host cannot become an issuer.

### Gate

`proxy.ts` learns one more credential, only on `/api/mcp`: an `abmcp_at_` Bearer resolves to
actor `mcp:<grantId>`, scope headers from the grant (organization, team, the user's current
role, `userId`), plus `x-agentbox-mcp-scopes`. An MCP access token on any other path is refused
(`401`), so it never becomes an `/api/v1` key. `last_used_at` is written at most once a minute.

### Domain, contract, page

- Domain `apps/hub/app/(mcp-clients)/{api,components,lib}`; the store and the token logic in
  `lib/`, with a narrow `BackendDeps`, not in `hub-backend.ts`.
- Contract `packages/hub-api/src/mcp-clients.ts`: `list` (every grant the caller may see: their
  own; an owner sees all, with the person named), `revoke` (`POST /mcp-clients/{id}/revoke`,
  own or owner), `authorize` (session only), `connect` (the hub's MCP URL and the client lines).
  Access-policy exceptions as for devices: revoke is a member route the procedure narrows.
- **Settings > MCP clients**, next to Devices: a table (client, person, scopes, created, last
  used, redirect host) with Revoke in a confirm modal; a "Connect a client" panel with this
  hub's lines:
  - `claude mcp add --transport http agentbox <hub>/api/mcp` (then `/mcp` or
    `claude mcp login agentbox`)
  - `codex mcp add agentbox --url <hub>/api/mcp` (then `codex mcp login agentbox`)
  - OpenClaw: its MCP config block for a remote server at the same URL
  - claude.ai / desktop: "Add custom connector" with the URL
- The web UI stays a pure REST client (client-side fetch of `/api/v1`), the forms open in
  modals, selects use the shared Select.
- Public docs: `apps/web/content/docs/mcp-clients.mdx` (connect, scopes, revoke) in `meta.json`.

### What a hub without users does

A token-mode hub (the local default, no people) has nobody to sign in. `/oauth/authorize`
there accepts the hub cookie (the same proof the hub UI already needs) and the grant acts as
the operator (owner role, no person), shown on the page as "this hub". A loopback-only local
hub is reachable only from this PC, so the clients that matter here are on a control box.

### Tests

Pure: DCR validation (loopback any-port, https, refusals), PKCE and code single-use, refresh
rotation and reuse detection (a reused refresh token revokes the grant), scope filtering in
`tools/list`/`tools/call`, the gate's path limit, revoke taking effect on the next call, who may
list and revoke whose grant. Live: `claude mcp add --transport http` against a box-local hub
signed in with a minted sign-in link, a tool call, revoke on the page, the next call refused.

### Phase 2 as built

- Contract domain `mcpClients` (`packages/hub-api/src/mcp-clients.ts`): `list`, `revoke`,
  `authorizeView` (`POST /mcp-clients/authorize/check`, the consent screen's read; a POST so the
  PKCE challenge stays out of URLs) and `authorize` (approve or deny, returns `redirectTo`). No
  `connect` procedure: the page builds the client lines from its own origin.
- Authorization codes live in memory (60 s); a grant row is written only when a code is
  exchanged, so an abandoned consent leaves nothing behind. The store is
  `~/.agentbox/hub/mcp-clients.db` (`lib/mcp-grants-sqlite.ts`), opened on every profile.
- The gate: server.ts verifies an `abmcp_at_` Bearer on `/api/mcp` only and stamps one trusted
  JSON header (`x-agentbox-mcp-grant`: id, organization, team, person, current role, scopes);
  `proxy.ts` reads it for `/api/mcp` only, so the token never opens another path. The actor is
  `mcp:<grantId>` (`RequestActor` kind `mcp-client`). A person's current role comes from the
  device service's role map, refreshed as for device owners.
- The OAuth endpoints (`/.well-known/*`, `/api/oauth/*`) are outside the gate's matcher, like
  `/api/auth`, and answer CORS `*` (they take no cookie). Registration is limited to 30 per hour
  per source address.
- An OAuth client never gets the elevated skill byte read (`skill_get` file contents).
- `boxes:destroy` is not advertised in `scopes_supported` (no destroy tool yet), so clients do
  not ask for it.

## Phase 3: box tools inside boxes (opt-in, later)

A box's agent driving other boxes (a manager in a box, a fan-out). Off by default. When on
(`mcp.boxTools: true` per project, admin-set): the box scope gets a `HubRpcContext` for **the
box's owner** with `boxes:write` only, a cap on live child boxes per box, child boxes recorded
with `triggeredBy` the parent, and no tools for a child box (depth 1). Needs its own PoC of
what an owner sees when their box acts for them.

## Not doing

- Long-lived SSE sessions or server-initiated messages: the server stays stateless JSON.
- A second token format for `/api/v1`: OAuth grants open `/api/mcp` only.
- `@better-auth/oauth-provider` (see Phase 0).
