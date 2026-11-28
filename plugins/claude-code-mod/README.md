# AgentBox mod for Claude Code

Shows your AgentBox boxes inside Claude Code, in the terminal CLI and in the Claude
desktop app's Code tab:

- a row above the prompt with the boxes **this session** launched, then the rest of
  **this project's**, counted by status: working, waiting, idle, approval, paused;
- a status line entry, e.g. `boxes 4 · 1 working · 1 approval`;
- a toast when a box in the project asks for an approval.

It reads the AgentBox hub's REST API (`/api/v1/boxes`, `/managers`, `/approvals`)
every 5 seconds and stays silent while the hub is down or the project has no boxes.
A box belongs to this session when the hub's manager record for the box carries
this Claude session's id; it belongs to the project when its project root, or its
`origin` URL, matches this repository's.

## Options

- `hubUrl` (default `http://127.0.0.1:8787`): the hub to read.
- `tokenPath` (default `~/.agentbox/hub/token`): the file with the hub's Bearer token.

## Develop

```bash
claude plugin validate plugins/claude-code-mod
claude plugin test plugins/claude-code-mod
claude --plugin-dir plugins/claude-code-mod
```

The plan for the next phases (a tray-like pane, launching boxes, a box as a
session) is in `docs/claude-code-mod-plan.md`.
