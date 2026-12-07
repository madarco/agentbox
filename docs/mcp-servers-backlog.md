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
