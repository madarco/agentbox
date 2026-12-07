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

## Phase 1

- **Old docker volumes are scrubbed once.** Claude's `_claude.json` and
  codex's `config.toml` lose every non-AgentBox MCP server at the first sync
  after Phase 1 (marker `.agentbox-mcp-scrubbed-v1` in the volume); a server
  added inside a box after that stays. A server someone added inside a box
  before Phase 1 is removed by that one scrub too: it cannot be told from a
  host copy.
- **The legacy SSE transport in `box` placement.** `agentbox-ctl mcp run`
  bridges stdio to Streamable HTTP only; a `transport: sse` server is stored
  but refused when started in a box (`mcp test` says so).
- **No GET stream for remote `box` servers.** The adapter does not open the
  optional server-to-client GET stream; Phase 0 found agents work without it.
- **pi.** No MCP client in the box; the existing `carry:` notice stays. The
  brief's "pi when its MCP extension is present" needs an extension to detect
  first.
- **`agentbox mcp test` does not start a `box` server.** For one it checks
  the definition (keys set, a command the image has); starting it is
  `agentbox-ctl mcp test <name>` in a box. `hub` servers are started from the
  hub (Phase 2).
- **A box's last call is in memory only** (Phase 5). `GET /boxes/{id}/mcp`
  reads `lastCall` from the hub's audit ring (200 calls per server, since the
  hub started); the durable `mcp-call` events are on the box's event stream,
  but `Store.listEvents` has no type filter or limit to read them cheaply.
- **`behind` cannot see a box with no registration on this hub** (Phase 5): it
  falls back to comparing versions, so a binding change there shows only after
  the box syncs.
- **The served record is per box, not per session** (Phase 5 review). Every
  `mcp.servers` read rewrites `boxes/<id>/mcp.json`, so a new agent session's
  read marks the box level while older sessions still hold the old set until
  `mcp sync` signals them. In practice `mcp sync` refreshes every running
  aggregator, but a session started between a change and a sync can hide that
  an older one is stale.
- **A box's served set is recorded only when ctl reads it** (daemon start,
  `mcp sync`, an agent starting `servers`), not at the create itself.
- **Per-user library writes.** See Phase 1a above: owner fields from context.
- **Secret references in `args` and `url`.** Not supported: a server whose
  command line or url carries a credential is refused (the seed names it;
  `PUT` answers 400). Supporting `{secret}` inside args and url (resolved by
  `mcp.env` for `box`, by the hub / PC for `hub` / `pc`) would let such servers
  in.
- **e2b memory snapshots.** A paused e2b sandbox snapshots its memory, so a
  running server's env and the `/dev/shm` env file are in that snapshot until
  the sandbox is resumed or destroyed. Vercel and hetzner persist disk only.
- **`boxes/<id>/mcp.json` is not removed on destroy** (nor is the skills
  record next to it). Harmless, but the hub never cleans them.
- **Cloud bases baked before Phase 1.** At every cloud create the host drops
  this PC's MCP server names from the box's codex `config.toml` and OpenCode's
  synced config (`rewriteBoxFile`), so an old base or checkpoint (with an older
  ctl) is cleaned too, and a shared Daytona volume keeps the servers added in
  its boxes. A server the PC had when the base was baked but has since removed
  stays in that base until it is re-baked. Claude's `_claude.json` is rebuilt
  from the PC at every create already.
- **The create-time cloud scrub on a remote control box.** It reads the
  codex / OpenCode config of the machine that runs the create. A box a control
  box creates is created on the hub, whose home holds no user's configs, so
  there it removes nothing from an old base. It should take the server names
  from the requesting PC (sent with the create, as carry is) or drop every
  non-ctl entry on a box that does not share its config volume.
- **A SIGKILLed ctl orphans its servers.** Each stdio server runs detached in
  its own process group so ctl can end the whole tree on exit (SIGTERM, then
  SIGKILL); a ctl killed with SIGKILL runs no exit hook, and its servers keep
  running until the agent's session or the box ends.

## Phase 2

- **Audit is in memory.** `GET /mcp/servers/{name}/calls` reads the last 200
  calls per server since the hub started; the durable copy is the box's event
  stream (`mcp-call` events), which is a ring too. A durable per-server audit
  (history.db) is open.
