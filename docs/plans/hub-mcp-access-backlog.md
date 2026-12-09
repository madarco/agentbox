# Hub MCP access: backlog

Open items for [`hub-mcp-access-plan.md`](./hub-mcp-access-plan.md). Newest first within each
section; strike an item through when it lands, with the PR.

## Phase 2 (OAuth clients + page)

- Build it per the plan: store, endpoints, gate credential, scopes on tools, the
  Settings > MCP clients page, the public docs page.
- Decide the hub's public origin for the metadata on a control box behind a tunnel or a
  custom domain (the configured URL; refuse to serve metadata when none is set?).
- DCR rate limit and the 24 h cleanup of clients without a grant (Codex registers one per
  `add` and per `login`).
- Verify claude.ai / desktop "custom connector" against a control box: the redirect is an
  `https://claude.ai/...` callback, so the https branch of DCR validation gets its first
  real client there.
- Verify OpenClaw's MCP client (does it do DCR? does it keep a refresh token?).
- Run a Codex tool call through OAuth (Phase 0 did the handshake only; the box had no
  OpenAI login wired for the PoC home).

## Box tools

- A box created with `agent: "none"` reads back as `agent: "claude"` in `boxes_list`, `box_get` and `GET /api/v1/boxes/{id}` (and the web UI shows Claude Code), while its job says `none`. Pre-existing: the box view falls back to `claude` when the record has no agent (`app/(boxes)/lib/box-view.ts`, the `?? 'claude'` near line 225). Found by the Phase 1 live check; the view should say `none`/`shell`, as the job row does.
- `box_prompt`: no route sends a prompt to a running box's agent. Needs
  `POST /boxes/{id}/agent/message` (the manager's `/managers/{id}/message` is the model:
  tmux paste, `409` when the agent is not reachable), then a tool over it.
- `box_destroy` behind a `boxes:destroy` scope (Phase 2), never on by default.
- `carry:` projects fail from MCP: decide whether `carryYes` / `carrySkip` belong in
  `box_create`, and behind which scope.
- A `job_logs` tool (tail of the create log) so an agent can say why a build is slow without
  polling `job_get` blind.
- `boxes_list` filters by owner (`mine: true`) once the hub has users in most installs.
- Box tools inside boxes (plan, Phase 3), off by default.

## Protocol

- Claude Code 2.1.332 opens with a `server/discover` request (protocol `2026-07-28`) and asks
  `initialize` for `2025-11-25`. We answer `-32601` and `2025-06-18`; both are accepted.
  Add `2025-11-25` to `MCP_PROTOCOL_VERSIONS` once the server is checked against that
  revision's changes.
- The MCP server's `instructions` grew a box-tools paragraph for hub callers. If the tray or
  the agentbox-status plugin ever reads `initialize`, they will see it (neither does today).
