---
name: agentbox-install
description: Install AgentBox on this machine and help the user start a first box. Use when the user asks you to install or set up AgentBox.
---

# Install AgentBox

AgentBox runs coding agents (Claude Code, Codex, OpenCode, Pi, OpenClaw) in isolated boxes. A box runs in Docker on this machine, on the user's own server or on a cloud provider.

Follow these steps in order. If a step fails, stop and tell the user.

## 1. Check the machine

AgentBox needs all three:

- macOS or Linux
- Docker Desktop or OrbStack, running. Check with `docker info`.
- Node 22.12 or newer. Check with `node -v`.

If one is missing, tell the user which one and how to get it. Do not install Docker or Node yourself unless the user asks.

## 2. Install the CLI

Install the package:

```bash
npm -g i @madarco/agentbox
```

Then run the setup:

```bash
agentbox install
```

`agentbox install` checks Docker and builds the box image. The build can take a few minutes. If it fails, show the user the error.

On a Mac, the user can install the menu bar app instead: https://github.com/madarco/agentbox/releases/latest

## 3. Start the first box

Tell the user AgentBox is installed, then start a box when they ask for one. The command opens the agent's session in a terminal, so if your shell is not interactive, give the user the command to run themselves. It runs from the user's project folder:

```bash
agentbox claude
```

`claude` starts Claude Code. Use `codex`, `opencode` or `pi` instead if the user works with that agent. `agentbox openclaw` is different: it starts a box that hosts the OpenClaw service and prints its URL. To start the box on a cloud provider instead of this machine, put the provider first:

```bash
agentbox hetzner claude
```

## 4. Tell the user what they can do next

Give the user these commands:

- `agentbox list` shows their boxes.
- `agentbox attach 1` reopens the agent session in box 1. Ctrl+a, then d, detaches.
- `agentbox git push 1` pushes the commits from box 1. Pushes go through the user's machine, and the user approves them.
- `agentbox destroy` removes a box.
- `agentbox help` lists every command. The docs are at https://agent-box.sh/docs.
