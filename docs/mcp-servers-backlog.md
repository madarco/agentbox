# MCP servers in boxes — backlog

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). Open items
> deferred from [`mcp-servers-plan.md`](./mcp-servers-plan.md), kept live as
> the phases land.

## Phase 1a

- **Owner fields come from the client.** Server names are hub-wide, and the
  `PUT /mcp/servers/{name}` body may set `userId` / `teamId`. Harmless while
  every library write is admin-only (`apps/hub/lib/access-policy.ts`). If
  members ever get writes, both fields must come from the request context, never
  the body, and a name must be unique per owner (review of #690).

## Phase 2

- **Audit is in memory.** `GET /mcp/servers/{name}/calls` reads the last 200
  calls per server since the hub started; the durable copy is the box's event
  stream (`mcp-call` events), which is a ring too. A durable per-server audit
  (history.db) is open.
- **Create-flag selection not applied by the router.** `resolveBoxMcpServer`
  (`packages/relay/src/mcp-route.ts`) applies bindings only; Phase 1's resolver
  (with `--mcp` / `--skip-mcp` / `--no-mcp` on the registration) replaces it.
- **The box side's forward timeout.** ctl's `FORWARD_TIMEOUT_MS` (60 s) still
  bounds the `agentbox` server; Phase 1's aggregator must wait
  `mcpForwardTimeoutMs(def) + MCP_FORWARD_MARGIN_MS` per proxied server.
- **A remote hub with no public HTTPS URL** (reached only over a tunnel): the
  OAuth redirect cannot land on it. `agentbox mcp login` takes the pasted
  callback URL as the fallback; a PC-side loopback listener that hands the code
  to `oauth/finish` would remove the paste.
- **Client id by hand** for an authorization server with no dynamic client
  registration is set as the secrets `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET`;
  the drawer should get fields for it.
- **Box stop closes sessions only through the hub's lifecycle route.** A
  docker box stopped by the CLI on the PC keeps its upstream session until the
  10 min idle sweep.
- **Web drawer parts** (Connect, Test, Tools Allow/Ask/Deny, Activity) wait for
  Phase 1b's Settings > MCP servers page; the routes are in place.
- **Server-sent notifications are dropped** (`list_changed`, progress), as
  Phase 0 measured; a server request is answered `-32601`.
