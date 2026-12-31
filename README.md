<h1 align="center">
  <a href="https://agent-box.sh"><img src="docs/readme/icon.png" alt="AgentBox" width="64" valign="middle" /></a> AgentBox
</h1>

<p align="center">
  <a href="https://github.com/madarco/agentbox"><img src="https://img.shields.io/github/stars/madarco/agentbox?style=flat&amp;label=%E2%98%85&amp;color=128a4f" alt="GitHub stars" /></a>
  <a href="https://www.npmjs.com/package/@madarco/agentbox"><img src="https://img.shields.io/npm/d18m/%40madarco%2Fagentbox?style=flat&amp;label=npm&amp;color=128a4f" alt="npm downloads" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-128a4f?style=flat" alt="License: MIT" /></a>
  <a href="https://x.com/madarco"><img src="https://img.shields.io/badge/X-000000?logo=x&amp;logoColor=white" alt="Follow @madarco on X" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat-square" alt="Supported platforms: macOS and Linux" />
  <a href="https://github.com/NipunaRanasinghe/awesome-ai-agents"><img src="https://img.shields.io/badge/Featured_in-Awesome_AI_Agents-2ea44f" alt="Featured in Awesome AI Agents" /></a>
</p>

<h2 align="center">From local sandboxes to a software factory<br/>centered around you, the developer.</h2>

<p align="center">
  AgentBox runs Claude Code, Codex or any agent in isolated boxes that work as you, with your skills, memories and subscriptions. Keep the IDE, terminal and apps you already use. AgentBox stays in the menu bar.
</p>

<h3 align="center"><a href="https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg"><ins>Download for macOS</ins></a> &nbsp;·&nbsp; <a href="#install"><ins>Install the CLI</ins></a> &nbsp;·&nbsp; <a href="https://agent-box.sh/docs"><ins>Read the docs →</ins></a></h3>

<p align="center">
  <img src="docs/readme/hero-mascot.jpg" alt="The AgentBox mascot on a stack of boxes. From local sandboxes to software factory, centered around you, the developer. Tags for open source, self-hosted, local macOS VMs, the agents and the providers, above the AgentBox hub in a browser with six agents working, and the AgentBox menu opened from the macOS menu bar" width="960" />
</p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/laptop-dark.svg" /><img src="docs/readme/px/laptop.svg" height="32" alt="" /></picture>

### Don't change how you work

Open a box in Claude, Codex, VS Code or any program you use. Attach to the agent's session from iTerm2, cmux or Herdr. AgentBox stays in the menu bar.

