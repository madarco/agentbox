# MCP servers

Give the agent in every box your MCP servers, with each key only in the one process that needs it, or kept on the hub entirely

Your agents on your PC use MCP servers: Linear, Notion, a database, a local `npx` tool. AgentBox keeps a library of them on the hub and hands each box the servers it should have. The box never receives the MCP settings from your PC's agent configs, and an API key lives only in the one server process that needs it.

Each server has a **placement**, which decides where it runs and where its credentials live:

| Placement | For                                         | Where it runs                                  | Its key in the box      |
| --------- | ------------------------------------------- | ---------------------------------------------- | ----------------------- |
| `box`     | portable stdio servers (`npx`, a binary)    | in the box                                     | yes, that server's only |
| `hub`     | remote servers (HTTP or SSE), OAuth servers | upstream, called by the hub with the real auth | no                      |
| `pc`      | servers that only work on your computer     | on your PC, started by your AgentBox relay     | no                      |

## How a box gets its servers

1. The hub keeps a **library**: one definition per server (command or url, plus env and headers), with each secret value stored apart from the definition and never shown again.
2. Each box gets the servers its **bindings** allow (all of them by default, except a server a [project request](#project-requests) added, which only its project's boxes get), narrowed by `--mcp`, `--skip-mcp` and `--no-mcp` at create.
3. Every agent in the box has one MCP entry called `servers`, the same in every box, which starts that box's servers on demand. Claude, Codex, OpenCode and Antigravity all get it (Antigravity in the box's `~/.gemini/config/mcp_config.json`, which holds only that entry: the servers in your own Antigravity config never reach a box); it needs no launch flag, so it works for an agent you start by hand in a box shell too. The tools show up as `mcp__servers__<server>__<tool>` in Claude.
4. When a server starts, its secret values come over the box's relay and live in two places only: that server's own environment, and a `0600` file on a tmpfs (`/run/agentbox/mcp/` or `/dev/shm/agentbox-mcp/`) that is removed when the agent's session ends. They are never in an agent config file, a command line, a log, or a checkpoint of the disk.

Pi has no MCP client, so it gets none.

## Uploading your PC's servers

The first `agentbox create` (or `agentbox <agent>`) against a hub whose library is empty offers to upload the MCP servers from your PC's own (user-scope) configs:

- `~/.claude.json`, user scope
- `~/.codex/config.toml`
- `~/.config/opencode/opencode.json` and `opencode.jsonc`
- `~/.config/mcp/mcp.json`

It lists what would go up (server names, how each runs, and the names of their keys, never the values) and asks. Without a terminal, or with `-y`, it uploads nothing and points you at `agentbox mcp`; `--no-mcp` skips the offer.

A project's `.mcp.json` and Claude's per-project servers are never uploaded on their own: they come from whatever repo you have checked out. They are [project requests](#project-requests) instead, asked about at create; you can also upload one you trust from the `agentbox mcp` table, which shows them too.

Env values and headers that look like credentials go into the hub's secret store: keys named like `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*` or `Authorization`, and values that look like tokens. Everything else stays in the definition as plain text.

A secret is never allowed in a plain field (the command, its arguments, the url, or a plain env value or header). These are refused, by name, with the reason:

- a value after a secret-named flag or key: `--token abc`, `--api-key=...`, docker's `-e API_KEY=value`
- a known token format anywhere: `ghp_...`, `github_pat_...`, `sk-...`, `xoxb-...`, `glpat-...`, an AWS access key
- an `Authorization:` header or a `Bearer` / `Basic` credential in an argument
- a password in a url (`postgresql://user:pass@...`), or a secret-named url parameter (`?apiKey=...`)
- a `${VAR}` in the command, its arguments or the url

A bare variable name is fine (`docker run -e GITHUB_PERSONAL_ACCESS_TOKEN ...` passes the name, not the value), as are project refs, ids and paths. Pass a credential through an env variable or a header instead. Names are lowercased and may not contain `__`. Two different servers that end up with one name are reported, and the second is left out.

Each server gets a default **placement**, which you can change:

| The server                                                                                           | Placement | Why                                  |
| ---------------------------------------------------------------------------------------------------- | --------- | ------------------------------------ |
| stdio, run with `npx`, `node`, `python3`, `docker` (or a Linux path)                                 | `box`     | It runs the same in a box            |
| stdio, run with `uvx` / `uv`, an app under `/Applications`, a home path (in the command or its args) | `pc`      | The box image does not have it       |
| a `url` on localhost                                                                                 | `pc`      | It is a server on your PC            |
| any other `url`                                                                                      | `hub`     | So the token can stay out of the box |

An absolute path to a runner (`~/.nvm/versions/node/v22/bin/npx`) is stored as the runner's name.

After the first offer, a create never asks again: add servers with `agentbox mcp`.

## Project requests

A repo can ask for MCP servers, but it can't give itself one. Three places ask:

- the project's `.mcp.json` (`mcpServers`, Claude's shape);
- Claude's per-project servers on your PC (`projects["<folder>"].mcpServers` in `~/.claude.json`);
- the `mcp:` key in `agentbox.yaml` (and the files its `include:` names): a server already in the hub library, by name, or a server entry in the `.mcp.json` shape with a `name`.

```yaml
mcp:
  - linear # bind the hub library's linear server
  - name: playwright
    command: npx
    args: [-y, '@playwright/mcp']
  - name: docs
    url: https://docs.example.com/mcp
    headers:
      Authorization: 'Bearer ${DOCS_TOKEN}'
```

When one name appears in more than one place, the first wins, in that order.

`agentbox create` and `agentbox <agent>` read these on your PC, before the box is made. They send them to the hub that will own the box (the local one, or your control box) and ask about each new or changed request:

```text
docs  http  docs.example.com  (hub)  keys: Authorization
from agentbox.yaml
Give this project's boxes the MCP server docs?
  Yes, for this project / No, don't ask again / Not now
```

- **Yes** adds the server to the hub library and binds it to this project (a project binding, `kind=mcp`). Boxes of this project get it; no other box does unless you bind it there. If the server reads keys, the answer names them. An admin sets each one with `agentbox mcp secret <name> <KEY>`, or in the server's Secrets on the hub (setting keys needs an admin). A header key holds the whole header value: for `Authorization: "Bearer ${DOCS_TOKEN}"`, set `Authorization` to `Bearer <token>`.
- **No** is remembered: it isn't asked again until the request changes.
- **Not now** leaves it pending; the next create asks again.

Without a terminal, or with `-y`, nothing is approved: one line names the requests and `agentbox mcp requests`. `--no-mcp` skips the question. A project with no git remote can't have project bindings, so its requests are only named.

The rules that keep a repo from reaching your secrets:

- A `${VAR}` in an env value or a header stays a reference. The value is never read from your environment; the server gets a secret named after that env key or header, which you set in the library.
- A credential written into an env value or a header (`"API_KEY": "sk-..."`, a secret-named key such as `SERVICE_KEY`, a `Cookie` or `X-Auth-Key` header, a value shaped like a token) is turned into a key to set, the same way: the value never leaves your PC. A credential in an argument or the url refuses the request, with the reason.
- A `${VAR}` in the command, its arguments or the url refuses the request.
- A request can't change a server someone else put in the library. When the library already has a server of that name with a different definition, a yes is refused as a conflict; rename the server in the project's file. A project can only replace a server it added itself (in the same organization), while nothing else binds it (another project, a workspace, a box, or every box), and until an admin changes what it runs; otherwise the yes is a conflict that says why. A replacement keeps the server's on/off switch and tool policy, but its stored keys are dropped and must be set again, so a key never follows a server to a new command or url.
- On a hub with members, a member answers only for a project the hub knows in their organization: one with a box there, or a repo project registered with `agentbox hub project push`. Anything else waits for an admin.
- A request sets only the command or url, args, env and headers. The hub decides placement by the default rules above. A `pc` server still needs `agentbox mcp grant` on that PC.

Every pending request is also an approval, on the hub's approvals page and in the tray, and is listed above the table on Settings > MCP servers: Approve answers yes, Deny answers no, and dismissing it leaves it pending. An approval that a conflict refuses says why, where you answered. When an admin removes a server from the library, the projects that asked for it are asked again.

```bash
agentbox mcp requests [--state pending|approved|declined|all] [--project <repoKey>] [--json]
agentbox mcp requests approve <name|id> [--project <repoKey>]
agentbox mcp requests decline <name|id> [--project <repoKey>] [--not-now]
agentbox mcp secret <name> <KEY> [--stdin | --remove]
```

## `agentbox mcp`

On a terminal, `agentbox mcp` opens one table of your PC's servers next to the hub's: **On both**, **Only on this PC**, **Only on the hub**, or **Differs**. Upload the ones the hub lacks (with their keys), or pick a row to change its placement, turn it off for every box, or remove it with its keys.

```bash
agentbox mcp                     # the table (on a terminal)
agentbox mcp ls [--json]         # the same, printed
agentbox mcp add fake --command node --arg /workspace/tools/server.mjs --secret API_KEY=...
agentbox mcp add notion --url https://mcp.notion.com/mcp --secret Authorization='Bearer ...'
agentbox mcp add db --json '{"command":"npx","args":["-y","@acme/db-mcp"]}' --placement box
agentbox mcp test fake           # a box server: every key set, a command the image has
agentbox mcp test notion         # a hub server: started from the hub (see below)
agentbox mcp login notion        # a hub server's OAuth login (see below)
agentbox mcp test figma          # a pc server: started on this PC, grant check included
agentbox mcp grant figma         # let a pc server run on this PC (see below)
agentbox mcp rm fake [-y]
```

`--secret KEY=VALUE` stores the value write-only; `--env` and `--header` are plain values. `agentbox mcp` spawned by an agent (no terminal) is still the hub's own MCP server for that agent, as before, so an existing `claude mcp add agentbox -- agentbox mcp` keeps working.

## The MCP servers page

The hub web UI's **Settings → MCP servers** page (`/settings/mcp`) lists the library next to one computer's MCP servers, the same comparison as `agentbox mcp`, and manages both. The sidebar item shows how many servers the library holds.

- **The table** has one row per server: how it runs (the command, or the url's host; never an env value), its **Placement** (`Box`, `Hub`, `PC <device>`), the **Agents** whose config on the computer holds it, **Auth** (`Key set`, `Key missing`, `Connected`, `Login needed`, `Expired`), **Status** (`On Hub and <computer>`, `Only on <computer>`, `Only on Hub`, `Differs (what)`), and the row's next step. Search it, or filter by agent and placement.
- **The computer** is picked at the top, among the hub's own machine and your enrolled computers. Only the computer's own (user-scope) configs are compared, as in [Uploading your PC's servers](#uploading-your-pcs-servers). Values are compared without ever leaving their side in the clear: the computer answers each comparison with digests made with a one-time key the hub sends for that comparison. An amber banner counts the servers not in sync, and **Sync all** pulls the ones only on the computer and sends the ones only on the hub (a server that differs is left for its own row: nothing records which side changed last). A computer that is offline turns Pull and Send off.
- **Pull to Hub** reads the server from the computer's config with the seed's rules (credential-looking values become secrets, a credential in a plain field is refused) and stores it with its keys. A server the hub already has keeps its placement, tool policy, PC and on / off. **Send to \<computer\>** asks which configs to write (Claude Code user scope, Codex, OpenCode, `~/.config/mcp/mcp.json`) and writes the server there with its keys. A config that doesn't parse, has comments, or wouldn't survive a rewrite unchanged (a duplicate key, a very large number, an escaped character) is left alone and named, so you add the entry by hand; a rewrite that only changes a file's whitespace layout is done and says so. A different entry of the same name is replaced only with **Replace** (a row that says **Differs**, or one whose name the computer holds in an entry it can't read), and never in Codex's `config.toml` (its comments would be lost). A server that is off on the hub is written switched off for Codex and OpenCode, and not at all into Claude Code's or the shared config, which have no switch; Sync all leaves it out. **Pull to Hub** stores only what the last comparison showed: if the server changed on the computer since, it asks you to compare again. On an enrolled computer, both are confirmed there first, listing the server, what it runs (the command line or url and its plain values), the files and the key names (never the values), and the confirm also shows in **Approvals**; an unanswered confirm counts as a no after two minutes. Comparing, pulling and sending need the owner, as on the [Skills page](skills.md#the-skills-page).
- **Add server** takes a pasted JSON entry (the `.mcp.json` / `~/.claude.json` shape) or a form: transport, command and arguments or url, env or header rows each with a **secret** box, the placement (each says what it means for the key) and, for PC placement, the computer. **Test** (Hub and PC placement) saves the server switched off, then runs `initialize` and `tools/list`, so no box gets it before you **Save**; Cancel removes it again. A credential in a plain field is refused with the hub's reason.
- **A server's drawer** (click its row, or open `/settings/mcp?server=<name>`): the placement and on / off; **Secrets** by name, with set / missing and when, **Replace** and **Remove** (a value is typed, never shown); for Hub placement **Connect** (opens the login in a new tab and turns `Connected` when the hub finishes it), **Test** and **Forget**; **Tools** with an **Allow / Ask / Deny** choice per tool, defaulted from its annotations and saved as the server's tool policy (not for Box placement: those calls never pass the hub); **Where it applies**, the global on / off and every workspace, project and box binding naming it; **Activity**, the last calls with box, tool, decision and time; and for PC placement the computer, whether it is online, whether it has a global grant for this definition (when that computer is the one selected), and the `agentbox mcp grant` command to run there.

## Choosing servers per box

```bash
agentbox claude --mcp linear,fake      # only these
agentbox claude --skip-mcp db          # all bound servers but these
agentbox create --no-mcp               # none
```

The flags are on `create` and every agent command, and are recorded on the box. Bindings per project, workspace or box use the skills bindings routes with `kind=mcp` (`PUT /api/v1/skill-bindings?kind=mcp&scope=project&scopeId=github.com/acme/web`). The order is the same as for [skills](skills.md): box beats the create flags, which beat project, workspace and global.

In the hub's web UI, the create dialog lists the library's servers under **MCP servers**, next to Skills, prefilled from the bindings for the project and workspace. Untick a server to leave it out of this box, or tick one the bindings leave out; an untouched list sends nothing and the bindings decide.

## A box's servers

The box page has an **MCP servers** section: each server with its placement (`Box`, `Hub`, `PC`), whether the box holds it, the box's last call to it (hub and PC servers, since the hub started), and an on / off / inherit choice for this box only. On and off are box-scope bindings, so they beat the create flags and the project, workspace and global bindings; changing one needs an admin.

A change reaches a running box at its next sync. **Sync now** runs `agentbox-ctl mcp sync` in the box (any member may): the box re-reads its set and running agents refresh their tool lists, so a server turned off is gone from the agent without restarting it. A box that is not running is not started: a stopped box reads its set when it starts, and the hub syncs a paused box when it resumes it. From a terminal:

```bash
agentbox mcp sync my-box      # the same sync
agentbox status my-box        # ends with an MCP SERVERS section
```

A server is **behind** when the box's next sync changes it: it was turned off or unbound for the box (removed), newly bound (added), moved to another placement, or, for a `box` server, its definition or key changed. A new key on a `hub` or `pc` server does not make a box behind, since the box reaches it by name. The hub API shows each box's servers as `mcpServers: [{name, placement, behind}]` on `GET /api/v1/boxes`, and the running boxes behind (with the servers each would gain or lose) under `boxes` on `GET /api/v1/mcp-status`. A box that has not read its servers from the hub yet is behind on everything it would get.

## Inside a box

```bash
agentbox-ctl mcp sync         # re-read this box's servers; running agents refresh their tool list
agentbox-ctl mcp test fake    # start one server, initialize it, list its tools
agentbox-ctl mcp run fake     # run one server over stdio (what the `servers` entry does per server)
```

A box stops getting a server once it is removed, turned off, or unbound, at its next `mcp sync` or the next start of an agent.

## What changed for existing boxes

Boxes no longer receive the `mcpServers` from your `~/.claude.json`, the `mcp_servers` from `~/.codex/config.toml`, or the `mcp` table of OpenCode's config, at user or project scope. On docker, the agent config volumes that earlier boxes filled are cleaned once, the next time a box uses them: Claude's `_claude.json` and Codex's `config.toml` keep only AgentBox's own entries. After that, a server you add inside a box (`claude mcp add`, `codex mcp add`) stays.

On the cloud providers, every create removes this PC's MCP servers (by name) from the Codex and OpenCode configs a base baked before this change still carries; servers added inside a box, including on Daytona's shared per-organization volumes, stay. A box created from such an old base or checkpoint is cleaned at create even though its own `agentbox-ctl` is older. Re-baking (`agentbox prepare`) removes them from the base itself.

A `${VAR}` in a server's config (`"GITHUB_TOKEN": "${GITHUB_TOKEN}"`) is filled in from your PC's environment when it is uploaded, and the value is stored as a secret. A server that reads a variable your environment does not set is left out and named. A server turned off on your PC (`enabled = false` in Codex or OpenCode) is uploaded turned off.

## Remote servers through the hub (`hub` placement)

Linear, Notion, Sentry, GitHub's MCP server: anything with a URL can stay out of the box entirely.

> **HOW IT WORKS**
>
> The agent in the box sends `tools/call` to its own MCP entry, which forwards the message over the
> box's relay channel to the hub. The hub holds the server's header token or its OAuth login, makes
> the upstream call itself, and sends back only the answer. The box never talks to the upstream and
> never holds its credentials. The same path works on every provider, and every call is a place for
> a policy check, an approval and an audit line.

### Add a remote server

Add it to the library with placement `hub`: `agentbox mcp add linear --url https://mcp.linear.app/mcp` (a url defaults to `hub`), or through the [hub API](api.md):

```bash
curl -X PUT -H "authorization: Bearer $(cat ~/.agentbox/hub/token)" \
  -H 'content-type: application/json' \
  -d '{"name":"linear","url":"https://mcp.linear.app/mcp","placement":"hub"}' \
  http://127.0.0.1:8787/api/v1/mcp/servers/linear
```

A server that takes a header token keeps it as a secret of the server: the definition names the secret, and the value is written once and never read back by any route.

```json
{
  "name": "sentry",
  "url": "https://mcp.sentry.dev/mcp",
  "placement": "hub",
  "headers": { "Authorization": { "secret": "AUTH" } },
  "secrets": { "AUTH": "Bearer sntrys_..." }
}
```

`timeoutMs` (1000 to 840000) sets how long one call may take; the default is 5 minutes.

### What the hub will reach

The hub calls the server's own URL as you configured it (plain `http` only on `127.0.0.1` or `localhost`). Every other URL it learns from the server during a login (the resource metadata, the authorization server, its token and registration endpoints) must be `https` and resolve to a public address: the hub refuses the cloud metadata service, private networks and its own loopback. It never follows a redirect on a request that carries a token, and drops every header but `Accept` when a redirect goes to another origin. A server's metadata must name the server's own URL as its resource, and the authorization server's metadata must name its own issuer.

### Log the hub in (OAuth)

Most remote MCP servers use OAuth. Log the hub in once per server:

```bash
agentbox mcp login linear
```

This asks the hub to start the login: it discovers the server's authorization server, registers itself as a client when the server allows it, and builds a PKCE authorization URL, which the command opens in your browser. After you approve, the browser returns to the hub, which stores the token and refreshes it when it expires. The command waits until the hub reports the login and then tests the server.

Where the browser returns:

- **A deployed hub** (a control box with its own address) receives the redirect on its public URL.
- **A local hub** receives it on its own port on `127.0.0.1`, which is where your browser is.

If the browser ends on a page that does not load (a hub reached only through a tunnel), paste that page's URL into the waiting command and it finishes the login with it. A server whose authorization server offers no client registration needs a client id set by hand, as the secrets `OAUTH_CLIENT_ID` (and `OAUTH_CLIENT_SECRET`) of the server.

Your agents' own OAuth logins on your PC (claude keeps them in the macOS keychain) are not copied: the hub logs in once on its own.

### Test a server

```bash
agentbox mcp test linear
# ok: Linear 1.0.0, protocol 2025-06-18, 23 tools
```

The hub opens a session with the server's real credentials, lists its tools and closes it. A missing key or login says so, with the command that fixes it.

### Tool policy and approvals

The hub applies a policy to every tool of a `hub` server, set in the server's `tools` lists (tool-name globs, `*` and `?`):

1. `deny` refuses a tool.
2. `allow`, when set, refuses every tool that it and `confirm` do not name. A tool it names is allowed whatever its annotations say.
3. `confirm` asks a person before each call.
4. Otherwise the tool's own annotations decide: a `readOnlyHint` tool runs, a `destructiveHint` tool or one with no hints asks.

The default trusts the server's own `readOnlyHint`. If you do not trust a server to label its tools honestly, list them in `confirm` (or `deny`).

`tools/list` leaves out the tools the policy refuses, so the agent does not see them. An ask is an ordinary approval, labelled `mcp <server>.<tool>` with the call's arguments summarized (cut short, with secret values replaced), in the web UI, the macOS tray and the attached terminal. A refused call returns a tool error the agent can read. `box.autoApproveSafeHostActions` never answers an MCP ask: a read-only tool asks only when you listed it in `confirm`, which means you want a person. `box.autoApproveHostActions` answers every ask, as it does for every host action.

The policy and the approvals cover tool calls. The other requests an agent can send, such as `resources/read`, `prompts/get` and `completion/complete`, are forwarded to the server as they are, with no policy check and no audit line. A server that does something with side effects through them is not gated.

### Audit

Every forwarded tool call is recorded with the box, the tool, the decision and the duration, never its arguments or result: on the box's event stream and at `GET /api/v1/mcp/servers/{name}/calls`.

## Servers on your PC (`pc` placement)

Some servers make sense only on your own machine: a desktop app's local server (Figma, Blender, an Office add-in), 1Password, a database on your `localhost`, a filesystem server pointed at your folders. With placement `pc`, the agent in the box calls the server as if it were local, and your PC runs it.

> **HOW IT WORKS**
>
> The agent sends `tools/call` to its MCP entry in the box, which forwards the message over the
> box's relay channel. On a local hub the relay is on your PC already and runs the server itself. On
> a [deployed hub](deployed-hub.md), the hub parks the message for your PC, exactly as it does
> for [host tools](host-tools.md), and your PC's relay runs the server and sends the answer back.
> The box never holds the server's credentials, and never chooses which PC runs it.

### Add it and pick the PC

Add the server to the library with placement `pc` (from the `agentbox mcp` table, or by hand):

```bash
agentbox mcp add figma --json '{"command":"npx","args":["-y","figma-developer-mcp","--stdio"]}' --placement pc
```

By default the server runs on the PC each box was created from. To pin it to one machine, set `pcHostId` to an id from `GET /api/v1/skill-machines` (an enrolled PC, or the hub's own machine when the hub runs on a PC). The hub refuses an id it does not know, and `GET /api/v1/mcp/servers` reports the pinned PC with `pcHost: {id, label, online}`.

On a deployed hub, a box reaches a PC only when it has an owner (it was created by a signed-in person) and the PC is that person's, or the computer the box was created from. A deployed hub never runs a `pc` server on its own machine.

### Grant it on the PC

A server in the library is only a request. It runs on a PC only after **that PC** grants it, like a [host tool](host-tools.md#granting-a-tool). On the PC, in the project folder:

```bash
agentbox mcp grant figma            # this project's boxes
agentbox mcp grant figma --global   # every project's boxes
agentbox mcp grants                 # what applies here
agentbox mcp revoke figma
```

`grant` reads the definition from the hub, shows everything that will run and what it receives, and asks before it writes (`--yes` skips the question). The grant lives in a file on that PC only: `~/.agentbox/projects/<project>/mcp.yaml`, or `~/.agentbox/mcp.yaml` for `--global`. The relay reads it again on every call, so a grant or a revoke applies at once.

Your PC checks the definition's shape itself (the same rules as the hub's library) before it pins or starts anything, and refuses one it does not accept. The grant **pins** the definition as you saw it: the command and its arguments, the url, the literal env and header values, the names of the env keys it takes from your PC, and its tool policy (an empty `allow` list, which allows no tool, counts as a policy). If any of them changes on the hub, your PC refuses to run it until you grant it again, so nobody who can edit the library can turn a granted server into a different program, hand it another of your variables, or loosen its policy.

Some env keys change how a program loads or what it can reach beyond its own configuration: `PATH`, `NODE_PATH`, `PYTHONPATH`, `NODE_OPTIONS`, `JAVA_TOOL_OPTIONS`, `npm_config_*`, `SSH_AUTH_SOCK`, `GIT_SSH_COMMAND`, `GIT_CONFIG_*`, `LD_*`, `DYLD_*` and a few more. A server whose definition sets one runs only when the grant names it: `agentbox mcp grant figma --allow-env NODE_OPTIONS`.

Granting again keeps this PC's own settings from the last grant (allowed env keys, tool policy, working folder) unless you pass a flag that changes them (`--allow-env`, `--clear-allow-env`, `--tool-allow` / `--tool-deny`, `--clear-tools`, `--cwd-checkout` / `--no-cwd-checkout`); `grant` lists what it kept and what changed, `--yes` included. When the definition itself changed, the sensitive env keys you allowed before are not carried over: pass `--allow-env` again.

Without a grant, the agent gets an error that names the PC, the project and the exact command to run there. A grant file that does not parse (or has a key it does not know) fails every call on that PC; the box is told only that a grant file is broken, and `agentbox mcp grants` on the PC names the file and the problem.

### What the server gets on your PC

- **Only the env it needs.** A stdio server starts with a small base from your AgentBox relay's env (`PATH`, `HOME`, `USER`, `SHELL`, the locale, `TMPDIR`, the desktop session variables, the proxy variables, and runtime homes such as `NVM_DIR`), plus the literal values in its definition. Nothing else of your relay's env reaches it. Secret values stored on the hub are **not** sent to your PC: for an env key the definition marks as a secret, your PC supplies the value, from the relay's env of the same name or from the grant:

  ```bash
  agentbox mcp grant figma --env FIGMA_API_KEY='$FIGMA_API_KEY'
  ```

  A value with `$NAME` or `${NAME}` is read from the relay's env each time the server starts, so the token itself does not have to be in the file. The file is written `0600`.

- **An empty folder of its own.** It runs in `~/.agentbox/mcp/cwd/<server>`, not in your checkout: a box can change the checkout's files (`.npmrc`, `node_modules/.bin`, `uv.toml`), and those can change what a pinned `npx` or `uvx` runs. The checkout is still offered as the server's root, so a filesystem server that asks for its roots gets it. A server that needs to run in the checkout gets it with `--cwd-checkout`.
- **One process per box.** Each box gets its own process of each server, and a PC runs at most 32 of them and 16 calls at once (past that, a call fails saying so). A process stops after 10 idle minutes (never in the middle of a call), when the box is destroyed, and when the relay stops; the next call starts it again.
- **Remote servers on your network** (a `localhost` url): your PC's relay is the client. Their headers come from the PC side too, with `--header 'Authorization: Bearer $TOKEN'`. Only the Streamable HTTP transport is supported in `pc` placement.

Its standard error output stays in your relay's log and is never sent to the box.

### Tool policy and approvals

A `pc` server gets the same [tool policy](#tool-policy-and-approvals) as a `hub` server, applied on your PC, plus your PC's own lists, which the hub cannot loosen:

```bash
agentbox mcp grant figma --tool-deny 'delete_*' --tool-allow 'get_*'
```

A tool must pass both. An ask is an approval labelled `mcp <server>.<tool>`: on a local hub it is the box's, as for any host action; on a deployed hub your PC raises it, and it shows both on your PC and in the hub's approvals. A call is audited the same way, at `GET /api/v1/mcp/servers/{name}/calls`.

As for `hub` servers, the policy covers tool calls only: `resources/read`, `prompts/get` and `completion/complete` are forwarded as they are. A notification a box sends (anything but `notifications/initialized` and `notifications/cancelled`) is dropped, so a tool call cannot skip the policy by leaving out its id.

### Check it

```bash
agentbox mcp test figma
```

on the PC starts the server there the way a box would, grant check included, and lists its tools.

### When the PC is off

A call fails at once with an error that names the PC ("runs on PC 'MacBook', which is offline"). It never waits for a timeout. Start AgentBox on that PC (any `agentbox` command starts the relay) and call again. A call that times out is withdrawn: a PC that has not taken it never runs it, a PC that has is told to stop it, and a tool call a PC already took is never handed to it again after its relay restarts. A box that cancels a call (`notifications/cancelled`) stops it too, even while it waits for an approval, which is then withdrawn. When the hub changes the server's definition (a rotated key, say), calls already running finish on the old process before it stops.

### What a hub admin can do with your grants

A grant lets anyone who can edit the hub's library, and any box bound to the server, run that pinned server on your PC, for any box of the granted project (or any project, for `--global`) that the hub routes to you, with the checkout the hub names as its root. They cannot change what runs, what it receives or its policy without your new grant. Grant `--global` only servers you would let any of your boxes use.

## API

The library is under `/api/v1/mcp/` (`GET /mcp/servers`, `GET|PUT|PATCH|DELETE /mcp/servers/{name}`, the write-only `PUT /mcp/servers/{name}/secrets`, and `POST /mcp/seed` for a PC's first seed). Reads are open to members and never include a secret value; writes need an admin. See [API](api.md).

| Route                                          | What it does                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `POST /api/v1/mcp/servers/{name}/test`         | `initialize` and `tools/list` with the hub's credentials                                        |
| `GET /api/v1/mcp/servers/{name}/tools`         | the last tool list with annotations and each tool's policy; `?live=1` (admin) fetches it now    |
| `GET /api/v1/mcp/servers/{name}/calls?limit=`  | the recent calls (the last 200 since the hub started)                                           |
| `POST /api/v1/mcp/servers/{name}/oauth/start`  | start a login: the authorization URL                                                            |
| `POST /api/v1/mcp/servers/{name}/oauth/finish` | finish one from a pasted `callbackUrl` (or `state` and `code`)                                  |
| `DELETE /api/v1/mcp/servers/{name}/oauth`      | forget the hub's login                                                                          |
| `GET /api/v1/mcp-status`                       | the servers that need a key or a login, the pending requests and the boxes behind, for the tray |
| `GET /api/v1/mcp/machines/{id}/compare`        | the library next to one computer's servers (`/skill-machines` lists them); no values            |
| `POST /api/v1/mcp/machines/{id}/pull`          | `{names}`: pull those servers from the computer, with their keys                                |
| `POST /api/v1/mcp/machines/{id}/send`          | `{names, targets, overwrite?}`: write them into the computer's configs named in `targets`       |
| `POST /api/v1/mcp/requests`                    | a create reports its project's requests (member)                                                |
| `GET /api/v1/mcp/requests`                     | the pending requests (`?state=all`, `?project=`)                                                |
| `POST /api/v1/mcp/requests/{id}/answer`        | `{approve, remember?}`: yes binds it to the project; no is remembered (member)                  |
| `GET /api/v1/boxes/{id}/mcp`                   | a box's servers: held, wanted, behind, the box binding, the last call                           |
| `POST /api/v1/boxes/{id}/mcp/sync`             | sync a running box now (members may)                                                            |

Writes need an admin, except the two request routes (any member, like approvals) and a box's sync (any member); comparing, pulling and sending need the owner. No route returns a secret value or a token.
