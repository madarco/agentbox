# MCP servers in boxes — plan

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). Status: plan,
> not started (2026-12-07). Phase 0 gates the rest.

## Goal

An agent in a box gets the same MCP servers its user has on the PC, on every
provider, without the box holding secrets it does not need, and without a
committed repo file being able to hand a box someone's credentials.

Three kinds of server have to work:

1. **Remote servers** (HTTP / SSE, a url plus a header token or OAuth):
   Linear, Notion, Sentry, the GitHub MCP server.
2. **Portable stdio servers** (`npx` / `uvx` / a binary that also exists in the
   box, plus an API key in `env`): run fine inside a box once they get the key.
3. **Host-bound servers**: only make sense on the PC (a desktop app's local
   server, Figma or Chrome desktop, 1Password, a database on the PC's
   localhost, a filesystem server pointed at the PC's folders).

## What exists today

- **The transport.** `agentbox-ctl mcp` ([`packages/ctl/src/mcp-bridge.ts`](../packages/ctl/src/mcp-bridge.ts))
  is a stdio MCP server that forwards each JSON-RPC message as an
  `mcp.message` RPC over the box's relay channel (`/rpc` on docker, the parked
  cloud path through `CloudBoxPoller` elsewhere). The relay builds an
  `McpBoxScope` from the box's registration (`packages/core/src/mcp/types.ts`,
  `packages/relay/src/mcp-rpc.ts`) and calls the hub's handler
  (`apps/hub/app/api/mcp/route.ts`). It authenticates with the box's own relay
  token, so it works on every provider with no SSH tunnel. It is
  request/response only: one message in, at most one message out.
- **Registration.** `AgentMcpSpec` ([`packages/core/src/sync/agent-spec.ts`](../packages/core/src/sync/agent-spec.ts))
  says where each agent reads user-scope MCP servers (file, json/toml,
  `serversPath`, entry shape: `stdio` / `opencode`). ctl's
  `registerBoxMcp` writes exactly one entry, `agentbox`.
- **Approvals.** `askMcpApproval` parks a confirm in the relay's prompt mailbox
  (web, tray, footer answer it), with `noAutoApprove` for decisions a box may
  never make for itself.
- **Host reach.** A box's `tool.*` and `cp.*` calls that only the PC can answer
  are parked by a control box on the `HostReachQueue`
  (`packages/relay/src/host-reach.ts`) and drained by the PC's relay, which
  gates and runs them. Host tools add the request-vs-grant split
  (`agentbox.yaml tools:` requests, `~/.agentbox/projects/<hash>/tools.yaml`
  grants; [`host-tools.md`](./host-tools.md)).
- **Custody** holds the hub's copies of credentials and per-project secrets
  (`packages/relay/src/custody/`); skills use a `skills` scope
  ([`hub-skills-plan.md`](./hub-skills-plan.md)).

**How the user's own servers reach a box today is inconsistent:**

| agent    | today                                                                                                                                                                                                       |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| claude   | `~/.claude.json` `mcpServers` (user scope, and project scope aliased to `/workspace`) is copied as is; only hub `/api/mcp` entries are stripped (`stripHubMcpServers`). Secrets in `env` / `headers` ride along. A stdio server with a host path fails silently. |
| codex    | `config.toml` `mcp_servers` with a host-only `command` path are dropped (`packages/agent-codex/src/box-config.ts`); the rest, secrets included, are copied.                                                 |
| opencode | the config dir is synced, MCP entries with it.                                                                                                                                                               |
| pi       | nothing copied from `~/.config/mcp/mcp.json` or imports; a notice tells the user to use `carry:` (`packages/agent-pi/src/mcp-notice.ts`).                                                                   |
| openclaw | none.                                                                                                                                                                                                        |

So the first fix (Phase 1) closes a real leak: a box today receives every API
key the user put in claude's MCP config, whether that box needs it or not.

## Shape

One hub-owned **MCP library**, seeded from the PC like skills, delivered to
boxes through bindings, and three **placements** per server:

