# AgentBox status for Claude Code

Shows your AgentBox boxes inside Claude Code, in the terminal CLI and in the Claude
desktop app's Code tab:

- a status entry under the prompt with the boxes **this session** launched and the
  rest of **this project's**, counted by state: `▣ 1 approval, 2 working, 3 idle`;
- a menu of those boxes: `/boxes`, or a click on the count in the desktop app.
  A box opens its page in the hub; the menu also opens the hub and its approvals;
- a toast when one of those boxes asks for an approval.

It reads the AgentBox hub's REST API (`/api/v1/boxes`, `/managers`, `/approvals`)
every 5 seconds (every 15 against a hub on another machine) and stays silent while
the hub is down or the project has no boxes.
A box belongs to this session when the hub's manager record for the box carries
this Claude session's id; it belongs to the project when its project root, or its
`origin` URL, matches this repository's.

## Install

`agentbox install` installs it when the `claude` CLI is on your machine; `agentbox install claude` installs it on its own. From Claude Code:

```
/plugin install agentbox-status --marketplace madarco/agentbox
```

## Options

- `hubUrl` (default `http://127.0.0.1:8787`): the hub to read.
- `tokenPath` (default `~/.agentbox/hub/token`): the file with the hub's Bearer token.

## Develop

```bash
claude plugin validate plugins/agentbox-status
claude plugin test plugins/agentbox-status
claude --plugin-dir plugins/agentbox-status
```

The plan, including the parked band and activity ticker, is in
`docs/claude-code-mod-plan.md`.
