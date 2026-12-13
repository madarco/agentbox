<!-- Generated from apps/web/content/docs/(get-started)/use-from-your-agent.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Use it from your agent

Ask the coding agent you already use to split work across parallel boxes. It works from Claude Code, Codex, and any agent that can run shell commands.

You don't have to learn the CLI to use AgentBox. Your agent can run it for you. You talk to one
agent session on your computer, and it starts a box for each task.

## Before you start

You need the two things the [Quickstart](quickstart.md) sets up:

- A provider, so there is somewhere to run boxes.
- A login for the agent that runs inside the boxes, for example `agentbox claude login`.

The agent you talk to and the agent in the boxes can be different. Codex on your laptop can run
Claude Code boxes, and the other way round.

## Connect your agent

**Claude Code:**

Nothing to do. `agentbox install` adds the `/agentbox` skill and a reference skill,
`agentbox-info`, to `~/.claude/skills`. Claude Code reads them on its own.

**Codex:**

`agentbox install` sets Codex up when it finds it. To do it by hand:

```bash
agentbox install codex
```

This registers the AgentBox plugin and turns it on, so `/agentbox` works in Codex.

**OpenCode, Pi and others:**

There is no installer for these yet. Any agent that can run shell commands can use the
`agentbox` CLI. Add this to the instructions file your agent reads, such as `AGENTS.md`:

```text
The agentbox CLI is installed on this machine. Use it to run tasks in parallel,
one isolated box per task. Before the first use, read
https://agent-box.sh/docs/background-and-parallel.md
```

**Desktop apps:**

Apps such as T3 Code and Orca run Claude Code or Codex for you. Follow the tab for that
agent. We have not tested these apps yet, so tell us if something does not work.

## Use a coordinator session

The coordinator is the agent session on your computer. It does not write the code. It splits the
work, starts one box per task, watches the boxes, and reports back to you.

Open your agent in the project folder and paste:

```text
From now on, use /agentbox to split work into parallel agentboxes. Now start a first box to configure the environment.
```

The first box sets the project up. It writes `agentbox.yaml` and takes a checkpoint, so later
boxes start with the dependencies installed. After that, give the coordinator real work:

```text
Fix issues #12, #15 and #19. Use one box for each and open a pull request per fix.
```

## What you see

**In the menu-bar app:**

**With the CLI:**

`agentbox ls` lists the boxes of the project you are in. Add `--global` for every project.

- Each box works on its own branch. `agentbox ls` and the menu-bar app list every box with what
  its agent is doing.
- Your git credentials stay on your computer. When a box wants to push, you get a request to
  approve, in the terminal or in the menu-bar app.
- You can look inside any box with `agentbox attach 1`. See [Access your box](access-your-box.md).
- The coordinator can read each box's screen and answer its questions. See
  [Background and parallel](background-and-parallel.md#orchestrate-boxes-from-an-agent).

## Set up your private cloud

Boxes on your laptop stop when it sleeps. A control box is the AgentBox hub on a server that is
always on. Cloud boxes keep working with your laptop closed, and you can start and manage them from
a browser.

```bash
agentbox hub setup
```

See [Deployed hub](deployed-hub.md).

## Set up a software factory for your team

Invite your colleagues to the control box. Each person gets their own computers, subscriptions and
git identity, and you can hand boxes and tasks to each other.

See [Teams](teams.md).