| placement | for                                                  | box entry                          | where the server runs                           | secret in the box |
| --------- | ---------------------------------------------------- | ---------------------------------- | ----------------------------------------------- | ----------------- |
| `box`     | portable stdio, low-risk remote servers              | `agentbox-ctl mcp run <name>`      | in the box                                      | yes, that server's only |
| `hub`     | remote HTTP / SSE, OAuth servers (secret swap)       | `agentbox-ctl mcp proxy <name>`    | upstream, called by the hub with the real auth  | no                |
| `pc`      | host-bound servers                                   | `agentbox-ctl mcp proxy <name>`    | on the PC, spawned by the PC's relay            | no                |

**Why the swap happens at the MCP layer, not the network layer.** A network
proxy that swaps a placeholder for the real token has to read the request,
which means TLS interception (the box trusting a hub CA) and an `HTTPS_PROXY`
that tool subprocesses inherit (measured in
[`llm-accounts-plan.md`](./llm-accounts-plan.md), Phase 0 (c)). At the JSON-RPC
layer the box never talks to the upstream at all: it sends `tools/call` to the
hub, the hub makes the upstream call. Nothing to intercept, same path on every
provider, and every call is a natural audit and approval point. A provider's
own egress credential injection, where one exists, is an optional later fast
path for `box` placement (Phase 6), not the design.

**Default placement** from the seed scan: an entry with a `url` is `hub`; a
stdio entry whose command resolves in the box image (`npx`, `uvx`, `node`,
`python3`, a binary on the box PATH) is `box`; a stdio entry with a host-only
path or one known to need the PC (localhost url, `/Applications/...`,
`~/Library/...`) is `pc`. The user can move any server.

## Data model

A custody scope `mcp/`:

```
mcp/servers/<name>.json        # the definition, no secret values
mcp/secrets/<name>/<KEY>       # one file per secret value, 0600
mcp/oauth/<name>.json          # hub-held OAuth tokens (hub placement)
```

```ts
interface McpServerDef {
  name: string;                          // unique per owner; the entry key in every agent's config
  transport: 'stdio' | 'http' | 'sse';
  command?: string; args?: string[];     // stdio
  url?: string;                          // http / sse
  env?: Record<string, McpValue>;        // stdio
  headers?: Record<string, McpValue>;    // http / sse
  placement: 'box' | 'hub' | 'pc';
  pcHostId?: string;                     // pc: which enrolled PC runs it (default: the box's origin PC)
  tools?: { allow?: string[]; deny?: string[]; confirm?: string[] };   // tool-name globs
  source: { kind: 'pc-scan'; hostId: string; file: string } | { kind: 'manual' } | { kind: 'project'; repoKey: string };
  version: string;                       // content hash of the def + secret hashes
  userId?: string | null; teamId?: string | null;
}
type McpValue = { literal: string } | { secret: string };   // secret = key under mcp/secrets/<name>/
```

**Bindings** reuse the skills resolution (box > create flags > project >
workspace > global, `include` / `exclude`), keyed by server name. A box gets
only the servers its bindings resolve to; the list is recorded on the box
(`Box.mcpServers: [{name, placement}]`) so `ls --inspect`, the web and the tray
can show it.

**Requests vs grants.** A repo's committed `.mcp.json` (claude's project file),
and a new `mcp:` list in `agentbox.yaml`, only **request** servers. At create
time the request is shown in the same one-shot prompt as `carry:` and
`tools:`; a yes writes a project binding. An unapproved request is inert: the
box entry is never written. A request may not name a secret value; a server it
defines with a literal key is offered as `box` placement with that literal
flagged in the prompt.

## Delivery to a box

ctl pulls the box's resolved set over the relay (`mcp.servers` RPC, the same
pull-not-push rule as skills: the shape stays host-side so a community provider
never needs an update) and, for each agent the box runs, writes one entry per
server through a generalized `applyMcpRegistration` (today it writes only
`agentbox`). Entries ctl writes carry a marker so a resync replaces exactly its
own entries and leaves anything the agent or user added in the box alone.