[Docs →](https://agent-box.sh/docs/access-your-box)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/access-your-box"><img src="docs/readme/features/desktop.jpg" alt="A Mac desktop with VS Code open on a box over SSH, the AgentBox menu open from the menu bar, and a switcher for Claude, Codex, VS Code and Terminal" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/computer-dark.svg" /><img src="docs/readme/px/computer.svg" height="32" alt="" /></picture>

### Or use only the CLI

Everything works from the terminal. `agentbox claude` starts a box with your project and Claude Code inside, and `agentbox ls` lists your boxes, on any provider. No app needed, on macOS or Linux.

[CLI reference →](https://agent-box.sh/docs/cli)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/cli"><img src="docs/readme/features/cli.jpg" alt="A terminal running agentbox claude for the first time, and a second terminal running agentbox ls with one box on Hetzner" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/boxes-dark.svg" /><img src="docs/readme/px/boxes.svg" height="32" alt="" /></picture>

### Run tasks in parallel

Talk to one manager agent and it runs the work across boxes on your Mac and in the cloud. Your skills, memories and subscriptions teleport into every box, so there's nothing to set up.

[Docs →](https://agent-box.sh/docs/use-from-your-agent)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/use-from-your-agent"><img src="docs/readme/features/parallel.jpg" alt="The hub's timeline of a day: a dozen boxes working in parallel, with their pushes and merged pull requests, and the live list of what each agent is doing" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/factory-dark.svg" /><img src="docs/readme/px/factory.svg" height="32" alt="" /></picture>

### Run your own software factory

Launch tasks from your manager agent, Linear, Slack or any MCP. Your skills, memories and subscriptions stay synced on all your PCs and cloud boxes. Deploy the hub to a server and boxes keep working with your laptop off.

[Hub](https://agent-box.sh/docs/hub) · [Deployed hub →](https://agent-box.sh/docs/deployed-hub)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/hub"><img src="docs/readme/features/factory.jpg" alt="The hub's dashboard: 6 agents at work across 4 projects, a push waiting for approval, and the day's agent-hours, commits and tokens" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/team-dark.svg" /><img src="docs/readme/px/team.svg" height="32" alt="" /></picture>

### Work with a team

Every developer has an agent double. Assign a task to someone and their double does it, with their own skills, libraries, memories and subscriptions.

[Docs →](https://agent-box.sh/docs/teams)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/teams"><img src="docs/readme/features/team.jpg" alt="The hub's Members page: each teammate with their agents, profile, running boxes and activity this week" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/monitor-dark.svg" /><img src="docs/readme/px/monitor.svg" height="32" alt="" /></picture>

### Every task gets a whole computer

A box is an isolated machine with your project, your setup and an agent already running. Open its dev server in your own browser, or watch its desktop live and take control. macOS and Omarchy run as local VMs on your Mac. Ubuntu runs in Docker or in the cloud.

[Teleport a project](https://agent-box.sh/docs/teleport-a-project) · [Access your box →](https://agent-box.sh/docs/access-your-box)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/access-your-box"><img src="docs/readme/features/computer.jpg" alt="The live screen of a macOS box, shared in a window on the host" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/server-dark.svg" /><img src="docs/readme/px/server.svg" height="32" alt="" /></picture>

### Your own private cloud

Connect any server and your boxes run on it, or pick a cloud: Hetzner, DigitalOcean, Daytona, Vercel or E2B. A cloud box pauses when idle, so you stop paying when it has nothing to do.

[Remote Docker](https://agent-box.sh/docs/remote-docker) · [All providers →](#cloud-providers)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/remote-docker"><img src="docs/readme/features/cloud.jpg" alt="The hub's Create box dialog, with the project, the provider, the base branch, the agent and the account" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

<picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/key-dark.svg" /><img src="docs/readme/px/key.svg" height="32" alt="" /></picture>

### Never holds your git keys

Pushes go through your machine, and you approve them. By default the box gets no SSH keys or GitHub tokens.

[Docs →](https://agent-box.sh/docs/sync-and-git)

</td>
<td width="50%">
  <a href="https://agent-box.sh/docs/sync-and-git"><img src="docs/readme/features/push.jpg" alt="Claude Code in a box asking to run gh pr create, waiting for the host's approval" width="100%" /></a>
</td>
</tr>
</table>

### And also

- **Subscriptions**: boxes run on your own Claude and Codex plans. When one hits its limit, move a running box to another account and the session resumes.
- **[Skills](https://agent-box.sh/docs/skills) and [MCP servers](https://agent-box.sh/docs/mcp-servers)**: every box starts with yours, and keys stay out of the agent.
- **[Checkpoints and pausing](https://agent-box.sh/docs/checkpoints-and-pausing)**: freeze a box for sub-second switches, and start new boxes from a warm state.
- **[Services and tasks](https://agent-box.sh/docs/services-and-tasks)**: `agentbox.yaml` brings up the database, Redis and dev server.
- **[Web apps and tunnels](https://agent-box.sh/docs/web-apps-and-tunnels)**: a box's web app has the same URL inside the box and on your host.
- **[Browser and screen](https://agent-box.sh/docs/browser-and-screen)**: a browser for the agent, and the box's desktop over noVNC.
- **[Docker in a box](https://agent-box.sh/docs/docker-in-docker)**: run containers inside a box, on every provider.
- **[Host tools](https://agent-box.sh/docs/host-tools)**: let a box run your `gh`, `terraform`, `aws` or `linear` without their credentials in the box.
- **[OpenClaw](https://agent-box.sh/docs/openclaw)**: run the OpenClaw gateway as an always-on service in its own box.
- **Terminals**: [iTerm2](https://agent-box.sh/docs/integrations-iterm2), [cmux](https://agent-box.sh/docs/integrations-cmux), [tmux](https://agent-box.sh/docs/integrations-tmux) and [Herdr](https://agent-box.sh/docs/integrations-herdr).
- **[Local VMs on your Mac](https://agent-box.sh/docs/vz)**: Linux, macOS and Omarchy boxes through Apple's Virtualization framework (preview).
- **[HTTP API](https://agent-box.sh/docs/api)** and **[MCP clients](https://agent-box.sh/docs/mcp-clients)**: drive boxes from scripts, IDEs or another agent.
- **[Provider plugins](https://agent-box.sh/docs/build-a-provider)**: run boxes on your own infrastructure.
- **[Sandbox benchmark](https://agent-box.sh/bench)**: how fast each provider creates, starts and runs boxes.

## Demo

![AgentBox demo](docs/demo.gif)

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/px/parade-dark.svg" /><img src="docs/readme/px/parade.svg" width="100%" alt="" /></picture></p>

## Install

**The app** (macOS): [download AgentBox.dmg](https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg), drag it to Applications and launch it. Setup checks Docker and builds the box image. Start your first box from the menu bar.

**The CLI** (macOS and Linux):

```sh
npm -g install @madarco/agentbox
agentbox install

# Launch a new box with Claude Code, your settings and your project
agentbox claude

# Or in a cloud
agentbox hetzner claude # or vercel, daytona, e2b, digitalocean

# Ctrl+a d to detach, Claude keeps going. To reconnect later:
agentbox attach 1

agentbox shell 1      # a persistent shell inside the box
agentbox url 1        # the box's web app on your host
agentbox screen 1     # the box's desktop over noVNC
agentbox code 1       # VS Code or Cursor inside the box
agentbox dashboard    # every box, and quick switching between agents
```

**From your agent**: paste this into Claude Code, Codex or any agent. The agent reads [SKILL.md](https://agent-box.sh/SKILL.md) and installs AgentBox. Then ask it to start your first box.

```text
Read https://agent-box.sh/SKILL.md and install AgentBox
```

Want to help test what's coming? `npm -g install @madarco/agentbox@nightly` puts you on the
[nightly channel](https://agent-box.sh/docs/nightly) — pre-release builds, with stable releases still
reaching you automatically. `agentbox self-update --channel stable` opts back out.

Requirements: macOS (arm64 or Intel) or Linux, Docker ([Docker Desktop](https://www.docker.com/products/docker-desktop/) or [OrbStack](https://orbstack.dev/)), Node `>=22.12`. The first `agentbox create` / `agentbox claude` builds the `agentbox/box:dev` image (~1 GB, one-time).
Uses `portless` to give box web apps the same URL from inside the box and on the host.

## Cloud Providers

|  | local docker | remote docker | hetzner | digitalocean | daytona | vercel | e2b |
| ------------------- | ------------------------- | ---------------------- | ---------------------- | --- | ------------------ | ------------------ | ------------------ |
| Support | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Base image | Dockerfile | Dockerfile (on the remote) | Setup script (Ubuntu) | Setup script (Ubuntu) | Dockerfile | Setup script | Dockerfile (`Template.build`) |
| Live snapshots | ✅ | ✅ (`docker commit`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Private preview URLs | ✅ (portless or OrbStack) | ✅ (portless over SSH) | ✅ (portless) | ✅ (portless) | ✅ (native) | ✅ (native) | ✅ (native) |

**Cloud setup** (optional — skip for local Docker)

- `agentbox install` — interactive setup wizard to choose which providers to use and configure them.
- `agentbox vercel login` — interactive Vercel Sandbox token setup, saved to `~/.agentbox/secrets.env`
- `agentbox hetzner login` — interactive Hetzner Cloud token setup, saved to `~/.agentbox/secrets.env`
- `agentbox daytona login` — interactive Daytona API key setup, saved to `~/.agentbox/secrets.env`
- `agentbox e2b login` — interactive E2B API key setup, saved to `~/.agentbox/secrets.env`
- `agentbox digitalocean login` — interactive DigitalOcean Personal Access Token setup, saved to `~/.agentbox/secrets.env`
- `agentbox remote-docker doctor <host>` — run boxes on a machine you already own, over SSH. No login and no token: it connects as you, using your own `~/.ssh/config`. Then `agentbox docker:<host> claude`.
- `agentbox prepare [--provider daytona|hetzner|vercel|e2b|digitalocean|docker:<host>]` — build the image and initial snapshot (e2b builds from a Dockerfile via `Template.build()`)
- `agentbox hetzner claude`, `agentbox hetzner codex`, `agentbox hetzner create`, etc.

## How to use

`<box>` is optional almost everywhere — it defaults to the box for the current project, or use its short index (`1`, `2`, …), name, or id prefix.

**Create & run**

- `agentbox create` — Create and start a new agent box (Docker container with FUSE overlay)
- `agentbox claude` — Create a sandboxed box and launch Claude Code in a detachable tmux session

**Access**

- `agentbox url` — Open a box's web app URL in the browser (even with no `expose:` service)
- `agentbox screen` — Open a box's VNC (noVNC) viewer in the browser
- `agentbox code` — Open a box in VS Code or Cursor via the Dev Containers extension
- `agentbox shell` — Open an interactive bash shell in a box
- `agentbox open` — Open a box's merged workspace in Finder
- `agentbox logs` — Print recent log lines from a box service; `-f` to stream
- `agentbox dashboard` — Box list + the selected box's live agent session

**Inspect**

- `agentbox list` (`ls`) — List boxes in current project or `-g` for all
- `agentbox status` — Show service + task status from a box's `agentbox-ctl` daemon
- `agentbox top` — Live resource monitor (cpu/mem/pids/disk) for a box, project, or all boxes

**Lifecycle**

- `agentbox start` — Start a stopped box (docker start + re-mount the FUSE overlay)
- `agentbox stop` — Stop a box (preserves the upper volume, `node_modules` included)
- `agentbox destroy` (`rm`) — Destroy a box and discard its upper volume
- `agentbox pause` / `agentbox unpause` — Freeze / resume a box (sub-second)

**Sync & state**

- `agentbox download` — Download a box's `/workspace` back into your host workspace (gitignore-aware)
- `agentbox cp <src> [dst]` — Copy individual files between host and box (like `docker cp`; direction picked by `name:` prefix)
- `agentbox checkpoint` (alias `checkpoints`) — List and manage project checkpoints (warm box state to start new boxes from); bare command lists, `checkpoint create` captures

**Advanced**

- `agentbox wait` — Block until the box reports all autostart units ready
- `agentbox prune` — Clean up orphan state records (and with `--all`, orphan docker resources)
- `agentbox self-update` — Update agentbox, wipe the box image so it rebuilds, reload the relay
- `agentbox config` — Read / write layered config (global, per-project, workspace `defaults:`)
- `agentbox relay` — Manage the host relay process (`status` / `stop` / `start` / `restart`)
- `agentbox app` — Control the macOS menu-bar app process (`status` / `start` / `stop` / `restart`); install it with `agentbox install app`

Run `agentbox <command> --help` for command-specific options.

## Documentation

Full documentation lives at **[agent-box.sh/docs](https://agent-box.sh/docs)**:

- [Quickstart](https://agent-box.sh/docs) and [Core concepts](https://agent-box.sh/docs/core-concepts)
- [Teleport a project](https://agent-box.sh/docs/teleport-a-project), [Run an agent](https://agent-box.sh/docs/run-an-agent), [Access your box](https://agent-box.sh/docs/access-your-box)
- [Configuration](https://agent-box.sh/docs/configuration), [Services & tasks](https://agent-box.sh/docs/services-and-tasks), [Sync & git](https://agent-box.sh/docs/sync-and-git)
- Cloud providers: [Hetzner](https://agent-box.sh/docs/hetzner), [Daytona](https://agent-box.sh/docs/daytona), [Vercel](https://agent-box.sh/docs/vercel), [E2B](https://agent-box.sh/docs/e2b), [DigitalOcean](https://agent-box.sh/docs/digitalocean)
- Full [CLI reference](https://agent-box.sh/docs/cli)

## Development

```sh
git clone https://github.com/madarco/agentbox && cd agentbox
pnpm install && pnpm build
node apps/cli/dist/index.js --help
```

The full development workflow, stack, end-to-end smoke tests, and teardown live in [`docs/development.md`](./docs/development.md).

### Menu-bar tray app (dev)

The macOS tray app lives in the sibling repo [`../agentbox-tray`](https://github.com/madarco/agentbox-tray). When you have it checked out next to this repo, these scripts build and run your **local** dev build (ad-hoc signed, at `../agentbox-tray/AgentBoxTray.app`) — separate from the notarized copy `agentbox install app` puts in `/Applications`:

```sh
pnpm tray:dev        # rebuild the dev .app and relaunch it (the one you'll use most)
pnpm tray:build      # just rebuild (scripts/make-app.sh)
pnpm tray:start      # launch the dev build
pnpm tray:stop       # quit any running instance
pnpm tray:restart    # quit + relaunch the dev build
```

> Note: `agentbox app start|restart` targets the **installed** `/Applications` copy, not this dev build. Use the `pnpm tray:*` scripts while iterating on the tray here; run `agentbox install app` to refresh `/Applications` from the current CLI build.

### Custom providers (plugins)

AgentBox's provider surface is open — you can run agents on your own cloud/infra by shipping a **provider plugin** (its own npm package built on [`@madarco/agentbox-provider-sdk`](https://www.npmjs.com/package/@madarco/agentbox-provider-sdk)), with no changes to AgentBox. Build and test against the bundled example provider locally:

```sh
# build the SDK, then build + register the example provider
pnpm --filter @madarco/agentbox-provider-sdk build
cd examples/agentbox-provider-example && npm install && npm run build
node ../../apps/cli/dist/index.js plugin add .      # register it
node ../../apps/cli/dist/index.js doctor            # shows the provider's group

# verify the SDK artifact in isolation (packs + installs the tarball, asserts exports)
pnpm --filter @madarco/agentbox-provider-sdk pack:test
```

Full guide: [Build a provider](https://agent-box.sh/docs/build-a-provider) (and the authoring reference [`docs/provider-plugins.md`](./docs/provider-plugins.md)). Reference packages: [`examples/agentbox-provider-sample`](./examples/agentbox-provider-sample) (stub) and [`examples/agentbox-provider-example`](./examples/agentbox-provider-example) (a real, Vercel-backed provider).

# Contributing

Bug reports, docs fixes, and provider work are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). First-time contributors sign a one-line [CLA](./.github/CLA.md) on their first pull request. Security issues go through [SECURITY.md](./SECURITY.md), not a public issue.

For new sandbox providers, see [Build a provider](https://agent-box.sh/docs/build-a-provider) and the authoring reference [`docs/provider-plugins.md`](./docs/provider-plugins.md).

# Author

[Marco D'Alia](https://www.madarco.net) - [@madarco](https://x.com/madarco) - [Linkedin](https://www.linkedin.com/in/marcodalia/)

# License

MIT. See [LICENSE](./LICENSE).

