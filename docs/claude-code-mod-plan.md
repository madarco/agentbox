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

### Phase 1: status (done in this change)

`agentbox` mod under `plugins/claude-code-mod/`:
- band row above the prompt: this session's boxes by status, then the rest of
  the project's, e.g. `boxes  this session: 2 working, 1 approval  ·  project: 5`;
- status line: a short count (`boxes 3 · 1 approval`);
- a toast plus a native notification when a new approval arrives for a box in
  the project;
- polls every 5 s while the session lives; quiet (no band, no status) when the
  hub is unreachable or the project has no boxes;
- `userConfig.hubUrl` (default `http://127.0.0.1:8787`) and `userConfig.tokenPath`
  (default `~/.agentbox/hub/token`).

### Phase 2: the tray as a pane

`/boxes` opens a docked pane: the box list scoped by session, then project (a
toggle for all), each row with status, branch, PR, and actions (start/stop,
open web/VNC, push, open in terminal), and pending approvals answered in place
(`POST /api/v1/approvals/{id}/answer`). The widget placement on desktop draws the
Phase 1 counts. Same `/api/v1` routes as the tray; keep the two in step.

### Phase 3: launch

`/box new [name] [--provider …] [-- prompt]` and a desktop right-click row
("Run this in a box") create a box through the hub (`POST /api/v1/…`, the same
path as `agentbox claude`), stamped with this session's manager id so it lands
in session scope. A `ToolUse` card under the Bash row that ran `agentbox claude`
shows that box's live state.

### Phase 4: a box as a session (PoC first)

Goal: a box's agent shows in Claude Desktop as a session under the same project.
A mod cannot create sessions, so this needs a live PoC of:
1. Remote Control started inside the box: does the desktop app list it, and under
   which project (the box's cwd is `/workspace`, so likely a project of its own,
   as an SSH environment is)?
2. A pane hosting the box's terminal through the desktop's `Client` element over
   the hub.

Memory is not at stake either way: claude in a box writes memory to the
hub-owned per-repo directory (`autoMemoryDirectory`), not the desktop project's.

## Open questions

- Remote hub: `hubUrl` + token work as-is against `hub expose`; a remote control
  box's password profile needs the Bearer key, same as the tray.
- Distribution: a marketplace entry (`.claude-plugin/marketplace.json`) in this
  repo, installed with `/plugin install agentbox --marketplace madarco/agentbox`,
  or `agentbox install claude-mod`.