- **`box`**: the entry is `agentbox-ctl mcp run <name>`. At spawn it fetches the
  server's resolved env over the relay into a `0600` file under
  `/run/agentbox/mcp/` (tmpfs, never snapshotted or checkpointed), execs the
  real command with that env, and nothing else in the box sees it. A remote
  server in `box` placement is run as `agentbox-ctl mcp run` too, acting as a
  stdio-to-HTTP adapter, so the agent's config never holds the header token.
- **`hub` / `pc`**: the entry is `agentbox-ctl mcp proxy <name>`, the existing
  bridge with a server name in the RPC params (`mcp.message` gains
  `{server}`; absent = the AgentBox server, so nothing changes for it).

Agents with no MCP client (pi without its extension) get nothing and a notice,
as today.

## The hub proxy (`hub` placement)

The relay routes `mcp.message {server}` to a hub-side **upstream client** per
`(box, server)`: an MCP client session to the remote url with the real
headers, or with the hub-held OAuth token. It answers `initialize` from the
upstream's capabilities, forwards everything else, and applies the tool policy
(below) on `tools/call`.

- **OAuth.** The hub runs the authorization-code flow once per server and
  owner: `agentbox mcp login <name>` (or the web's Connect button) opens the
  authorization url on the PC, the redirect lands on the hub (or a loopback
  listener the CLI forwards), and the hub stores and refreshes the token in
  custody. Claude keeps its own MCP OAuth tokens in the macOS keychain, so
  those are not carried over; the user logs in once more, to the hub.
- **Sessions.** Upstream sessions are held per box and closed on box stop or
  destroy, or after an idle timeout.
- **Stdio servers on the hub** (a portable server the user wants hub-side so
  its key never enters a box) are not run in the hub process: a control box
  would execute an arbitrary `npx` package with the hub's privileges. Phase 6
  runs them in a dedicated service box instead.

## The PC (`pc` placement)

`mcp.message {server}` for a `pc` server goes to the host-reach queue, exactly
as `tool.run` does: a local hub answers it directly, a control box parks it and
the PC's relay drains it. The PC's relay keeps one server process per
`(box, server)` (stdio servers are stateful), spawned with the PC's own env in
the box's host checkout when there is one, reaped on idle and on box destroy.

Grants live with the tools grants, host-only and authoritative:
`~/.agentbox/projects/<hash>/mcp.yaml` and a global one, re-read on every call,
fail closed. A library binding is a request; only the grant on the PC that runs
the server makes it reachable. PC offline: the call fails with a tool error
naming the PC, never hangs past the forward timeout.

## Tool policy and approvals

Applied host-side (hub for `hub`, the PC's relay for `pc`), never in the box:

1. `tools.deny` refuses; `tools.allow`, when set, refuses anything else.
2. `tools.confirm`, or a tool whose annotations say `destructiveHint: true` (or
   say nothing and are not `readOnlyHint: true`), asks through the prompt
   mailbox, like a destructive `gh` op. `box.autoApproveSafeHostActions` covers
   only `readOnlyHint: true` tools.
3. Every forwarded `tools/call` is audited (box, server, tool, decision,
   duration; never arguments or results that may hold secrets) on the box's
   event stream.

`tools/list` is filtered by the same policy so the agent does not see tools it
can never call. `box` placement has no per-call gate (the server runs in the
box); that is the trade the user makes by choosing it, and the placement
picker says so.

## Surfaces

### `/api/v1`

Contract in `packages/hub-api/src/mcp.ts`, domain in `apps/hub/app/(mcp)/`
(`api/`, `components/`, `lib/`), its backend a slice taking a narrow
`BackendDeps`, never appended to `hub-backend.ts`. The CLI, the web and the
tray only ever go through these; none touches custody directly.

- Library: `GET /mcp/servers`, `GET|PUT|PATCH|DELETE /mcp/servers/{name}`
  (definition, placement, tool policy, enabled), `PUT /mcp/servers/{name}/secrets`
  (`{key: value | null}`; write-only: reads return `{key, set, updatedAt}`,
  never a value).
- Live: `POST /mcp/servers/{name}/test` (hub and pc: `initialize` +
  `tools/list`, answers `{ok, serverInfo, toolCount, error?}`),
  `GET /mcp/servers/{name}/tools` (the live list with annotations and the
  policy each tool resolves to), `POST /mcp/servers/{name}/oauth/start|finish`,
  `GET /mcp/servers/{name}/calls?limit` (the audit).
- Machines (the PC side, as skills do it): `GET /mcp/machines/{id}/compare`
  over the enrolled devices `GET /skill-machines` already lists, and
  `POST /mcp/machines/{id}/pull|send` (`{names}`).
- Bindings: the existing bindings routes with `kind: 'mcp'`.
- Boxes: `Box.mcpServers: [{name, placement, behind}]`,
  `GET /boxes/{id}/mcp`, `POST /boxes/{id}/mcp/sync`; create gains
  `opts.mcp: {include?, exclude?, none?}`.
- Tray summary: `GET /mcp-status` (below).

### CLI

`agentbox mcp` TUI bare on a terminal (scan the PC, upload, set placement,
discard), plus `mcp ls|add|rm|login|grant|test`, `--mcp <names>` /
`--skip-mcp` / `--no-mcp` on create and `agentbox <agent>`, an MCP section in
`agentbox status <box>`, and `agentbox-ctl mcp run|proxy|sync` in the box.

### Web: Settings > MCP servers

A sub-page of Settings, next to Skills (`/settings/mcp`, nav item `MCP servers`
with the count), built like the skills page
([`hub-settings-plan.md`](./hub-settings-plan.md) Phase 2), a pure `/api/v1`
client. Forms open in modals; dropdowns use the shared Select.

**The table**, one row per server, with search and an **Agent** and a
**Placement** filter:

| column    | shows                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Server    | name, transport and the url host or the command (`npx @linear/mcp`), never an env value                                      |
| Placement | `Box` / `Hub` / `PC <device>` chip                                                                                           |
| Agents    | the agents whose PC config the server came from (information: delivery goes to every agent with an MCP client)               |
| Auth      | `Key set` / `Key missing` / `Connected` / `Login needed` / `Expired`                                                          |
| Status    | `On Hub and MacBook` / `Only on MacBook` / `Only on Hub` / `Differs` (compared without secret values: names and hashes only) |
| Action    | the row's next step: _Pull to Hub_, _Send to MacBook_, _Connect_, _Set key_                                                  |

- **Machine selector** over enrolled devices (default: the hub's own machine
  on a local hub), an amber banner "N MCP servers not in sync with the Hub" with
  _Sync all_, and "MacBook offline" disabling the PC actions, all as on the
  skills page.
- **Pull to Hub** runs the relay host action `pcmcp.export` on that PC: it reads
  the entry from the agent config it lives in, splits the values that look like
  secrets (env keys and headers named `*KEY*`, `*TOKEN*`, `*SECRET*`,
  `Authorization`, plus any value the secret scanner flags) into
  `mcp/secrets/`, and stores the definition. A confirm on the PC
  (`noAutoApprove`) lists the server and the key names, never the values.
- **Send to MacBook** (`pcmcp.install`) writes the definition, secrets
  resolved, into the PC agent configs the user ticks in the confirm (claude
  user scope, codex, opencode, `~/.config/mcp/mcp.json`), so a server added on
  the hub or on another PC lands on this one. Same `noAutoApprove` confirm.
- **Add server** modal: paste a JSON entry (claude / `.mcp.json` shape) or fill
  the form (transport, command + args or url, env / headers rows with a
  _secret_ toggle per row, placement with one line on what each one means for
  the key, for `pc` the device). _Test_ runs before save for hub and pc
  placement.
- **Server detail** (a drawer from the row):
  - **Secrets**: key names with set / missing and when, _Replace_ and _Remove_;
    a value is typed, never shown.
  - **Connect** for OAuth servers: opens the authorization url, the callback
    finishes on the hub, the row turns `Connected` with the account it got
    when the server reports one.
  - **Tools**: the live `tools/list` with each tool's annotations and a
    three-way control _Allow / Ask / Deny_, defaulted from the annotations
    (read-only = Allow, everything else = Ask), saved as the server's `tools`
    policy. Not shown for `box` placement, with one line saying why (the server
    runs in the box, so calls are not gated).
  - **Where it applies**: the bindings (global / workspaces / projects / boxes,
    on / off / inherit), as on a skill.
  - **Activity**: the last calls from the audit, with box, tool, decision and
    duration, and a count of asked and denied calls.
- **Requests**: project requests (`.mcp.json`, `agentbox.yaml mcp:`) waiting on
  an answer listed above the table with the existing approval buttons; a yes
  writes the project binding.
- **Box detail** gets an **MCP servers** section: what the box holds with
  placement and `behind`, the last call per server, per-server box-scope
  on / off / inherit, and _Sync now_.
- **Create modal** gets an MCP picker next to the skills picker.
- **Approvals page**: a per-tool confirm shows as `mcp <server>.<tool>` with the
  arguments summarized (truncated, redacted with the host's secret values, as
  `memory.put` redacts).

### Tray (`../agentbox-tray`)

Built on the same surfaces as the tray's skills support, decoded leniently
(`LossyList`), all Bearer:

- **Environment row** (Tray v3 menu): the skills count joins an MCP count and
  this Mac's out-of-sync number from `GET /mcp/machines/{id}/compare`, found
  the same way `SkillEnvironment` finds this Mac. Read-only, like skills:
  nothing is pulled or sent from the menu; _Review in hub…_ opens
  `/settings/mcp`.
- **`GET /api/v1/mcp-status`** → `{needsAuth: [{name, reason: missing|login|expired}],
  requests: [{name, project}], boxes: [{boxId, behind: [name]}]}`, one call per
  refresh instead of one per box, fetched from `refreshNow` at most every 60 s.
  A non-empty `needsAuth` shows an **MCP needs login (N) ▸** submenu, one row
  per server opening its drawer in the hub (`openHubPage("/settings/mcp?server=<name>")`),
  because an OAuth flow and a typed key both belong in the browser.
- **Box submenu**: a disabled `MCP: linear (Hub), figma (PC)` line, a
  `MCP behind: a, b` line when the box is behind, and **Sync MCP servers** →
  `POST /boxes/{id}/mcp/sync` (`not-running` reported as information, as for
  skills).
- **Approvals**: per-tool confirms and project requests are ordinary approvals
  already, so they appear in the menu and the badge with no new code; the row
  label uses `context.command` (`mcp <server>.<tool>`).
- Update the tray's `CLAUDE.md` contract list in the same change.

### Docs

A public `mcp-servers.mdx` (the three placements, secrets, the Settings page,
the tray), the CLI reference, a `host-tools.mdx` cross-link, and a figure of the
Settings page recaptured per [`apps/web/images.md`](../apps/web/images.md).

## Phases

### Phase 0 — measure (no product code)

1. Inventory real configs on this Mac: claude user + project scope +
   `.mcp.json`, codex, opencode, `~/.config/mcp/mcp.json`, Claude Desktop. Where
   each keeps secrets (`env`, `headers`, keychain), how many are url vs stdio,
   how many stdio commands resolve in the box image.
2. Server-to-client traffic in practice: which servers send progress,
   `notifications/tools/list_changed`, sampling, elicitation, roots requests,
   and whether each agent (claude, codex, opencode) tolerates them being dropped.
   Decides whether the bridge needs a return stream (a long poll per proxied
   session) before Phase 2 or never.
3. Latency of a proxied `tools/call` through the relay on docker, hetzner and
   e2b (the cloud path waits for the host poller), against the agents' MCP
   timeouts.
4. claude.ai connectors in a logged-in box (`mcp-proxy.anthropic.com` is
   already in claude's `llmHosts`): do they work with no help from us?
5. Provider egress credential injection: which providers offer one, and its
   shape. Informs Phase 6 only.

**Done:** a results section here, with go / no-go on the return stream.

### Phase 1 — library, seed, `box` placement, stop the leak

Custody `mcp` scope, the PC scan + first seed, the `agentbox mcp` TUI, bindings,
`mcp.servers` RPC, generalized registration, `agentbox-ctl mcp run` with the
`/run` env file. Stop copying `mcpServers` / `mcp_servers` / opencode `mcp` from
the host config: claude, codex and opencode get only what ctl writes. Every
agent with an `AgentMcpSpec`, every provider.

**Done:** a box gets the user's portable servers with their keys only in
`/run/agentbox/mcp/`; `grep` of the agent's config dir in the box finds no
secret value; a box bound to no servers gets none.

### Phase 1b — Settings > MCP servers, tray Environment row

The web page's table, machine selector, compare, _Pull to Hub_ / _Send to
MacBook_ (relay host actions `pcmcp.inventory | export | install`, routed to
one device as `pc:<deviceId>` like `pcskills.*`, sharing a compare module in
`@agentbox/sandbox-core` with the TUI), the Add server modal, the Secrets and
Where-it-applies parts of the drawer, discard. Tray: the Environment row's MCP
count and out-of-sync number.

**Done:** a server only in this Mac's `~/.claude.json` shows `Only on MacBook`;
_Pull to Hub_ stores it with its key in custody and the drawer shows the key as
set, not its value; a hub-only server _Send to MacBook_ lands in the ticked
agent configs; the same against a remote hub with the Mac as the device; the
tray's Environment row counts it.

### Phase 2 — `hub` placement (secret swap)

`mcp.message {server}`, the hub upstream client, OAuth on the hub, tool policy,
approvals, audit. Return stream if Phase 0 says so. Web: _Connect_, _Test_, the
drawer's Tools (Allow / Ask / Deny) and Activity, the approval label. Tray:
`GET /mcp-status` and the **MCP needs login** submenu.

**Done:** a box uses Linear (or Notion) through the hub with no Linear token
anywhere in the box, on docker and one cloud provider; the server was connected
from the web page; a tool set to Ask raises an approval the tray answers.

### Phase 3 — `pc` placement

Host-reach routing for `mcp.message`, the PC relay's per-box server processes,
`mcp.yaml` grants, offline behavior. Web: `PC <device>` placement in the Add
server modal and the drawer, the row disabled with "MacBook offline" when its
device is.

**Done:** a box on the control box calls a stdio server that runs on this Mac;
the same call with the PC offline fails at once with the PC named.

### Phase 4 — project requests

`.mcp.json` and `agentbox.yaml mcp:` as requests, in the create prompt, on the
hub-routed create path (the decision travels with the create, like carry).
Web: the Requests list on the Settings page. Tray: nothing new (they are
approvals).

### Phase 5 — boxes in the web and tray

Web: the box detail MCP servers section, the create modal picker. Tray: the box
submenu lines and **Sync MCP servers**, `Box.mcpServers` decoded, the tray's
`CLAUDE.md` updated. Public docs sweep with the Settings page figure.

**Done:** a server turned off for one box on its detail page is gone from that
box after _Sync now_; a box behind shows it in the tray and _Sync MCP servers_
brings it level.

### Phase 6 — optional

Hub-side stdio servers in a service box; a provider's own egress credential
injection as a `box` placement variant.

## Open questions

- Per-user vs per-team servers once teams land: a team server's credential is
  shared, so `hub` placement should be the only one allowed for it.
- Whether `box` placement should exist for remote servers at all, or always be
  `hub` (simpler story, one more hop).
- What a box created before Phase 1 does with its copied `mcpServers`: left
  alone until recreated (AgentBox is unreleased, no migration).
