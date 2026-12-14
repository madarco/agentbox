<!-- Generated from apps/web/content/docs/(get-started)/index.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Quickstart

Install AgentBox, pick where your boxes run, and sign in your agent. It takes about five minutes.

A box is an isolated computer for one coding agent. The agent works there on its own branch and
cannot touch your machine. Setup has three parts: install AgentBox, choose a provider, and sign in
the agent that runs inside the boxes.

> **FOR AI AGENTS**
>
> Read [SKILL.md](https://agent-box.sh/SKILL.md) to install AgentBox for your user. Add `.md` to any
> docs URL to get the page as Markdown.

## Install

**Menu-bar app:**

On a Mac, download [AgentBox.dmg](https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg)
and open the app. Its setup wizard installs the CLI and takes you through the next steps. You
need Node.js 22.12 or later.

**CLI:**

On macOS or Linux, with Node.js 22.12 or later:

```bash
npm -g i @madarco/agentbox && agentbox install
```

`agentbox install` checks your system, asks which provider you want, and builds its base image.

**Ask your agent:**

Paste this into Claude Code, Codex or another coding agent:

```text
Read https://agent-box.sh/SKILL.md and install AgentBox
```

The agent installs the CLI, the menu-bar app on a Mac, and the box image. It skips the questions
that need a terminal. The first box you start asks them.

## Choose a provider

A provider is where your boxes run. The setup wizard asks you to pick one, and you can run
`agentbox install` again later to add more.

| Provider                                                           | What you need                       |
| ------------------------------------------------------------------ | ----------------------------------- |
| [Local Docker](local-docker.md)                                 | Docker Desktop or OrbStack, running |
| [Hetzner](hetzner.md), [DigitalOcean](digitalocean.md)       | An account. One VPS per box.        |
| [Vercel](vercel.md), [E2B](e2b.md), [Daytona](daytona.md) | An account. One sandbox per box.    |
| [Remote Docker](remote-docker.md)                               | A machine you can reach over SSH    |

Start with local Docker if you have it. It needs no account. The first run downloads a box image
of about 1 GB, once.

## Sign in your agent

Sign in once on your computer. Every box reuses that login.

```bash
agentbox claude login
```

Codex, OpenCode and Pi work the same way with `agentbox codex login`, `agentbox opencode login`
and `agentbox pi login`. See [credentials](run-an-agent.md#first-run-auth) for API keys and
several accounts.

## Start your first box

**In the menu-bar app:**

On a Mac, click **New Box…** at the top of the menu-bar app. Pick the **Project**, **Provider** and **Agent**, open **Advanced** to add a **Prompt** if you want one, and click **Create Box**. The box shows as building, then running, and the panel signs the agent in if it needs to.

**With the CLI:**

Run this inside a project folder:

```bash
agentbox claude
```

**In the hub web UI:**

Open the [hub](hub.md) with `agentbox hub` and click **New box** on the dashboard. Pick the project, **Provider** and **Agent**, add a task if you want one, and click **Create box**. The build log streams while the box goes from creating to running.

The first box in a project asks how to install and run the project. It saves the answers in
`agentbox.yaml` and takes a checkpoint with the dependencies installed, so the next box starts
fast. Detach with `Ctrl+a d`. The agent keeps working.

## Next

- [Use it from your agent](use-from-your-agent.md): Ask the agent you already use to run several boxes in parallel.
- [Full install guide](install.md): Every install step, Node version managers, your first box, and the everyday commands.
- [Core concepts](core-concepts.md): Boxes, checkpoints, the hub and the relay.
- [Run an agent](run-an-agent.md): Claude Code, Codex, OpenCode and Pi in a box.
