<!-- Generated from apps/web/content/docs/(extend)/mcp-clients.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Connect agents to the hub (MCP)

Let Claude Code, Codex, OpenClaw or claude.ai use your hub's MCP server by signing in as you, and revoke them from Settings

The hub runs an MCP server at `<hub>/api/mcp`. Through it an agent can search past sessions, read
the agents' memory and the skills library, and [launch and drive boxes](cli.md#boxes-for-agents-on-your-pc-mcp).
There are two ways to connect an agent to it:

- **On a PC enrolled with `agentbox hub login`** (or the hub's own machine), register `agentbox mcp`.
  It reads the PC's credential when it runs, so there is nothing to sign in to:

  ```bash
  claude mcp add agentbox -- agentbox mcp
  ```

- **Anywhere else** (another computer, a bot, claude.ai), connect to the URL. The client opens the
  hub in a browser, you sign in as yourself and approve it, and from then on it acts as you. This
  page covers this way.

## Connect a client

Open **Settings > MCP clients** in the hub: it shows the lines below with your hub's URL filled in.

| Client                    | Command                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code               | `claude mcp add --transport http agentbox https://<hub>/api/mcp`, then `/mcp` (or `claude mcp login agentbox`)                                 |
| Codex                     | `codex mcp add agentbox --url https://<hub>/api/mcp` (it starts the sign-in; over SSH, `codex mcp login agentbox --no-browser`)                |
| OpenClaw                  | `openclaw mcp set agentbox '{"url":"https://<hub>/api/mcp","transport":"streamable-http","auth":"oauth"}'`, then `openclaw mcp login agentbox` |
| claude.ai, the Claude app | Settings > Connectors > Add custom connector, with `https://<hub>/api/mcp`                                                                     |

The browser opens the hub's **Connect an MCP client** page (after sign-in, if you are signed
out). It shows:

- the client's name, as it registered itself;
- **where the browser goes back to**: a program on your computer (`localhost:<port>`) for a CLI,
  or a website for a web app. Allow only a request you just started;
- what it may do, which you can narrow:

| Scope     | Tools                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------- |
| Read      | `sessions_*`, `memory_*`, `skills_*`, `boxes_list`, `box_get`, `projects_list`, `job_get`, `approvals_list` |
| Run boxes | `box_create`, `box_start`, `box_stop`, `box_pause`, `box_resume`                                            |

Read also lets a client propose a memory change or a skill (`memory_propose`, `skills_propose_install`); a proposal writes nothing until a person approves it in the hub. No scope destroys a box. A client sees only the tools its scopes allow; calling another one
answers which scope it needs.

A connected client acts as **you, with your current role**, in the organization you were in when
you approved it: a box it creates is yours, and if your role changes or you are removed from the
hub, it changes or stops with you. It can use the MCP server only, never the rest of the API.

## See and revoke clients

**Settings > MCP clients** lists the clients connected as you, with what they may do, where they
return to and when they were last used. **Revoke** takes effect on the client's next call: it is
refused, and it cannot refresh its sign-in. An owner sees and revokes everyone's.

Connecting the same client again (for example `claude mcp login` a second time) replaces its
previous sign-in rather than adding a second one.

## What the hub needs

- **A URL the client can reach.** A local hub (`127.0.0.1:8787`) serves clients on the same
  computer only. For other computers and for claude.ai, use a [deployed hub](deployed-hub.md)
  or `agentbox hub expose`. The hub names itself by `BETTER_AUTH_URL` when it is set (every
  deployed hub), else by the address the client used.
- **Someone to sign in.** On a hub with users, each person approves their own clients. On a local
  hub without users, the browser that opens the page needs the hub cookie (open the hub once with
  `agentbox hub`), and the client acts as the hub's operator.

## For client authors

The hub follows the MCP authorization spec. An unauthenticated `POST /api/mcp` answers `401`
with `WWW-Authenticate: Bearer resource_metadata="<hub>/.well-known/oauth-protected-resource/api/mcp"`.

| Endpoint                                      | What it is                                                     |
| --------------------------------------------- | -------------------------------------------------------------- |
| `GET /.well-known/oauth-protected-resource`   | RFC 9728 metadata (also under `/api/mcp`)                      |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 metadata                                              |
| `POST /api/oauth/register`                    | Dynamic client registration (RFC 7591), public clients only    |
| `GET /oauth/authorize`                        | The consent page: authorization code with PKCE `S256` required |
| `POST /api/oauth/token`                       | `authorization_code` and `refresh_token` grants                |
| `POST /api/oauth/revoke`                      | Token revocation (RFC 7009)                                    |

Redirect URIs are `https`, or `http` on `localhost` / `127.0.0.1` with any port (RFC 8252). Access
tokens last an hour. Refresh tokens rotate on every use and last 30 days from the last one; a
refresh token presented twice revokes the grant. A registration that never gets approved is
dropped after a day. The `resource` parameter (RFC 8707), when sent, must name `/api/mcp`.
