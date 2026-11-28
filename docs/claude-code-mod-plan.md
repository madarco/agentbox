# Claude Code mod: boxes inside Claude Code and Claude Desktop

A Claude Code mod (a plugin whose hooks module draws into Claude Code's own
interface) that shows a session's boxes where the person already is: the
terminal CLI and the Claude desktop app's Code tab. It is one more hub client,
next to the CLI, the web UI and the macOS tray, and it does no work of its own:
everything goes through the hub's `/api/v1`.

## What a mod can and cannot do (measured against Claude Code 2.1.330)

- **Can** draw: a row in the band above the prompt (`AbovePrompt`), a status
  line entry, toasts and native notifications, a docked pane (a sidebar column
  beside the chat; on desktop also a small widget in the session rail), cards
  under a tool-call row (`ToolUse`), desktop right-click menu rows
  (`ContextMenu`), and slash commands.
- **Can** reach the hub: `$.http.fetch` goes through the host, so
  `http://127.0.0.1:8787` works, and `$.fs` reads `~/.agentbox/hub/token`. A
  fetch resolves only once the body is read, so there is no SSE: the mod polls.
- **Can** tell which session it is in: `$.session.id()` is the Claude session id,
  `$.session.repo()` the repository root and `origin` URL.
- **Cannot** add rows to the desktop app's left sidebar (the session list), or
  start a new desktop or CLI session. `AgentRow` (the subagent list) only relabels
  or hides rows the engine already has; a box cannot be one.

## Scoping

- **Session scope** (the boxes this session launched): the hub's manager record
  carries the Claude `sessionId`; boxes carry `managerId`. So:
  `manager = managers.find(m => m.sessionId === sessionId)`, then
  `boxes.filter(b => b.managerId === manager.id)`.
- **Project scope**: `box.projectRoot === repo.root`, or, for registered/cloud
  boxes with no `projectRoot`, the normalized `box.originUrl` equals the
  normalized `repo.remote`.
- **Per-box status**: not running (`state` paused/stopped/creating/error) wins;
  otherwise the box's agent state from `agentStatus[lastAgent ?? agent].state`
  (`working`, `waiting`, `idle`, `done`, `error`); a pending approval
  (`/api/v1/approvals`, `approval.boxId`) marks the box `approval`.

## Phases

The macOS tray stays the central UI for boxes: this mod is a quick overview
only, so it has no pane, no launch commands and no box-as-a-session work.

### Phase 1: status (done)

`agentbox-status` plugin under `plugins/agentbox-status/`:
- band row above the prompt: this session's boxes by status, then the rest of
  the project's, e.g. `AgentBox  session ● 2 working ● 1 approval  project ● 5 idle`;
- status line: a short count (`boxes 3 · 1 approval`);
- a toast when a new approval arrives for a box in the project;
- polls every 5 s while the session lives; quiet (no band, no status) when the
  hub is unreachable or the project has no boxes;
- `userConfig.hubUrl` (default `http://127.0.0.1:8787`) and `userConfig.tokenPath`
  (default `~/.agentbox/hub/token`).

### Phase 1b: desktop look and activity ticker (done)

- one compact row in footnote-size type: icon, `AgentBox`, a scope switch, the
  counts. The switch is a plain one-glyph Button: `◉` session, `⌂` project, `∀` all;
  a press moves to the next. It starts on `session` when this session
  launched boxes, else `project`, and is kept for the session in `$.state`.
  `project` includes the session's boxes, `all` every box on the hub;
- the AgentBox icon (an `Svg`) and colored status dots on desktop; the terminal,
  which draws no `Svg`, gets a `▣` glyph and the same dots as text;
- on the band's right, the project's latest activity from the workspace timeline
  (`GET /api/v1/workspaces/{id}/timeline`): `git.push` with line counts,
  `pr.opened|ready|merged|closed`, `box.created|ready|failed|paused|destroyed`.
  The workspace is the one whose root, a host's project root, or a project's
  `repoUrl` matches this repo; its items are kept when they name this session's
  manager, a scoped box, a scoped box's `projectId`, or this repo's PRs;
- on desktop, events that arrive after the session started roll in: an `Svg` with
  one CSS animation (slide in from the right, then one line up every 2.6 s, ending
  on the newest), at most 5 per roll. What was already there shows still. The
  terminal shows the newest event as text. An age (`now`, `4m`, `2h`) sits beside it.

A line leads with the box's name. GitHub's PR events carry only the branch,
so the box is found by id, by a live box's branch, or by another timeline item
on that branch that names one; a PR opened from the host has no box and shows
its branch (`PR #541 opened · feat/bench-phase1`).

The timeline has no push channel (the SSE stream carries empty refetch
signals), so new events show up to one poll (5 s) late.

### Phase 1c: install (done)

- The plugin is named `agentbox-status`: the repo root is already a Claude
  plugin named `agentbox` (the host skill), and two plugins of one name clash.
- `.claude-plugin/marketplace.json` makes the repo a Claude marketplace named
  `agentbox` listing it, so `/plugin install agentbox-status --marketplace
  madarco/agentbox` works once the file is on `main`.
- `agentbox install` installs it when the `claude` CLI is present, and
  `agentbox install claude` on its own (`installStatusPlugin` in
  `@agentbox/agent-claude`). Inside a source checkout the marketplace is the
  checkout folder: Claude Code then reads the plugin in place, so an edit reaches
  a session with `/reload-plugins`. Removing a marketplace uninstalls its plugins
  and forgets a disabled state, so a disabled plugin is never touched without
  `--force`, not even to switch its source.

## Open questions

- Remote hub: `hubUrl` + token work as-is against `hub expose`; a remote control
  box's password profile needs the Bearer key, same as the tray.
- A redraw of the band with the same ticker `Svg` must not restart its roll: the
  mod writes state only on change and keys the `Svg` by the newest event id, but
  this is not yet seen on the real desktop app.