- **Any member can answer an MCP approval.** `POST /approvals/:id/answer` is
  member-level, so a member answers a tool call made with the admin's login.
  Approvals need an owner or a minimum role per kind before teams use `hub`
  servers.
- **Requests other than `tools/call` are not policed.** `resources/read`,
  `prompts/get` and `completion/complete` are forwarded with no policy check and
  no audit line (documented on the public page).
- **The fetch guard checks DNS before the request, not on the connection.** A
  name whose answer changes between the check and the request (DNS rebinding)
  is not caught; pin the checked address through an undici dispatcher.
- **Members read the last tool list.** `GET /mcp/servers/{name}/tools` serves
  the cached list to members (a live list opens a session with the hub's login
  and may refresh it, so it is admin-only); the cache is in memory, empty after
  a hub restart until an admin tests the server or a box lists its tools.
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

## Phase 3 (`pc` placement)

- **Web UI.** The `PC <device>` placement in the Add server modal and the
  drawer, and the row disabled with "MacBook offline", wait for the Settings >
  MCP servers page (Phase 1b). The API side is done: `pcHost: {id, label,
  online, self, known}` on `GET /mcp/servers[/{name}]`, and `PUT` / `PATCH`
  refuse an unknown `pcHostId`.
- **Remote `pc` servers use a small Streamable HTTP client** in `pc-mcp.ts`.
  Phase 2's `McpUpstreamSession` (now on nightly) should replace it; that also
  brings the legacy SSE transport (refused today) and OAuth for a `pc` remote
  server.
- **Result size.** A control box accepts at most 1 MiB per host-reach result
  (`MAX_BODY_BYTES`), so a `pc` tool answer larger than that fails as "too
  large". Raise the cap for `mcp.pc` the way `pcskills.export` has its own.
- **Orphans after a relay crash.** A server process is killed with its process
  group on idle, destroy, relay stop and process exit; a `SIGKILL`ed relay
  leaves it to notice stdin closing (well-behaved stdio servers exit then).
- **Destroy on a PC that was offline.** A control box parks `mcp.pc.close` for
  every PC it routed the box's servers to, but the queue drops it after its
  grace window (60 s); a PC away longer reaps the box's process after 10 idle
  minutes instead. A PC-side liveness check against the hub would close it on
  reconnect.
- **A call the PC already took keeps running after the box gave up.** The
  control box withdraws a parked `mcp.pc` when the router times out and never
  re-offers a `tools/call`, but a call already running on the PC stops only at
  the PC's own `timeoutMs` (no cancel travels to it).
- **Approvals on a PC serving a control box** ignore the box's
  `autoApproveHostActions` (the PC has no record of it) and use
  `autoApproveSafeHostActions` only when the PC is the box's origin: more asks
  than on a local hub, never fewer.
- **Ownerless boxes reach no PC on a control box** (their `originMachineId` is
  client-supplied, `docs/multi-pc-host-reach-backlog.md`): a hub whose boxes are
  all created with the shared admin token cannot use `pc` servers until boxes
  carry an owner.
- **`pcMcpDevices` is in memory.** The control box remembers which PCs it routed
  a box's `pc` servers to only until it restarts; after a restart `forget-box`
  sends no `mcp.pc.close` and those PCs reap the box's processes when idle.
- **The per-server work folder is shared and never emptied.**
  `~/.agentbox/mcp/cwd/<server>` is one folder for every box that runs that
  server on the PC, so one box's server can leave files another box's server
  reads; nothing cleans it. A per-(box, server) folder removed on close would fix
  both.
- **`roots/list_changed`** is never sent: a box's checkout on the PC does not
  change while the session lives.

## Phase 1b (Settings > MCP servers)

- **A confirm already open on the PC outlives the hub's timeout.** The hub
  withdraws a `pcmcp.*` / `pcskills.*` action it gave up on (`AbortSignal`),
  so one still parked never runs, but one the PC already took keeps its open
  confirm for up to the PC's 2 min TTL, and a late yes there still writes.
  Needs a cancel action that runs beside the PC's queue (as `mcp.pc.cancel`
  does) and a way to close an open prompt in `prompts.ts`.
- **Project grants in the compare.** The grant state covers the PC's global
  `mcp.yaml` only; a project grant is per checkout and the page says so.
- **Test before save for a new `pc` server** cannot pass: the grant needs the
  stored definition.
