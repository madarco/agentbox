# MCP servers in boxes — plan

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). Status:
> Phase 0 done (2026-12-07): no return stream; see [Phase 0 results](#phase-0-results-2026-12-07).
> Phase 1 (library, seed, `box` placement, the leak closed) done: see "Phase 1
> implementation notes". Phase 2 (`hub` placement) done: see [Phase 2 implementation notes](#phase-2-implementation-notes).
> Phase 3 (`pc` placement) done: [Phase 3 implementation notes](#phase-3-implementation-notes).
> Phase 1b (Settings > MCP servers, machine compare / pull / send) done:
> [Phase 1b implementation notes](#phase-1b-implementation-notes); the tray's
> Environment row is the tray repo's change.
> Phase 4 (project requests) in review: [Phase 4 implementation notes](#phase-4-implementation-notes).
> Phase 5 (web and API: box detail, create picker, box routes, `mcp-status.boxes`) merged:
> [Phase 5 implementation notes](#phase-5-implementation-notes); its tray half is done separately.
> Phase 6 not started. Open items in [`mcp-servers-backlog.md`](./mcp-servers-backlog.md).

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
approvals, audit. No return stream: the upstream client answers server
requests itself (Phase 0 results, item 2). Web: _Connect_, _Test_, the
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

## Phase 0 results (2026-12-07)

Measured on the owner's Mac (claude 2.1.334, codex-cli 0.160.1, opencode
1.18.8) and in throwaway boxes on docker (this Mac), hetzner and e2b (built by
the control box). Scripts and raw logs stay outside the repo
(`~/Projects/AgentBox/tmp/mcp-p0/`); they record key names, never values.

**Go / no-go on the return stream: no-go.** The bridge stays
request/response for Phase 2 and Phase 3. The thing that has to change is
not the bridge but the far end: whatever opens the upstream session (the hub
upstream client, the PC relay's server process) is the MCP client, and it must
never leave a server-to-client request unanswered. Details in item 2.

### 1. Inventory of this Mac

Active servers only (a plugin listed by a marketplace but not enabled is not
counted). Names are public services; private ones are described instead.

| source | servers | transport | secrets | in the box image |
| --- | --- | --- | --- | --- |
| claude user scope (`~/.claude.json` `mcpServers`) | 0 | | | |
| claude project scope (`~/.claude.json` `projects.*.mcpServers`) | 2 | 2 http | Notion: OAuth token in the macOS keychain; the other is a localhost dev server (no auth) | Notion: url; localhost: `pc` only |
| `.mcp.json` under `~/Projects` (4 files, 1 empty) | 3 | 2 stdio, 1 http | none (one literal env setting that is not a secret) | both stdio are `npx`: yes |
| claude plugins (enabled: 9, with MCP: 3) | 3 | 3 http | Context7 and Vercel: OAuth tokens in the keychain (Context7 also in `~/.claude/.credentials.json`); the third has no auth | url |
| claude.ai connectors | 10 ever connected (`claudeAiMcpEverConnected`) | http via Anthropic | held by claude.ai, not on the Mac | see item 4 |
| codex `~/.codex/config.toml` | 4 (1 disabled) | 4 stdio | **1 literal API key in `env`** (a 3D-asset API) | 2 are ChatGPT/Codex desktop app binaries (`/Applications/...`): `pc`; 1 is `uv` + a host path arg (a Blender bridge): `pc`; 1 is `npx` by an absolute nvm path (`~/.nvm/.../bin/npx`): portable, but only if the scan normalizes the path |
| opencode (`opencode.json`, `.jsonc`) | 0 | | | |
| `~/.config/mcp/mcp.json` | absent | | | |
| Claude Desktop `claude_desktop_config.json` | 0 | | | |
| Claude Desktop extensions (`.mcpb`) | 3 | 3 stdio | no `user_config` secrets | 2 Office add-ins (`node`, drive the desktop apps) and the Blender bridge (`uv`): all `pc` |

What this means for the seed scan and for Phase 1:

- **Remote servers are OAuth, not header tokens.** Every remote server probed
  without credentials (Notion, Linear, Vercel, Sentry, GitHub Copilot MCP,
  Figma, GitLab) answers `401` with an OAuth protected-resource-metadata
  `WWW-Authenticate`. Their tokens are in claude's keychain entry
  (`Claude Code-credentials` → `mcpOAuth`, 3 servers), which we cannot and
  should not carry. So `hub` placement with hub-side OAuth is the normal case,
  and a header-token server is the exception. Only one plugin config (GitHub's)
  uses a header, and it is a `${GITHUB_PERSONAL_ACCESS_TOKEN}` reference, not a
  literal.
- **The leak Phase 1 closes is real but small here:** one literal API key, in
  codex's config, which today rides into every codex box.
- **`uv`/`uvx` is not in the box image** (`agentbox/box:dev` has `node`,
  `npx`, `python3`, `docker`; no `uv`, `uvx`, `bun`, `php`, `pipx`, `deno`).
  The default-placement rule that treats `uvx` as portable is wrong today:
  either bake `uv` into `Dockerfile.box` or classify `uv`/`uvx` as `pc`.
- **Absolute runner paths.** A command like `~/.nvm/versions/node/vX/bin/npx`
  is portable; the scan should look at the basename for known runners (`npx`,
  `node`, `python3`, `uvx`) before calling a path host-only. Codex's current
  host-path filter drops this server.
- **Localhost urls** (a dev server's MCP endpoint) are `pc`, as planned.

### 2. Server-to-client traffic

A logging tee (direction, method, id, timing; no params) between the agent and
the server, plus a mock server that, during a `tools/call`, sends
`notifications/message`, `notifications/tools/list_changed`, a `roots/list`,
an `elicitation/create` and a `sampling/createMessage` request (each only if
the client advertised the capability, each waited on for up to 3 s), and
progress every second. `DROP=1` drops every server-initiated message, which is
what today's bridge does.

**What clients advertise** in `initialize`:

| agent | protocol | client capabilities | extra |
| --- | --- | --- | --- |
| claude | 2025-11-25 | `roots`, `elicitation` | sends `server/discover` before `initialize`; answers `roots/list` and `elicitation/create` itself in `-p` mode; sends a `progressToken` on every call |
| codex | 2025-06-18 | `experimental`, `extensions`, `elicitation` | sends `server/discover`; no roots, no sampling |
| opencode | 2025-11-25 | `roots` | sends `server/discover`; sends a `progressToken` |

No agent advertises `sampling`.

**What real servers sent** (claude as the client): Playwright MCP (stdio)
sends `roots/list` on its first tool call and `notifications/tools/list_changed`
after navigating; Shopify dev MCP (stdio) and Context7 (remote, through
`mcp-remote`) sent nothing unprompted. Over HTTP, Context7 refuses the
standalone `GET` stream (`405`); a second remote server accepts it and sent no
event in 8 s. No server sent progress, logging, sampling or elicitation.

**Dropping notifications is harmless.** With `DROP=1`, claude and opencode
both completed the mock call and the real Playwright call with the right
answer. A dropped `list_changed` means the agent does not re-list tools
(claude and opencode re-list when they get one); the Playwright tool list did
not change size, so nothing was lost. Dropped progress is harmless too (see
item 3 for the one timer it touches).

**Dropping a server request is not harmless.** Playwright waits for its
`roots/list` answer before it runs the tool: with the request dropped, the
first `browser_navigate` took **60.5 s** (Playwright's own timeout) instead of
0.5 s, then succeeded. Two fixes, both measured with the same call:

- answer the request at once with a JSON-RPC error (`-32601`): call in
  **0.39 s**;
- remove `roots`, `sampling` and `elicitation` from the client capabilities
  the upstream sees in `initialize`: Playwright never asks, call in **0.52 s**.

So: the hub upstream client (Phase 2) advertises no client capabilities and
answers any server request it still gets with `-32601`; the PC relay (Phase 3)
does the same, except that it may answer `roots/list` with the box's host
checkout when a server needs roots to scope itself (a filesystem server). No
return stream is needed for either. Revisit only if a server we want depends on
elicitation (URL-mode elicitation for a second login is the likely one) or on
sampling.

**codex was not measured with a model turn.** Its ChatGPT login is dead on the
Mac and in a fresh box ("refresh token was already used"), so only its
`initialize` was logged. Per its docs it auto-rejects elicitation unless
configured and has no roots, so a well-behaved server never asks it anything
the bridge would drop.

### 3. Latency of a proxied `tools/call`

`agentbox-ctl mcp` inside the box, driven by a script: `initialize`,
`tools/list`, then sequential `tools/call skills_list` (reads the hub's
skills store), then 5 concurrent calls.

| provider | path | `initialize` | `tools/list` | `tools/call` p50 / p90 / max | 5 concurrent, wall |
| --- | --- | --- | --- | --- | --- |
| docker (this Mac) | `/rpc` to the Mac's relay | 78 ms | 3 ms | 26 / 34 / 34 ms (n=10) | 86 ms |
| hetzner (control box) | control box relay, over the box's SSH link | 363 ms | 118 ms | 252 / 312 / 465 ms (n=20) | 807 ms |
| e2b (control box) | parked cloud path, `CloudBoxPoller` | 591 ms | 435 ms | 691 / 790 / 840 ms (n=20; a first run of 10: 698 / 944 / 944) | 1278 ms |

`tools/list` is close to the bare transport cost; `tools/call` adds the hub's
store read. Concurrent calls on the cloud paths are partly serialized
(5 calls take 3x to 4x one call), which a busy agent with parallel tool calls
will feel but not fail on. A `hub`-placement call adds the upstream's own
latency on top (Context7 answered `tools/call` in about 1.9 s through
`mcp-remote`).

Against the agents' limits (from their docs:
[claude](https://code.claude.com/docs/en/env-vars),
[codex](https://learn.chatgpt.com/docs/config-file/config-reference.md),
[opencode](https://opencode.ai/docs/mcp-servers.md)): claude starts servers within `MCP_TIMEOUT` (30 s) and lets a tool run up
to `MCP_TOOL_TIMEOUT` (about 28 h), with an idle timer progress resets
(`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`, 30 min for stdio); codex gives a server
10 s to start (`startup_timeout_sec`) and 60 s per tool call
(`tool_timeout_sec`); opencode gives 30 s to start and list and 12 h per call
(V2 config). A sub-second hop fits all of them with a wide margin.

**The binding limit is ours:** `FORWARD_TIMEOUT_MS` in
`packages/ctl/src/mcp-bridge.ts` is 60 s, so any proxied call longer than a
minute fails, while claude and opencode would wait hours. Phases 2 and 3 need a
per-server forward timeout (default well above 60 s; long Playwright waits and
build tools exist), and the cloud path must hold a parked RPC that long. Since
progress is dropped, a proxied stdio call is also subject to claude's 30 min
idle timer.

### 4. claude.ai connectors in a logged-in box

**They work with no help from us.** In a fresh hetzner box logged in with the
owner's claude subscription, `claude mcp list` showed four claude.ai
connectors (Claude Docs, Vercel, Notion: connected; Slack: needs
authentication, as on the Mac), plus `agentbox`. Real calls succeeded from
`claude -p` in the box: a Claude Docs connector tool and the Vercel connector's
`list_teams`. Connectors ride the claude.ai login and Anthropic's MCP proxy, so
the box holds no connector token and nothing needs to be seeded. The library
should list them as information (read-only, "via claude.ai") and never try to
copy or proxy them. Only checked on hetzner; a provider with an egress
allowlist would have to allow Anthropic's MCP proxy host, which
`mcp-proxy.anthropic.com` in claude's `llmHosts` already covers.

### 5. Provider egress credential injection (docs)

| provider | exists | shape |
| --- | --- | --- |
| Vercel Sandbox | yes, GA (2026-02-23) | `networkPolicy.allow["<domain>"] = [{ match?, transform: [{ headers }] }]`, set at create or with `sandbox.update({ networkPolicy })`; header injected (overwrites the box's), TLS terminated only for those domains with a per-sandbox CA in the system store; SNI only. [docs](https://vercel.com/docs/sandbox/concepts/firewall) |
| E2B | yes | `Secret.create(name, value)`, then `network.rules[host] = [{ transform: { headers: { Authorization: \`Bearer ${Secret.fill('name')}\` } } }]`; HTTPS only; fails open (header omitted if the secret is missing); a client with its own CA bundle must trust the proxy. [docs](https://docs.e2b.dev/secrets/inject) |
| Daytona | yes | placeholder substitution: `secret.create(name, value, hosts[])`, the box env holds `dtn_secret_<random>`, the proxy swaps it in HTTPS request headers only and scrubs the value from responses. [docs](https://www.daytona.io/docs/en/secrets/) |
| Hetzner, DigitalOcean Droplets | no | |
| docker | no (in our provider) | Docker's separate `sbx` sandboxes have a header-overwriting proxy for 11 built-in services and an experimental custom-host placeholder. |

Three of our cloud providers have it, in two different shapes (header
injection per domain, placeholder substitution), and none covers docker,
hetzner or remote-docker. That confirms the plan: the MCP-layer swap is the
design, and provider injection is at most a Phase 6 fast path for `box`
placement on vercel, e2b and daytona. Note that it only helps header-token
servers, which item 1 shows are rare; OAuth servers need the hub anyway.

## Open questions

- Per-user vs per-team servers once teams land: a team server's credential is
  shared, so `hub` placement should be the only one allowed for it.
- Whether `box` placement should exist for remote servers at all, or always be
  `hub` (simpler story, one more hop).
- What a box created before Phase 1 does with its copied `mcpServers`: left
  alone until recreated (AgentBox is unreleased, no migration).

## Phase 1 implementation notes

Written before coding (2026-12-07); kept current as the work lands.

**Two PRs.** 1a, the contract (`feat/mcp-p1-contract`): types, custody
layout, `/api/v1` contract, hub domain skeleton, `mcp.message {server}`. 1
(`feat/mcp-p1`, stacked): seed, CLI, bindings, delivery, `mcp run`, the leak.

**Types and custody (1a).** `McpServerDef` / `McpValue` and their validation
live in `packages/core/src/mcp/server-def.ts`; the custody read/write module
in `packages/core/src/mcp/library.ts`, pure over a structural store like
`BindingsStore`, so the hub (library routes) and the relay (`mcp.servers`,
`mcp.env`) share one copy. Skills keep two readers of one layout and a test
pinning them together; one module is cheaper. `mcp` joins `CUSTODY_SCOPES`.
Server names: `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (they are config keys in
every agent, and a TOML bare key); secret keys: env-var shaped. `version` is
a sha256 over the canonical def plus each secret's sha256, so a key change
bumps it without the value appearing anywhere.

**Bindings.** `skill-bindings.ts` is generic apart from its file path and its
name pattern; both become parameters, and MCP bindings live in
`mcp/.bindings.json` with the same resolver (box > flags > project >
workspace > global). The existing `/skill-bindings` routes take
`kind=skill|mcp` (default `skill`). `--mcp a,b` / `--skip-mcp` / `--no-mcp`
map to an `McpSelection` of the same shape as `SkillSelection`, recorded on
the box record (`mcp`) and the relay registration, and the resolved
`[{name, placement}]` is served as `Box.mcpServers`.

**Hub domain.** `apps/hub/app/(mcp)/{api,lib}`; the library routes need only
the custody store, so the 1a procedures take the store through a middleware
as skills do and `hub-backend.ts` is untouched. Secrets: `PUT` takes
`{KEY: value | null}`; every read answers `{key, set, updatedAt}`.

**Relay.** `mcp.message` gains `server`; absent or `agentbox` is today's
path, anything else is refused with a JSON-RPC error naming the server until
Phases 2 and 3 route it. Phase 1 adds `mcp.servers` (the box's resolved set,
definitions with secret references only, never values) and `mcp.env {name}`
(the resolved env / headers of one `box`-placement server in that set),
served on docker `/rpc` and the cloud executor like `skills.*`, outside the
approval lane.

**Where ctl writes (the one deviation from the plan).** The plan has ctl write
one entry per server into each agent's user-scope file. On docker that file is
in a config volume every box shares by default (`~/.claude.json` -> the
`agentbox-claude-config` volume, `~/.codex` likewise), so a per-box set cannot
live there: two boxes would rewrite each other's entries, and a box bound to
nothing would list another box's servers. Measured in a box (claude
2.1.332): `/etc/claude-code/managed-mcp.json` is exclusive (with it present,
`claude mcp list` showed only the managed server: `agentbox` and the claude.ai
connectors were gone), and `mcpServers` in `managed-settings.json` is ignored.

**Rule (owner, 2026-12-07): config files only.** MCP delivery never depends on
a launch flag or on env that only our launchers set. People start agents by
hand (in a box shell, and in the vz macOS / Omarchy VMs where they launch
claude themselves), and a claude, codex, opencode or pi started with no flags
must get the box's servers. So no `--mcp-config`, no wrapper, no launcher env.

**So one aggregating entry.** ctl writes ONE more stable entry per agent,
`servers` -> `agentbox-ctl mcp servers`, next to `agentbox`, through the
existing `applyMcpRegistration` (same command in every box, so a shared volume
holds one correct entry for all of them, exactly like `agentbox`). At runtime
that stdio server reads the box's resolved set over the relay (`mcp.servers`)
and fans out to each `box`-placement server it runs as a child: `initialize`
each, merge `tools/list` with the tool names prefixed `<server>__`, route
`tools/call` back by prefix, and the same for prompts and resources (resource
URIs pass through; a read goes to the server that listed it). The agent sees
`mcp__servers__<server>__<tool>`. Child stderr goes to ctl's stderr; a child
that fails to start is left out of the lists and reported once. `servers` is a
reserved library name. The same entry serves claude, codex and opencode; pi
gets the existing notice (no MCP client).

**`hub` and `pc` servers go through the same entry.** A server in the box's
set with `hub` or `pc` placement is not spawned: the aggregator reaches it
through the relay's `mcp.message {server: <name>}`, the channel the `agentbox`
entry already uses, and merges its tools, prompts and resources like any other
child. In Phase 1 the relay refuses those with `-32601`, so such a server fails
to initialize, is reported once on ctl's stderr and is left out of the lists.
Phases 2 and 3 only have to make the relay answer: no ctl change. Each relay-forwarded
message waits `mcpForwardTimeoutMs(def) + MCP_FORWARD_MARGIN_MS` (the
server's `timeoutMs` comes with `mcp.servers`), so the relay's own timeout
answer always arrives first; McpChild's caps sit just past that for these
servers. The relay's router (`resolveBoxMcpServer`, #691) now resolves through
the same set as `mcp.servers`, so the box's `--mcp` / `--skip-mcp` /
`--no-mcp` gate a hub server exactly as they gate a box one.

**Secrets in the box.** The aggregator (or `agentbox-ctl mcp run <name>`
alone) asks `mcp.env` for one server and spawns it with those values in its
env; they also go to a `0600` file, `<name>.<pid>-<n>.env`, on a tmpfs
(`/run/agentbox/mcp` when that is one, else `/dev/shm/agentbox-mcp`: a docker
box's `/run/agentbox` is a host bind mount), removed when the session ends.
So a value lives in the child's env and that file only: never in config,
argv or logs. No secret is ever in a definition's plain fields
(`mcpPlainSecretProblem` in core refuses one), so `args` and `url` cannot
carry one; the seed refuses such a server by name (the rules are explicit, no
entropy guess, and tested against a table of real configs). Each stdio server
runs in its own process group, ended on ctl's exit (SIGTERM, then SIGKILL).
Each child's readiness is its own: a list or a call answers from the servers
that are up, waits at most 15 s on a first start and never on a retry, so one
hung server (a remote waiting on a browser login) holds up no other. A remote
`box` server runs through the same command as a stdio-to-Streamable-HTTP
adapter that reads its headers from that file. `mcp sync` re-pulls the set and
makes sure the entry is registered; a running aggregator re-reads the set and
sends `notifications/tools/list_changed`.

**Stop the leak.** Claude: the docker filter and `buildBoxClaudeJsonFromHost`
drop `mcpServers` at user and project scope (the hub strip becomes a subset).
Codex: `sanitizeCodexConfigForBox` drops `mcp_servers` whole. Opencode: the
docker overlay and the cloud stage rewrite `opencode.json[c]` without `mcp`.
A host file that does not parse fails closed everywhere (codex: the minimal
trusted config; claude: the default `_claude.json`; opencode: left out of the
box, with a warning). Old docker volumes are scrubbed once (claude and codex,
a marker in the volume), after which servers added in a box stay. Old cloud
bases: at every create the host drops this PC's MCP server names from the
box's codex and OpenCode configs (`afterDeclaredSeeds`, `rewriteBoxFile`), so
it works with whatever ctl the base ships and leaves a shared Daytona volume's
box-added servers alone. It reads the configs of the machine that runs the create, so on a
remote control box (the hub's home) it removes nothing; the backlog tracks
taking the names from the requesting PC.

**Seed.** `packages/sandbox-core/src/mcp/scan.ts` reads claude user + project
scope + `.mcp.json`, codex `config.toml`, opencode, `~/.config/mcp/mcp.json`
(the first-create offer reads user scope only and asks first, listing key
names, never values; project-scope servers are uploaded only by an explicit
pick in `agentbox mcp`, Phase 4 makes them requests),
applies the default-placement rules (with Phase 0's corrections: `uvx` / `uv`
are not in the box image, so a uv-run server defaults to `pc` like any
host-only runner; an absolute runner path such as `~/.nvm/.../bin/npx` is
reduced to its basename before placement is decided and before the box
command is written), splits secret-looking values
(`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `Authorization`, plus the
secret scanner) into secrets. `agentbox mcp` uploads through `/api/v1` only;
the first create seeds once, as skills do.

## Phase 2 implementation notes

Written before coding (2026-12-07); kept current as the work lands. Phase 1
(`feat/mcp-p1`) is not merged yet, so Phase 2 builds on 1a only and marks each
seam where Phase 1 plugs in.

**Two PRs.** 2a (`feat/mcp-p2-route`): the placement router and the per-server
timeout. 2 (`feat/mcp-p2`, stacked): the upstream client, OAuth, tool policy,
approvals, audit, the live routes, CLI and docs.

**The router (2a), in the relay.** `packages/relay/src/mcp-route.ts`.
`mcp.message {server}` with `server` absent or `agentbox` is today's path,
untouched. Any other name is resolved from custody through `@agentbox/core`'s
library module (the relay already holds the custody store): the server must
exist, be `enabled !== false`, and be bound to this box. Binding resolution is
the skills resolver over `mcp/.bindings.json` with the box's skill context
(box > project > workspace > global). **Seam:** Phase 1 records the create-flag
`McpSelection` on the registration and serves the resolved set as
`mcp.servers`; until then the router applies bindings only, and Phase 1 swaps
its resolver in (one function, `resolveBoxMcpServer`). Then by placement:

- `hub`: the hub's upstream handler (`RelayServerOptions.mcpUpstream`, injected
  by the hub like `mcp`); a relay without one answers `-32601` naming the server.
- `pc`: `-32601` "pc placement arrives in Phase 3", naming the server. Phase 3
  replaces this one handler with the host-reach route.
- `box`: refused (`-32601`): the box runs that server itself (`agentbox-ctl mcp run`).
- unknown, disabled or unbound: `-32601` naming the server and the reason.

Errors use `-32601` so an agent reports a missing tool, not a broken transport,
and every refusal names the server. Docker `/rpc` and the cloud executor both
call `mcpRpc(reg)`, so the router sits inside `runMcpRpc` and both paths get it.

**Per-server timeout (2a).** `McpServerDef.timeoutMs` (optional, 1 s to 14 min;
the cap stays under the cloud path's 15 min host-action expiry,
`DEFAULT_HOST_ACTION_MAX_AGE_MS`). Absent: 5 min for `hub` and `pc`.
`mcpForwardTimeoutMs(def)` in core is the one reader. The relay races the
placement handler against it and answers `-32001` "timed out after N s" itself,
so the box gets an answer before its own forward gives up. **Seam:** the box's
forward timeout is ctl's (`FORWARD_TIMEOUT_MS`, 60 s, used for `agentbox`).
Phase 1's aggregator forwards `hub`/`pc` servers and must wait
`mcpForwardTimeoutMs(def) + MCP_FORWARD_MARGIN_MS` per server; it reads the def
from `mcp.servers`. Phase 2 does not touch `packages/ctl`.

**Upstream client (core, pure).** `packages/core/src/mcp/upstream/`: a
hand-written MCP client (the repo has no MCP SDK, and the hub's own server is
hand-written too) over Streamable HTTP (POST, JSON or SSE answer,
`Mcp-Session-Id`, `MCP-Protocol-Version`) and the legacy SSE transport (GET
stream, `endpoint` event, POST to it). Its `initialize` advertises no client
capabilities, and any server request that still arrives on a stream is answered
`-32601` at once (Phase 0 item 2). `fetch` is injected, so the tests need no
network.

**Sessions (hub).** `apps/hub/app/(mcp)/lib/upstream-hub.ts`, a slice with its
own narrow deps (custody store, relay prompts, the box's tenant), wired in
`server.ts` next to `mcp`. One upstream session per `(box, server)`, opened on
the box's first message. The box's own `initialize` is answered from the
upstream's (server info, capabilities minus anything we drop; `tools`
`listChanged` is cleared, since the bridge is request/response), and
`notifications/initialized` is not forwarded (the hub sent its own). Closed
after 10 min idle, when a sweep (every 60 s) finds the box no longer
registered, or when the server's definition `version` changes (a new key or url
takes effect on the next call). Headers resolve from `mcp/secrets/` on every
session open; the OAuth token is added as `Authorization: Bearer` and refreshed
when it expires or the upstream answers 401.

**OAuth.** `packages/core/src/mcp/upstream/oauth.ts` (pure, fetch injected):
the MCP authorization spec. Discovery from the 401's `WWW-Authenticate`
`resource_metadata`, else `/.well-known/oauth-protected-resource` (path-aware,
then root); authorization-server metadata from RFC 8414
(`/.well-known/oauth-authorization-server`, then `openid-configuration`);
dynamic client registration when `registration_endpoint` exists (public client,
`token_endpoint_auth_method: none`; a confidential client's secret, when the AS
issues one, is stored with the tokens); PKCE S256; `resource` on authorize and
token requests (RFC 8707); refresh. A server without DCR needs a client id set
by hand: `oauth.clientId` / `oauth.clientSecret` as secrets `OAUTH_CLIENT_ID` /
`OAUTH_CLIENT_SECRET` on the server (backlog: a field in the drawer).

Custody `mcp/oauth/<name>.json` holds `{clientId, clientSecret?,
tokens: {access, refresh?, expiresAt?, scope?}, authServer, resource,
redirectUri, account?}`; it is admin-only (1a), never served, and `GET
/mcp/servers` reports only `auth: {kind: 'oauth', state: connected|login|expired}`.
A pending flow (`state`, PKCE verifier, redirect) lives in hub memory for 10 min.

`POST /mcp/servers/{name}/oauth/start` → `{authorizeUrl, state, redirectUri}`;
`POST /mcp/servers/{name}/oauth/finish {state, code}` or `{callbackUrl}`. Where
the redirect lands:

- **A hub with a public URL** (`BETTER_AUTH_URL` / `AGENTBOX_HUB_PUBLIC_URL`, a
  control box): `<public>/api/v1/mcp/oauth/callback`. The browser, wherever it
  is, lands on the hub, which finishes the flow and shows a one-line page.
- **A local hub**: `http://127.0.0.1:<hub port>/api/v1/mcp/oauth/callback`. The
  browser and the hub are on the same machine, so the hub's own listener is the
  loopback callback. The #675 forwarder (`link-forward.ts`) is not needed: it
  exists to carry a callback into a *box* whose CLI chose the port, and here no
  box is involved and the hub chose the port. A remote hub with no public HTTPS
  URL (reached over a tunnel only) is the one case left: `agentbox mcp login`
  then prints the authorize URL and takes the pasted callback URL (`finish
  {callbackUrl}`); backlog.

The callback route is public in `api-surface.ts` (the browser carries no
bearer): `state` is the proof, single-use, 10 min, and the route answers only
"connected" or an error, never a token.

**Tool policy (hub only).** `packages/core/src/mcp/upstream/policy.ts`:
`deny` refuses, `allow` (when set) refuses anything else, `confirm` asks;
otherwise annotations decide: `readOnlyHint: true` = allow,
`destructiveHint: true` or no read-only hint = ask. Globs are `*` and `?`.
`tools/list` drops refused tools. A `tools/call` for a tool the hub has not
listed yet in this session lists first, so annotations are known. An ask goes
through the box's prompt mailbox (`askPrompt`, `context.command:
'mcp <server>.<tool>'`, `richDetail.summary` = the arguments summarized:
top-level keys, each value truncated to 80 chars, the whole to 600, and the
server's own secret values plus the host's redaction applied). The box's
`autoApproveHostActions` answers it as it does every host action;
`autoApproveSafeHostActions` answers only `readOnlyHint: true` tools, which are
`allow` already unless listed in `confirm`. A no answers the call with an MCP
tool error result (`isError: true`, "denied by the user"), not a JSON-RPC error,
so the agent sees why.

**Audit.** Each forwarded `tools/call` appends a `mcp-call` event on the box's
event stream (`{server, tool, decision: allowed|asked-yes|asked-no|denied,
durationMs, error?}`, never arguments or results), and the hub keeps the last
200 per server in memory for `GET /mcp/servers/{name}/calls?limit`, filtered to
the caller's organization (backlog: durable).

**Live routes.** `POST /mcp/servers/{name}/test` (admin; `hub`: a throwaway
session, `initialize` + `tools/list` → `{ok, serverInfo, toolCount, error?}`;
`pc`: `ok: false` until Phase 3); `GET /mcp/servers/{name}/tools` (member; the
live list with annotations and each tool's resolved policy and why);
`GET /mcp-status` (member; `needsAuth` from each enabled `hub` server's
secrets and OAuth state; `requests: []` until Phase 4; `boxes: []` until Phase 1
records the box's versions).

**CLI.** `agentbox mcp login <name>` (start, open the URL on the PC, wait for
the hub to report connected; or paste the callback URL), `agentbox mcp test
<name>`. Both through `/api/v1` only. If Phase 1's `agentbox mcp` group is not
on nightly yet, Phase 2 adds the group with these two subcommands and Phase 1
merges into it.

**Web.** The drawer parts depend on Phase 1b's Settings > MCP servers page; if
it is not on nightly, Phase 2 ships the routes and the approvals label only.

**As built (2026-12-07).** Everything above landed, with these details from
review and the live check:

- An approval waits at most the forward timeout less the call's own time
  (`mcpApprovalBudgetMs` in core: the smaller of 60 s and half the timeout is kept for the
  call), so a late yes does not leave the upstream call to be cut off. A server
  whose tools are routinely asked about wants a larger `timeoutMs`.
- A session open is shared by the messages that arrive meanwhile, on its own
  60 s bound; each message still stops at its own timeout.
- A legacy SSE stream that drops ends the session; the next message reopens
  and initializes again. The endpoint event must come within 15 s.
- A 401 on a token that has not expired yet (revoked, rotated) refreshes it.
- The OAuth callback is the one public route (an HTML page, outside the
  contract); everything else is admin for writes, member for reads.
- The hub's custom server and the Next route chunks load separate copies of
  the `(mcp)` modules, so errors crossing them are recognized by name, not
  `instanceof`.
- Live check (docker, in a box): `examples/mcp-oauth-mock` plus
  `examples/mcp-oauth-mock/box-proxy.mjs`, a stand-in for Phase 1's `servers`
  entry, registered in claude by hand.

## Phase 3 implementation notes

Written before coding (2026-12-07); kept current as the work lands. Phase 1
(`feat/mcp-p1`, the box's `servers` aggregator) and Phase 2 (`feat/mcp-p2`, the
hub upstream client and the tool policy module) are not merged, so Phase 3
builds on 2a only and marks each seam.

**One PR** (`feat/mcp-p3`): the `pc` handler, the PC relay's server
processes, `mcp.yaml` grants, `agentbox mcp grant` / `mcp test`, the API side of
the `PC <device>` placement, docs.

**The relay-side `pc` handler** (`packages/relay/src/mcp-pc-route.ts`), the
`pc` entry of `McpRouteDeps.handlers`, built per box in `server.ts` `mcpRpc`, so
docker `/rpc` and the cloud executor (`executeCloudAction` → `deps.mcp`) both
get it with no second copy. It decides where the server runs; the box only ever
names the server:

- **The target PC** is `def.pcHostId`, else the box's `originMachineId`. Nothing
  in the box's params can change it. On a hub with users the target must be a
  computer of the box's owner, or the box's own origin while that is not
  someone else's; an ownerless box, or a computer of nobody, reaches no other
  PC. No target at all is refused naming `pcHostId`.
- **A local hub** (no host-reach queue: the relay runs on the PC) runs it
  in-process when the target is this machine (or there is no origin recorded:
  a local docker box's origin is this machine by construction), and refuses
  naming the PC when the server is pinned to another machine: a local hub
  cannot reach other PCs.
- **A control box** parks `mcp.pc {server, def, message}` on the
  `HostReachQueue`, routed to that one device (`role: 'origin'` when it is the
  box's origin, its checkout from the checkouts registry as `folder`), exactly
  as `tool.run` does. **Offline fails at once:** before parking, the handler
  asks the queue whether that device is present (`HostReachQueue.isDevicePresent`,
  new: an open stream, or a poll within the reach window from a poller whose
  stream has not just closed: a PC that shuts its relay down is offline at
  once, not after the 60 s window, while a live PC reconnects in milliseconds);
  absent, it answers `-32001` "MCP server '<name>' runs on PC '<label>', which
  is offline" without waiting for the grace window. A device that goes away mid-call is the
  queue's `went-away`, also answered with the PC named. The router's per-server
  timeout still caps the whole call.
- **Box destroy:** `/admin/forget-box` closes the box's processes on this
  machine, and on a control box parks `mcp.pc.close {boxId}` for every device
  it routed that box's `pc` servers to, connected or not (the queue holds it
  for its grace window; idle reaping covers a PC that stays away longer).

**The PC side** (`packages/relay/src/pc-mcp.ts`), one `PcMcpHost` per relay
process (created in `startRelayServer`, exposed on the handle, closed with it),
used by the local path and by the daemon's `executeHostReachAction` for
`mcp.pc` / `mcp.pc.close`. The host-reach poller runs `mcp.*` actions beside
its sequential queue, not in it: an MCP call can be long and opens no confirm
here, and holding a `cp` confirm behind it (or the reverse) would stall both.

1. **Grant check first, re-read every call** (below). Ungranted: `-32601`
   naming the exact `agentbox mcp grant <name>` command to run on that PC (with
   `--global` as the alternative when no project folder is known).
2. **The pin.** A grant records what the user approved: transport, command,
   args, url and the literal env values (`mcpGrantPin`). The PC compares the
   definition the hub sent with the pin and refuses on any difference ("the
   definition changed since it was granted: run `agentbox mcp grant` again").
   Without this a hub admin, or anyone who can write the library, could turn a
   granted `figma` into any command on the PC.
3. **Tool policy:** `tools.deny` and `tools.allow` (globs `*` `?`) applied on
   `tools/list` (dropped) and `tools/call` (an `isError` tool result "refused by
   the server's tool policy"). `confirm`, annotations, approvals and audit are
   one named seam, `pcToolGate`, which Phase 2's policy module replaces when it
   merges (it then also asks through the box's prompt mailbox, mirrored to the
   hub like a `cp` confirm). Done after #694 merged: see "Review of #695" below.
4. **Stdio servers:** one process per `(box, server)`, keyed also by the def's
   `version` (a changed definition restarts it). Spawned `detached` (its own
   process group, so `npx` children die with it; the group is killed when the
   leader exits on its own too). Env (changed in review): not the relay's whole
   env, since the relay may be the hub process holding its database URL, git
   credential wiring and tokens, but a small allowlist (`PATH`, `HOME`, locale,
   `TMPDIR`, desktop session, proxies, runtime homes), plus the PC's values of
   the keys the definition marks `{secret}`, plus the definition's literal env,
   plus the grant's `env`. Definition `{secret}` values are **not** resolved
   from the hub for `pc` placement: hub secrets never travel to a PC. cwd: the box's host checkout when there is one (the PC's own record
   of the box, else the routed `folder` after checking it is a checkout of the
   box's repo, as `cp` does), else `~/.agentbox/mcp/cwd` (an empty dir).
   stderr goes to the relay log only, never to the box (it may print env).
5. **The relay is the MCP client of that process.** Request ids are remapped
   (several agent sessions of one box share the process). The first box
   `initialize` is forwarded with `capabilities` replaced: `roots` only when
   there is a checkout, nothing else (Phase 0: no sampling, no elicitation);
   later `initialize`s are answered from the cached result, and
   `notifications/initialized` is forwarded once. Server requests are answered
   at once: `roots/list` with the checkout as a `file://` root, anything else
   `-32601`. Server notifications are dropped (no return stream).
6. **Remote servers in `pc` placement** (a localhost url, a server on the PC's
   network): the PC relay is the MCP client, Streamable HTTP only (POST, JSON or
   SSE answer, `Mcp-Session-Id`), one session per `(box, server)`. **Headers
   come from the PC side:** the definition's literal headers plus the grant's
   `headers`, where a value `$NAME` / `${NAME}` is read from the PC relay's env
   at call time. A grant file is host-only, so a token written there never
   leaves the PC; hub `{secret}` headers are ignored for the same reason as
   env. The legacy SSE transport is refused with a clear error; when Phase 2
   merges, its `McpUpstreamSession` replaces this small client (backlog).
7. **Reaping:** idle 10 min (sweep every 60 s), `closeBox` on destroy, all on
   relay stop (SIGTERM to the group, SIGKILL after 3 s, and a synchronous
   SIGKILL of every group on process exit). A process that exits on its own
   fails its in-flight calls at once (`-32603` "exited with code N") and is
   respawned on the next call.

**Grants** (`packages/config/src/mcp-grants.ts`, modelled on `tools.ts`):
`~/.agentbox/projects/<hash>/mcp.yaml` and `~/.agentbox/mcp.yaml`, project
over global on a name collision:

```yaml
servers:
  figma:
    pin: { transport: stdio, command: npx, args: [-y, figma-mcp], env: {} }
    env: { FIGMA_TOKEN: $FIGMA_TOKEN }     # optional, PC-side values
    headers: { Authorization: Bearer ${LOCAL_TOKEN} }   # optional, remote only
    approvedAt: 2026-12-07T10:00:00Z
```

Unlike `tools.yaml`, a parse error does not read as "no grants": the call
fails naming the broken file, so a typo never looks like a revoked grant and
never silently falls back to the other file. Written `0600`.

**CLI** (`apps/cli/src/commands/mcp.ts`), host-only, never through the hub's
write routes: `agentbox mcp grant <name> [--global]` reads the definition from
the hub (`GET /api/v1/mcp/servers/{name}`, read-only), shows what will run, and
writes the pin; `mcp revoke <name> [--global]`; `mcp grants` (renamed in
review from `grant rm` / `grant ls`, which collided with server names). `mcp test
<name>` for a `pc` server runs locally: grant check, spawn, `initialize` +
`tools/list`, prints the server info and tool count, closes. Other placements
point at the hub test route (Phase 2). Unknown flags are refused (commander's
default), and `--global` is the only scope flag.

**API side of `PC <device>`** (the Settings page itself is Phase 1b): `GET
/mcp/servers` and `GET /mcp/servers/{name}` carry `pcHost: {id, label, online,
self}` for a `pc` server (from the enrolled devices and the queue's presence,
or the hub's own machine), so the row can show "MacBook offline"; `PUT` /
`PATCH` refuse a `pcHostId` that is not an enrolled, non-revoked device or the
hub's own machine. The device picker reuses `GET /skill-machines`. Both live in
the `(mcp)` slice with a narrow deps object; `hub-backend.ts` is untouched.

**Review of #695 (as built, after #694 merged).**

- **Phase 2's policy on the `pc` path.** The PC runs `resolveToolPolicy` (the
  definition's `tools`, with the tool's annotations from the session's last
  `tools/list`), after this PC's own `tools.allow` / `tools.deny` from the grant,
  which the hub cannot loosen (`pcGrantToolGate`). An ask goes to the box's
  `scope.approve` on a local hub; on a PC serving a control box it is a confirm in
  the PC's prompt mailbox mirrored to the hub's approvals (only the box's origin
  PC applies `autoApproveSafeHostActions`; nobody to ask is a no). Each call
  yields one `McpCallAudit` (core), recorded through `RelayServerOptions.mcpAudit`
  in the hub's call ring and the box's `mcp-call` event; from a PC it rides back
  in the `mcp.pc` result. `mcpApprovalBudgetMs` moved to core for both
  placements. `resources/*`, `prompts/*` and `completion/*` are forwarded
  unchecked, documented as for `hub`. A client notification other than
  `initialized` / `cancelled` is dropped (a `tools/call` without an id would skip
  the gate).
- **The pin grew:** the secret env key names, literal and secret header names,
  and the tool policy, so a hub edit cannot hand the server another PC variable
  or loosen its policy without a new grant. Keys that change how a program loads
  or what it reaches (`SSH_AUTH_SOCK`, `NODE_OPTIONS`, `GIT_CONFIG_*`, `LD_*`,
  `DYLD_*`, ...) are refused unless the grant lists them in `allowEnv`
  (`--allow-env`). A grant file with an unknown key is broken, and a broken file
  is reported to the box as "a grant file is broken" only; the detail is logged
  on the PC and shown by `agentbox mcp grants`. The ungranted error names the
  project, not the checkout path.
- **cwd:** an empty per-server folder (`~/.agentbox/mcp/cwd/<server>`) by
  default, because the checkout's box-written files (`.npmrc`, `node_modules/.bin`,
  `uv.toml`) can change what a pinned `npx` / `uvx` runs; the grant's
  `cwd: checkout` (`--cwd-checkout`) opts in. The checkout is still the root.
- **Routed sessions** (`PcMcpCall.routed`) are never closed by the box-exists
  sweep, whose store does not hold a control box's boxes. The reaper skips a
  session with a call in flight, and `lastUsed` moves on completion.
- **Caps:** 32 sessions and 16 in-flight messages per PC, with a clear error.
- **Timeouts:** the router's signal withdraws the parked `mcp.pc` action
  (`HostReachQueue.request({signal})`), and a `tools/call` is never re-offered to
  a restarted relay (`noReoffer`): it settles as `went-away`.
- **Routing:** on a control box an ownerless box reaches no PC, and the control
  box's own machine is never the PC.
- **CLI:** `mcp grant`, `mcp revoke`, `mcp grants` (no subcommand of `grant`
  can collide with a server name), arguments shell-quoted and literal env values
  shown, extra positionals refused. `mcp test` (Phase 2's) starts a `pc` server
  on this PC instead of asking the hub.

**Review of #695, round 2.**

- **The PC re-validates the definition** with core's `parseMcpServerInput`
  (placement must be `pc`) before it pins, spawns or reads anything; `spawn`
  gets a copied string argv and options built by the PC only. A hub-sent `args`
  object would otherwise have become spawn's options (and been left out of the
  pin).
- **Approval mirrors are per prompt for MCP.** `PendingPrompts.add` /
  `askPrompt` take a `mirror` for one prompt; a PC's MCP ask passes its own
  (`hostReachPromptMirror`, tied to its action), so asks running side by side
  never take each other's mirror and the box's slot stays with `cp` / git
  confirms. The summary is redacted with the PC's host secrets first.
- **An empty `allow` is pinned** (it allows no tool), in the definition and in
  the grant's own policy.
- **Cancel:** a withdrawn action that a PC already took gets an
  `mcp.pc.cancel {actionId}` (`onWithdrawnDelivered`); the PC aborts it, or
  remembers a cancel that arrives first. A box `notifications/cancelled` aborts
  a `tools/call` in progress, approval wait included. A session replaced by a
  new definition (`version` changes on any secret rotation) is retired: its
  calls finish, then it closes.
- **`tools/list` paging:** the session's tool map follows the box's pages, and a
  call for an unknown tool relists every page (up to 20).
- **Re-grant** keeps `allowEnv`, `tools` and `cwd` unless a flag changes them
  (`--clear-allow-env`, `--clear-tools`, `--no-cwd-checkout`) and says what
  changed.
- **Smaller:** the work-folder error keeps the PC's paths in its log; more
  sensitive env keys (`PATH`, `NODE_PATH`, `PYTHONPATH`, `npm_config_*`,
  `GIT_SSH_COMMAND`, `JAVA_TOOL_OPTIONS`); `mcp test` refuses a server pinned
  to another PC; a control box with no machine id refuses `pc` routing.

**Review of #695, round 3.**

- **Client ids.** `mcp.message` takes an optional `client` (`[A-Za-z0-9_-]{1,64}`),
  carried by the router (`McpProxyHandler` opts), `mcp.pc` and `PcMcpCall`; the
  PC keys in-flight calls and cancels by client and request id, so two agent
  clients of one box sharing a server session cannot cancel each other's calls.
  The box side sends it from Phase 1's `relayConnection` (one id per connection).
- **Cancels** skip the in-flight cap, the grant check and session lookup: they
  only stop a call in the session holding it (current or retired). Early cancels
  on the PC are bounded (256, ids up to 128 chars), matched on `boxId`, and a
  cancel for an action that already ended is dropped. An HTTP-wire call that is
  aborted sends the upstream `notifications/cancelled`.
- **Sessions** are fingerprinted on the PC-parsed pin (plus `timeoutMs`), not
  the hub's `version`: a secret rotation the PC never sees keeps the process.
- **Re-grant** across a pin change drops `allowEnv` and prints the pin diff
  (with `-y` too); `--tool-allow` / `--tool-deny` change only their own list.
- **Smaller:** `handle()` refuses a definition pinned to another PC;
  `mcp.pc.close` closes only routed sessions; with no repo key in the route the
  PC uses no folder (neutral dir, global grant only).

**What is left for later:** the web parts (Add server modal placement and
device, drawer, the offline row), Phase 2's `McpUpstreamSession` for `pc`
remote servers (legacy SSE, OAuth), and a PC-side `roots/list_changed`; the
rest is in `mcp-servers-backlog.md`.

## Phase 1b implementation notes

Written before coding (2026-12-07), on `origin/nightly` with Phases 1, 2 and 3
merged; kept current as the work lands. One PR (`feat/mcp-1b`, base
`nightly`). Two boxes run beside it: mcp-p4 (project requests) adds its
Requests list through `apps/hub/app/(mcp)/components/requests.tsx`, which this
phase creates as a stub returning null and renders above the table; mcp-p5 owns
`(boxes)` and the create modal. The tray's Environment row is the tray repo's
change; this PR documents the contract it reads.

**The compare module** (`packages/sandbox-core/src/mcp/compare.ts`), one copy
for the TUI and the hub:

- `mcpShape(def)`: what a box would run (transport, command, args, url, env
  and header keys with their literal values; a secret as `*`, whatever its
  custody key is called), canonical JSON. Placement, pin, policy, enabled,
  timeout and source are the hub's choices, not the PC's, so they never make a
  row differ.
- `compareMcpServers(pc, hub)` -> rows `same | differs | local-only | hub-only`,
  with `differs: ('transport'|'command'|'args'|'url'|'env'|'headers')[]`.
- Values by digest, keyed by the env / header key, not the secret's name (as
  built: a server sent to a PC and read back has its secret named after the
  variable, `Authorization`, where the hub had called it `NOTION_TOKEN`, so
  comparing secret names made every round trip `differs`). The hub sends a
  fresh random `nonce` with `pcmcp.inventory`; the PC answers, per value,
  `HMAC-SHA256(nonce, sha256(value))` under `env.KEY` / `headers.Key`, and the
  hub computes the same over each literal and custody's stored sha256. A digest
  is good for one comparison only, so it cannot be checked against guesses
  later, and no route serves it. The TUI, which has no hub values, compares
  key sets and literals.
- `pcMcpInventory({nonce})`: the Phase 1 scan, user scope only (Phase 4 owns
  project scope), as `{servers: [{name, def, agents, file, secretKeys,
  digests}], skipped: [{name, file, reason}]}`: names, shapes, key names,
  digests. Never a value.

**Relay host actions** (`packages/relay/src/pc-mcp-sync.ts`, beside
`pc-skills.ts`; `pc-mcp.ts` is Phase 3's `pc` placement), routed to one
device as `pc:<deviceId>` and dispatched in `daemon.ts` like `pcskills.*`,
confirms mirrored to the hub's approvals, `noAutoApprove`, the same 2 min TTL.
Params are checked field by field and an unknown field is refused.

- `pcmcp.inventory {nonce}`: no confirm (metadata only, as for skills). It also
  carries this PC's global `pc` grants (name and pin, which hold no secret
  value), so the compare reports each `pc` server as `granted | changed | none`
  on that machine (`grants`); a broken grants file is `grantsError`, its path
  kept in the PC's log. Project grants are per checkout and not listed.
- `pcmcp.export {name}`: rescans, takes the user-scope server of that library
  name, refuses what the seed refuses (its `skipped` reason, a project-scope
  entry, a plain-field credential), confirms (server, file, agents, key names),
  answers `{def, secrets, agents, file}`. Values travel PC -> hub once, inside
  the host-reach result, and go straight into custody.
- `pcmcp.install {name, def, secrets, targets, overwrite?}`: the PC refuses a
  `def` field it does not know, re-validates `def` with core's
  `parseMcpServerInput`, checks that `secrets` holds exactly the keys the
  definition references, and confirms. The confirm shows what an agent there
  will run: the command line (or the url), the literal env / header values,
  the secret key names (never their values), and each file it writes, with
  "replaces" for an entry of that name and "laid out again" when the write
  changes the file's whitespace. Then it writes each ticked target: claude user
  scope (`~/.claude.json` `mcpServers`), codex (`~/.codex/config.toml`
  `[mcp_servers.<name>]`), opencode (`~/.config/opencode/opencode.json`),
  `~/.config/mcp/mcp.json`. The ticks are made in the web's Send dialog; the
  PC's confirm lists exactly those files and is a yes / no for all of them.
  **Fail closed:** a file that does not parse, or a JSON file with comments,
  is not written. A JSON rewrite goes through `JSON.parse` + `JSON.stringify`,
  so it is planned only once proved whitespace-only: the original text with
  whitespace outside strings removed must equal `JSON.stringify(JSON.parse())`
  (a duplicate key, an integer past 2^53, a `\u` escape, `1.0` all refuse it,
  as review round 1 found the read-back check could not see them). TOML is
  appended as a new table, then re-parsed and checked to be the old document
  plus exactly that entry; an existing different entry in a TOML file is not
  replaced (named for the user to edit). Written by temp file + rename at a
  symlink's target, mode kept, `0600` for a new file, each file planned again
  after the confirm (an agent rewrites its own config meanwhile; only a change
  to this server's entry refuses). An entry that runs the same thing is
  `unchanged`; a different one needs `overwrite`. A server that is off on the
  hub is written with codex's and opencode's `enabled = false`, and not at all
  into claude or `mcp.json`, which have no switch.
- On the hub's own machine the same code runs in-process with no confirm: the
  click in the hub's UI is the owner's act (as `pcskills.*`).

**Hub** (`apps/hub/app/(mcp)/lib/mcp-pc.ts` with a narrow deps object,
`mcp-pc-wiring.ts` for the relay seams, published by `server.ts` as
`__AGENTBOX_HUB_MCP_PC`; `hub-backend.ts` untouched). The machine list is the
skills one (`GET /skill-machines`). Routes in `packages/hub-api/src/mcp.ts`:

- `GET /mcp/machines/{id}/compare` -> `{machine, error?, rows, outOfSync,
  skipped, grants?}`; a row is `{name, status, differs?, pcUnreadable?, agents, hub?: {placement,
  enabled, version, transport, target}, pc?: {transport, target, file,
  secretKeys, placement}}` (`target` is the command line or the url, as the
  Server column shows it). `unknown` rows (hub only) when the PC can not be
  asked. Same guard as the skills compare (owner, admin token, or that device).
- `POST /mcp/machines/{id}/pull {names}` -> per name `imported | unchanged |
  failed`. Only the shape (transport, command, args, url, env, headers), the
  agents and the secrets come from the machine's answer, and they must match
  the last comparison of that machine (shape and value digests, kept 15 min in
  hub memory), else the pull asks for a fresh compare. Placement, pin, policy,
  enabled, timeout and owners are the hub's: a server it already has keeps
  them; a new one gets the seed's default placement, decided on the hub, and
  nothing else (review round 1: a device answering `placement: hub` with an
  internal url and `tools.allow: ['*']` would otherwise have the hub call it).
- A device action the hub gives up on (20 s compare, 3 min pull / send) is
  withdrawn with an `AbortSignal` through `hostReach.request({signal})`, for
  skills too: one still parked behind a confirm never runs. One the PC already
  took and is asking about runs on if answered within the PC's 2 min TTL
  (backlog: a `pcmcp` cancel that closes the PC's open confirm).
- `POST /mcp/machines/{id}/send {names, targets, overwrite?}` -> per name
  `{status: sent | failed, targets: [{target, file, status, reason?}]}`.
  Refused before anything is sent when a referenced secret is not set.
- Both writes: the owner only (the skills `machineAct` guard).

**Web** (`/settings/mcp`, components in `apps/hub/app/(mcp)/components/`):
the table, search, Agent and Placement filters, machine selector, amber
banner with _Sync all_ (local-only pulled, hub-only sent to the targets its
agents name; `differs`, a server off on the hub and one that would replace an
unreadable entry on the PC are left for the row), PC
actions off with "<machine> offline". Add server modal (JSON or form; a
credential in a plain field comes back as the hub's 400, shown inline; _Test_
saves a disabled copy first, tests, then enables on save). Drawer: Secrets,
Connect, Tools (hub placement; `box` gets one line, `pc` points at
`agentbox mcp grant`), Where it applies (`/skill-bindings?kind=mcp`), Activity,
and for `pc` the device, its state and the grant command.

## Phase 4 implementation notes

Written before coding (2026-12-07); kept current as the work lands.

**One PR** (`feat/mcp-p4`): the request parser in core, the `agentbox.yaml mcp:`
key, the hub's request store and routes, the approvals, the create gate in the
CLI, `agentbox mcp requests|approve|decline|secret`, the web Requests list and
the docs.

**What a request is.** One server a project asks for, from three places, read
on the PC that runs the create (the hub has no checkout of a local create, and
a hub-routed create reads its config on the PC too):

- `.mcp.json` at the project root (`mcpServers`, claude's shape);
- claude's `~/.claude.json` `projects[<projectRoot>].mcpServers`;
- `agentbox.yaml mcp:` (top file and its `include:`s), a list whose items are
  either a library server's name (`- linear`: bind it) or an entry in the
  `.mcp.json` shape with a `name` (`- name: docs`, `url: ...`). Parsed in
  `@agentbox/ctl` (`mcp-spec.ts`, like `tools-spec.ts`), so `ctl validate` in
  the box knows the key.

The first source to name a server wins, in that order (`agentbox.yaml` first),
and a second, different definition under the same name is reported and dropped.

**Parsing (core, `packages/core/src/mcp/requests.ts`, pure, used by the CLI and
re-run by the hub).** An entry becomes an `McpServerInput` with `source: {kind:
'project', repoKey}`:

- `${VAR}` anywhere in an `env` or header value turns that value into `{secret:
  <the env or header key>}`: the reference is kept, never expanded from the
  PC's env (Phase 1 rule), and the key is reported as needed. `${VAR}` in the
  command, args or url refuses the entry (a value there is plain to every box).
- A literal value that looks like a credential (core's key and value rules,
  `mcpPlainSecretProblem`) refuses the entry with the reason, as the library
  does; the value never leaves the PC: the CLI sends only parsed requests.
- Placement is decided as the seed scan decides it (a url is `hub`, a
  localhost url or a host-only command `pc`, a box runner `box`); the hub
  recomputes it. `pc` still needs `agentbox mcp grant` on the PC that runs it.

**Identity.** A request is `(project repo key, server name)`; its fingerprint is
a sha256 of the canonical request (the parsed definition without `source`, or
`{bind: name}`). The request id is derived from the key, the name and the
fingerprint, so an answer names one exact version: a changed request has a new
id and an answer for the old one is refused.

**Store (hub custody, `mcp/requests/<sha256(repoKey)[:32]>.json`).** One file per
project: `{repoKey, label, organizationId?, requests: {<name>: {id,
fingerprint, request, state: pending|approved|declined, reportedAt,
answeredAt?, answeredBy?}}}`. Custody rather than the project record because
the library and its bindings already live there and the hub of a local create
has no project record for every repo. A report replaces the entry for each
name it carries: same fingerprint keeps its state (an approved or declined
request is not asked again), a new fingerprint is `pending` again. A name the
project stops requesting is dropped from the file (its binding, if approved,
stays: removing a server from a project is a library edit).

**A yes** (`POST /mcp/requests/{id}/answer {approve: true}`):

- a definition whose name is free in the library is stored there with `source:
  project`; a definition whose name holds the same server (equal canonical
  definition apart from source, agents and version) is reused; a library
  server of the same name from this project's earlier approval is replaced;
  anything else under that name (another source, another project) is refused
  as a conflict naming the server, so **a request cannot widen an existing
  server by reusing its name**;
- a bare name binds the library server of that name; one that does not exist
  is refused;
- then the project binding `include` is written (`kind: 'mcp'`, scope
  `project`, the repo key). The answer lists the secret keys the server
  references and the library holds no value for (`missingSecrets`), set
  afterwards with `agentbox mcp secret` or the Settings page.

**Project servers are off everywhere else.** Library servers default to
included (Phase 1), which would hand a project's server to every box. So a
server whose `source.kind` is `project` is included by default nowhere: core's
resolver takes a `defaultExcluded` set and the relay passes these names, so
only the project binding (or an explicit `--mcp <name>`, or a box binding)
brings it in.

**A no** is stored as `declined` with the fingerprint: not asked again until
the request changes. `remember: false` on a no is "not now": the request
stays `pending` (still listed, still an approval) and the next create asks
again. A yes is always for the project (the binding); a one-box yes would need
a box binding written after the box exists, left for later.

**Approvals.** Every pending request is parked in the relay's prompt mailbox as
a `confirm` under the pseudo box id `mcp-request:<id>` with the reporting
organization's id (the create-job pattern), `context.command: 'mcp request
<name>'` and a detail line (project, transport, command or url host, key
names). A yes there is the answer route's approve, a no its remembered no,
and a dismissal (`cancelled`) leaves it pending. The hub re-parks pending
requests at start and after each report or answer, and withdraws a parked
prompt whose request was answered by the route. The tray and the approvals
page show them with no change.

**Routes** (`packages/hub-api/src/mcp.ts`, slice in `apps/hub/app/(mcp)/lib/requests.ts`):
`POST /mcp/requests` (the CLI reports a project's requests, answers each with
its state), `GET /mcp/requests` (`?state=pending` by default, `all`, `?project=`),
`POST /mcp/requests/{id}/answer` (`{approve, remember?}`). All three are member
routes, like approvals: a member may already give a box any library server with
`--mcp`, a project server only reaches that project's boxes, and the library
edit is bounded by the conflict rule above. A box holds no hub credential, so
none of them is reachable from a box (the relay's `/rpc` serves no `mcp.requests`).
`GET /mcp-status` fills `requests: [{name, project}]` from the pending ones.

**The create gate** (`apps/cli/src/lib/mcp/requests-gate.ts`), after the
Phase 1 seed in `agentbox create` and `agentbox <agent>`, before routing, so a
local create and a hub-routed one both go through it against the hub that will
own the box (`resolveHubApiTarget(opts.url)`). Skipped with `--no-mcp`. It reads
the requests, refuses what core refuses (printed by name and reason), reports
the rest, and for each pending one on a terminal (no `-y`) shows name,
transport, command or url host and key names and asks: _Yes, for this project_
/ _No, don't ask again_ / _Not now_. No terminal, or `-y`: nothing is approved,
and one line names the requests and `agentbox mcp requests`. It never fails the
create. `agentbox mcp requests` lists and answers (`approve|decline <name|id>`
as subcommands of it), `agentbox mcp secret <name> <KEY>` sets one key (hidden
prompt or stdin).

**Web.** `apps/hub/app/(mcp)/components/requests.tsx`: the pending requests with
the approval buttons, self-contained against the API until Phase 1b's page
mounts it.

**Review of Phase 4 (as built).**

- **Requests are per organization.** The file is keyed by `(organizationId,
  repoKey)` and the request id includes the organization, so another
  organization's creates of the same repo never see, answer or reset them;
  `GET /mcp/requests`, the answer route and `mcp-status` read the caller's
  organization only. Bindings and the library stay hub-wide, as they were.
- **A replacement keeps the library's decisions and drops the keys.** When a
  yes replaces this project's earlier version, what runs (transport, command,
  args, url, env, headers, placement) comes from the request; `enabled`, the
  tool policy, `timeoutMs`, `agents` and (for `pc`) `pcHostId` stay; every
  stored secret value is removed, so an admin-set key never follows a server
  a member re-pointed to another url or command. The answer lists them as
  missing.
- **An answered request survives a report that lacks it.** What a project asks
  for depends on the PC (claude's per-project servers), so a report drops only
  the pending requests it no longer carries; an approved or declined one stays.
- **The binding is written before the library server**, so a failed bind leaves
  no unbound server behind.
- **Left as is:** a yes from the approvals mailbox records no `answeredBy` (the
  mailbox's resolution carries no user); a dismissed approval stays pending and
  is parked again at the next report, answer or hub start.

**Review of #698, round 1 (as built).**

- **Who may replace a server.** A project server's source records the
  organization whose yes added it (`source.organizationId`). A yes replaces it
  only when the request is the same project and organization, nothing else
  binds it (another project, a workspace, a box, the global scope: their boxes
  would run the new command unasked), and no admin has changed what it runs:
  an admin `PUT`, or a `PATCH` of transport, command, args, url, env, headers,
  placement or `pcHostId`, sets `source.edited` (`markMcpServerEdited`), after
  which only the library changes it. Each refusal is a `conflict` naming why.
- **Which projects a member may answer for.** The repo key in a report is the
  caller's word, so the answer (route and approval) checks it: an admin always;
  a member only for a project the hub knows in their organization, read from
  two records: the relay box store (a box of that organization whose
  `repoKey`, or `repoKey(originUrl)`, matches, in any state) and the repo
  projects file (`POST /projects/repo`, which `agentbox hub project push`
  writes). Not the checkouts registry: it is keyed by machine, with no
  organization. A member's first create of a repo the hub has never seen waits
  for an admin, or for a box of it.
- **No credential reaches the hub before a yes.** The request rules are now the
  seed's: an env value or header whose key is secret-named, whose value looks
  like a token or a credential, or an `Authorization` / `Cookie` header, becomes
  `{secret: KEY}` and its value is dropped on the PC; the hub's parse applies
  the same rule to whatever a client sends. A credential in the command, args or
  url still refuses the entry.
- **`Bearer ${TOKEN}`.** No prefix support: a header secret holds the whole
  header value, and the docs and the answer say to set `Bearer <token>`. One
  rule for every consumer (hub upstream, box writer, PC) at no code cost.
- **Approvals answer through the request logic.** `POST /approvals/{id}/answer`
  for an `mcp-request-*` prompt runs `answerMcpRequest` (who may answer,
  conflicts), records `answeredBy`, returns the error to whoever answered and
  `missingSecrets` in its body; a dismissal still only dismisses. Deleting a
  library server sets every approved request naming it back to pending.
- **Keys by role.** The answer carries `canSetSecrets`; the CLI prints the
  command for an admin and "a hub admin sets its keys" for a member.
- **Control characters** (and bidi overrides) are replaced in everything a
  prompt or approval shows from a repo (`printableMcpText`).

**Rebased on Phase 1b (#697).** `McpRequests` fills the slot 1b left in
`components/requests.tsx`, which `mcp-page.tsx` renders above the table:
pending requests with Approve / Deny / Not now, refreshed every 15 s.

## Phase 5 implementation notes

Written before coding (2026-12-07); kept current as the work lands. Web and API
half only (`feat/mcp-p5`); the tray half is done on the Mac against the
contract below. Phase 1b's Settings page and Phase 4's requests are separate
branches and are not touched.

**What "behind" means for a box.** The relay records the set it last served a
box (`boxes/<id>/mcp.json`, `{name: {version, placement}}`) on every
`mcp.servers`. Phase 1 compared each held server's version with the library's.
That misses the case this phase exists for: a binding turned off for one box
changes no version. So `behind` is now drift between the served record and the
set the box would get now, resolved hub-side with the relay's own resolver
(`resolveBoxMcp` over the box's registration: create-flag selection, project,
workspace, owner):

- held and no longer resolved (turned off, unbound, disabled, deleted): behind;
- resolved and not held (newly bound): behind;
- held and resolved: behind when the placement changed, or, for a `box`
  server, the version changed (a `hub` / `pc` server is reached by name, so a
  rotated key there changes nothing in the box).

A box with no record (never pulled from this hub) is behind on everything it
would get; only "never pulled and nothing to get" is level (review round 1). A
box with no registration on this hub falls back to the version comparison. The library
listing and bindings are read once per listing, not once per box.

**Where it runs.** The resolver lives in `@agentbox/relay`, which the Next route
chunks cannot import, so the box side of MCP is a backend slice,
`apps/hub/app/(mcp)/lib/box-mcp-backend.ts` (`createBoxMcpBackend`, narrow
deps: custody, the registration reader, live box ids, the provider's state
probe and exec, the audit ring), spread into `HubBackend` by `hub-backend.ts`.
It serves `Box.mcpServers`, `GET /boxes/{id}/mcp`, the sync and
`mcp-status.boxes`.

**Routes** (contract in `packages/hub-api/src/boxes.ts`, `boxes.mcp`, beside
`boxes.skills`):

- `GET /boxes/{id}/mcp` (member, the box's organization as every box route):
  `{boxId, library, recordedAt?, servers: [{name, placement, held, wanted,
  version?, current?, behind, enabled, binding: include|exclude|null,
  lastCall?: {at, tool, decision, durationMs, error?}}]}`. Lists the servers
  the box holds plus every library server its owner can use, so the page can
  turn one on. No definition field beyond name and placement (no url, command,
  env or header names), no secret state. `lastCall` comes from the hub's audit
  ring (in memory, last 200 calls per server, `hub` and `pc` placement only;
  a `box` server runs in the box and is not audited), filtered to the box.
- `POST /boxes/{id}/mcp/sync`: `agentbox-ctl mcp sync --json` over
  `Provider.exec`, as the skills sync runs `agentbox-ctl skills sync`: docker
  exec on docker, SDK or SSH on every cloud provider. The box then pulls over
  its own relay channel (`/rpc` on docker, the cloud executor elsewhere; both
  call `mcpRpc(reg)`, so both rewrite the served record). `{boxId, status:
  synced|failed|not-running, detail?}`; a box that is not running is not woken.
  A stopped box re-reads its set when its ctl daemon boots; a paused one does
  not (pause freezes the daemon, resume does not restart it), so the hub syncs
  a box after every resume it makes (lifecycle start / resume and
  `ensureBoxRunning`, through `globalThis.__AGENTBOX_HUB_BOX_RESUMED`; best
  effort, logged, never failing the resume). `Provider.exec` takes no abort
  signal, so a sync that timed out may still run in the box: a second sync of
  that box is refused until its exec ends. Box-supplied text (`detail`, names)
  is stripped of control characters by the hub and again by the CLI. **Member**, unlike the skills sync (admin): it
  applies only what the bindings already decide, the same thing
  `agentbox-ctl mcp sync` in the box shell does.
- `GET /mcp-status` `boxes: [{boxId, behind: [name]}]`: **running** boxes of
  the caller's organization (the box list it reads is the one `/boxes` serves)
  with a non-empty drift. A paused or stopped box needs no person: it syncs
  when it is resumed or started.
- Box-scope on / off / inherit: the existing `PUT /skill-bindings?kind=mcp&scope=box&scopeId=<id>`
  (admin). `GET /skill-bindings/resolve` gains `kind=mcp` for the create
  modal's preview (rows carry `placement`).

**Web.** `apps/hub/app/(boxes)/components/mcp-panel.tsx`, an **MCP servers**
section under Skills on the box page, built like the skills panel: one row per
server with a placement chip, held / behind / not in box, the last call,
on / off / inherit (admins), and _Sync now_ (members). The create modal gets an
**MCP servers** checkbox group beside Skills, prefilled from the resolve
preview and mapped to `opts.mcp` with the skills rules (untick only: `exclude`;
tick one the bindings leave out: `include` the full list; none: `none`).

**CLI.** `agentbox mcp sync <box>` (the owning hub's sync route) and an MCP
section in `agentbox status <box>` (the owning hub's `GET /boxes/{id}/mcp`,
best effort: a hub that is unreachable or older prints nothing).

**Tray contract** (for the Mac half): `Box.mcpServers: [{name, placement,
behind?}]` for the disabled `MCP: linear (Hub), figma (PC)` line;
`GET /mcp-status` `boxes[].behind` for the `MCP behind: a, b` line (it includes
servers the box is about to gain, which `Box.mcpServers` does not list);
**Sync MCP servers** → `POST /boxes/{id}/mcp/sync`, `not-running` shown as
information.
