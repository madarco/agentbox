# AgentBox status for Claude Code

Shows your AgentBox boxes inside Claude Code, in the terminal CLI and in the Claude
desktop app's Code tab:

- a row with the boxes **this session** launched, **this
  project's**, or **all**, counted by state: `AgentBox ◉ ● 1 approval ● 2 working`;
  the glyph switches the scope. On the terminal it is a footer under the
  prompt's hint line; in the desktop app, a row above the prompt;
- on the right, the project's latest pushes, PRs (opened, ready, merged, closed)
  and box events, led by the box's name, rolling in as they happen on desktop;
- a menu of the session's and the project's boxes: type `/boxes`.
  A box opens its page in the hub; the menu also opens the hub and its approvals;
- a toast when one of those boxes asks for an approval.

It reads the REST API (`/api/v1/boxes`, `/managers`, `/approvals`) of the hub the
`agentbox` CLI talks to (`agentbox hub target`: your control box when one is
configured, else this machine's hub) every 5 seconds (every 15 against a hub on another machine), and the project's
workspace timeline every 30 (with `sync=false`, so it never starts the hub's GitHub
sync), and stays silent while the hub is down or the project
has no boxes.
A box belongs to this session when the hub's manager record for the box carries
this Claude session's id; it belongs to the project when its project root, or its
`origin` URL, matches this repository's.

## Install

`agentbox install claude` installs it (it is not part of `agentbox install` yet). From Claude Code:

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
