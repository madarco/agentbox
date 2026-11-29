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

### Phase 1: the count band and its menu (done, the first version)

`agentbox-status` plugin under `plugins/agentbox-status/`:
- one row in footnote type, a footer under the prompt's hint line on the
  terminal (`PromptHint`, the engine's own line kept above it) and the band above
  the prompt elsewhere: the AgentBox icon (`▣` on
  the terminal), `AgentBox`, a scope switch, then the boxes in that scope by
  state (`● 1 approval ● 2 working ● 3 idle`). The switch is a plain one-glyph
  Button, `◉` session, `⌂` project, `∀` all; a press moves to the next. It
  starts on `session` when this session launched boxes, else `project`. No row
  when the project has no boxes (unless `all` is chosen) or the hub is
  unreachable. The grey behind the row is the desktop band's own frame. The
  terminal band sat one blank row above the prompt's border, a gap the engine
  owns (a negative margin blanks the band); the footer packs left, since a
  full-width row pushes the hint line's right-hand items (`/rc`) onto a row of
  their own;
- a menu, an inline pane opened with `focus` and `closeOnEscape`: the boxes under
  "This session" and "This project", each a Button that opens its hub page
  (`/boxes/<id>`), then "Open hub", the pending approvals and "Close". `/boxes`
  opens it everywhere (`/agentbox` is
  the host skill's, and a refused registration must not stop the polling).
- Tried and dropped: a `$.ui.status` entry under the input (text only, takes no
  click) with a clickable copy of the count in the prompt's hint line
  (`PromptHint`); it worked, but drew the count twice on desktop. Also tried:
  the counts as the app's own button, a pill; the row's icon then sat high and
  would not centre. A menu row's link: desktop draws only `https:` links as links and the hub is `http:`, so a row
  opens its page with the host's `open` (`xdg-open` on Linux);
- a toast when a new approval arrives for a box in the session or the project;
- reads `/api/v1/boxes`, `/managers` and `/approvals` (about 5 KB) every 5 s
  against a hub on this machine, every 15 s against any other;
- the hub is the one the CLI talks to, from `agentbox hub target --json` (the
  tray's seam; run directly, then through `zsh -lc` for an app with no PATH),
  looked up again a minute after a failed poll and every 10 minutes: with a
  control box configured the boxes live there, and this machine's hub only
  mirrors them with an empty `agentStatus`, which the first version read as
  idle. No `agentbox` CLI: the hub on this machine with `~/.agentbox/hub/token`.
  `userConfig.hubUrl` (empty by default) pins a hub, read with
  `userConfig.tokenPath`;
- a box's state is its own agent's `agentStatus` entry, else the only one
  reported (as the tray reads it); no entry is `running`, not idle. A box is the
  project's when its `projectRoot` is this checkout or its `origin` matches: a
  control box's boxes have the hub's own clone as their root.

### Phase 1b: the activity ticker (done, with lighter polling)

On the right of the Phase 1 row, the project's latest workspace timeline event
(`git.push` with line counts, `pr.opened|ready|merged|closed`, `box.*`), led by
the box's name, found by id, by a live box's branch, or by another item on that
branch; a PR opened from the host shows its branch. The box comes from the hub:
a PR a box opens through the `gh` shim carries its `boxId`/`boxName`, and the
hub's GitHub sync gives a merge the same box when the head branch is a box's or
an earlier event on it names one. Measured 2026-11-29 on the control box: every
box-made PR and its merge named its box; the four without one (#539, #541,
#544, #546) were opened from the host on a branch no box had. The workspace is the one
whose root, a host's project root, or a project's `repoUrl` matches this repo;
its items are kept when they name this session's manager, a scoped box, a
scoped box's `projectId`, or this repo's PRs. On desktop new events roll in as
an `Svg` with one CSS animation (at most 5 per roll); what was there at session
start shows still; the terminal shows the newest as text; an age sits beside it.

Polling: a plugin cannot hold the hub's SSE stream (`$.http.fetch` returns whole
responses), and the full timeline was most of a poll. Measured against a local
hub: boxes 3.0 KB, managers 1.8 KB, approvals 0.02 KB, timeline 25.9 KB
(7.9 KB with `?limit=20`); reading it every 5 s cost about 22 MB an hour per open
session. So the timeline is read every 30 s with `?limit=30&sync=false`: the
plugin never starts the hub's GitHub PR sync (`gh pr list`). A PR a box opens
arrives through the in-box `gh` shim; merges and PRs made outside a box arrive
when another client (the tray, the web UI) starts the sync. New events show up
within 30 s of reaching the hub.

A tried variant (`fb82f7ef`): a card with a tinted event pill and the counts in
a chip; dropped for the row's original look.

Next, if traffic matters on a remote hub: a hub endpoint
(`GET /api/v1/status?repo=&session=`) returning the band's summary already
filtered (counts, approvals, the newest events) with an ETag, so an unchanged
poll is a `304` of a few hundred bytes; the tray could use it too.

### Phase 1c: install (done, dormant)

Dormant while it is test-driven (2026-11-28): `agentbox install` does not
install it, `agentbox install claude` still does but is hidden from
`install --help`, and the public docs page (`integrations-claude-code.mdx`, in
git history at `02b3ffa3`) and its `cli.mdx` mentions are out. To ship it,
restore the page and its `meta.json` entry, the `cli.mdx` lines, the `install`
step calling `installStatusPlugin`, and un-hide the command.

- The plugin is named `agentbox-status`: the repo root is already a Claude
  plugin named `agentbox` (the host skill), and two plugins of one name clash.
- `.claude-plugin/marketplace.json` makes the repo a Claude marketplace named
  `agentbox` listing it, so `/plugin install agentbox-status --marketplace
  madarco/agentbox` works once the file is on `main`.
- `agentbox install claude` installs it (`installStatusPlugin` in
  `@agentbox/agent-claude`). Inside a source checkout the marketplace is the
  checkout folder: Claude Code then reads the plugin in place, so an edit reaches
  a session with `/reload-plugins`. Removing a marketplace uninstalls its plugins
  and forgets a disabled state, so a disabled plugin is never touched without
  `--force`, not even to switch its source.

## Open questions

- Remote hub: resolved through `agentbox hub target`, with its Bearer key, as the
  tray does.
- A PR opened from the host for work a box did (its commits pushed to a new
  branch by the host) names no box, on the timeline or here. Tying it to the box
  would take a hub record of that push (box, branch), from the relay's
  host-side push.
