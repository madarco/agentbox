---
name: agentbox-install
description: Install AgentBox on this machine and help the user start a first box. Use when the user asks you to install or set up AgentBox.
---

# Install AgentBox

AgentBox runs coding agents (Claude Code, Codex, OpenCode, Pi, OpenClaw) in isolated boxes. A box runs in Docker on this machine, on the user's own server or on a cloud provider.

Follow these steps in order. If a step fails, stop and show the user the error.

Do not run `agentbox install` yourself. It is an interactive setup wizard and refuses to run without a terminal. The commands below do the same setup without prompts.

## 1. Check the machine

- macOS or Linux.
- Node 22.12 or newer. Check with `node -v`.
- Docker Desktop or OrbStack, running. Check with `docker info`.

If Node is missing or too old, tell the user how to get it and stop. If Docker is missing or not running, continue: AgentBox installs without it, but local boxes need it. Tell the user at the end of the install. Do not install Docker or Node yourself unless the user asks.

## 2. Install the CLI

```bash
npm -g i @madarco/agentbox
```

Check that it works with `agentbox --version`.

If npm fails with `EACCES`, global packages go to a folder owned by root (common when Node came from the nodejs.org installer, or from the distribution's package on Linux). Try `sudo -n npm -g i @madarco/agentbox`: `-n` fails instead of asking for a password. If that fails too, ask the user to run `sudo npm -g i @madarco/agentbox` in their own terminal, wait for them to say it is done, then continue.

## 3. Install the menu bar app (macOS only)

On a Mac, install the AgentBox menu bar app. It shows the user's boxes and opens them in one click:

```bash
agentbox install app
```

It downloads the app into `/Applications`. Open it with `open -a AgentBox`. Skip this step on Linux.

## 4. Prepare the box image

Only when Docker is running. This downloads the box image (about 1 GB), so it can take a few minutes; give the command a long timeout:

```bash
agentbox prepare --provider docker -y
```

## 5. Install the AgentBox skill

This lets the user manage their boxes from Claude Code or Codex with `/agentbox`:

```bash
agentbox install --skills-only
```

## 6. Tell the user how to start

Tell the user AgentBox is installed. If Docker was missing, say they need Docker Desktop or OrbStack for local boxes, then `agentbox prepare --provider docker`.

A box opens the agent's session in a terminal, so the user starts it from their own terminal, in their project folder:

```bash
agentbox claude
```

The first time, AgentBox asks a few setup questions in the terminal (cloud providers, local `https://<box>.localhost` URLs). `claude` starts Claude Code; `codex`, `opencode` and `pi` start the other agents. To run the box on a cloud provider, put the provider first, for example `agentbox hetzner claude`.

Give the user these commands:

- `agentbox list` shows their boxes.
- `agentbox attach 1` reopens the agent session in box 1. Ctrl+a, then d, detaches.
- `agentbox git push 1` pushes the commits from box 1. Pushes go through the user's machine, and the user approves them.
- `agentbox destroy` removes a box.
- `agentbox help` lists every command. The docs are at https://agent-box.sh/docs.
