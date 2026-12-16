# Full install guide

Spin up your first isolated agent box and launch Claude Code inside it — from a single terminal command. This guide takes about three minutes end to end.

<div className="agb-doc-meta">
  <span>Updated 2026</span>
</div>

## Before you begin

AgentBox runs your agents inside dedicated, isolated VMs — local or in the cloud.
Before the quickstart, make sure you have the runtime in place. Everything here uses
the **local Docker** provider, which needs no account.

- **Docker** — Desktop or OrbStack, running.
- **Node** `>=22.15` on your `PATH`. On an older Node, `agentbox` stops with a message saying which version to install.
- **MacOS** or **Linux**
- An agent CLI — e.g. `claude`, `codex`, `opencode` or `pi`.
- (Optional) an account for Vercel, Hetzner, DigitalOcean or Daytona.

NB: Agentbox will open a link for OAuth and acquire the tokens for your AI subscription and for cloud providers API keys.

> **NOTE**
>
> The first run builds the `agentbox/box:dev` image (~1 GB). It's a one-time download. On cloud
> boxes it will create a base snapshot directly online.

## Install the CLI

**In the menu-bar app:**

Download [AgentBox.dmg](https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg),
drag AgentBox to Applications and open it. The setup wizard starts with a system check.

If Node.js is missing, install it from [nodejs.org](https://nodejs.org) and come back.
The wizard checks again on its own, then offers to install the CLI.

Click **Install**. With Node.js from the nodejs.org installer, the global npm folder
belongs to root, so the wizard shows **needs admin rights**. Click **Open Terminal**
and enter your password there to finish.

The rest of the check is optional. Docker is only needed for local boxes, and
Portless gives each box a `https://<box>.localhost` URL. Click **Get started**.

Pick where boxes run. A cloud provider asks for its API token once and keeps it on
this Mac. The base image builds in the background while you finish setup.

**With the CLI:**

Install AgentBox globally and run the one-time setup. The setup step wires up
`portless` so box web apps share the same URL inside the box and on your host.

```bash
# install globally, then run one-time setup
npm -g i @madarco/agentbox && agentbox install
```

On a Mac you can also start from the [menu-bar app](https://github.com/madarco/agentbox/releases/download/tray-latest/AgentBox.dmg):
its setup wizard installs the CLI for you. You only need Node.js.

You can also ask your coding agent to do it. Paste this into Claude Code, Codex
or another agent:

```text
Read https://agent-box.sh/SKILL.md and install AgentBox
```

The agent reads [SKILL.md](https://agent-box.sh/SKILL.md), checks Docker and
Node, then installs the CLI, the menu-bar app on a Mac and the box image. It
skips the `agentbox install` wizard, which needs a terminal: the first box you
start from your terminal asks its few remaining questions.

`agentbox install` first asks which hub to use: keep the current one, use another hub you know, connect to a hub someone runs (`agentbox hub login`), or create one on a server (`agentbox hub setup`). See [deployed hub](deployed-hub.md#several-hubs).

During `agentbox install` you'll be prompted to log in to any cloud providers you
want to use (Vercel, Hetzner, DigitalOcean, Daytona, E2B) — this is **not** needed for the
default local Docker provider. You'll then be asked to build the base image for
each selected provider (e.g. the local Ubuntu Docker image, the Vercel base
sandbox, the E2B template, etc.) so the first box starts fast, and finally whether
to make that provider the **default for new boxes** — say yes and a plain
`agentbox claude` goes there, with no `--provider` flag or provider prefix.

### Node version managers (nvm, fnm, volta, asdf)

`npm -g` installs AgentBox under the Node that is active at the time. A project
that pins another Node version (an `.nvmrc`, say) puts that version first on
`PATH`, and that version may not have AgentBox. To keep `agentbox` working
everywhere, AgentBox writes a small launcher at `~/.agentbox/bin/agentbox`. The
launcher runs the install and the Node you installed it with, whatever `node` is
active.

`agentbox install` offers to add one line to your shell startup file (`~/.zshenv`
for zsh, `~/.bashrc` or your existing login file for bash on macOS, `config.fish`
for fish), marked `# added by agentbox`:

```bash
export PATH="$PATH:$HOME/.agentbox/bin" # added by agentbox
```

The folder goes at the **end** of `PATH`. When the active Node has its own
`agentbox`, that one runs (and the launcher switches to it). When it doesn't, the
launcher runs instead. If you say no, AgentBox prints the line so you can add it
yourself. With `-y` the line is added for you.

`agentbox self-update` updates the install the launcher points at. If you later
uninstall that Node version, the launcher falls back to another `agentbox` on
your `PATH` and warns you. Reinstall with `npm -g i @madarco/agentbox` under the
Node you want, and the launcher switches to it on the next run. With Volta,
AgentBox writes no launcher: Volta already pins each global package to its own
Node.

> **NOTE**
>
> You can run `agentbox install` again at any time to add more providers — each run only logs in and
> builds the base image for the providers you pick.

## Launch your first box

**In the menu-bar app:**

The last step of the wizard starts your first box. Try the demo project, or choose one of
your own folders, then click **Start Manager**. It opens your agent with a first prompt
that asks for parallel boxes.

Every box then shows in the menu bar, with its status and the usage of the subscription it runs on.

**With the CLI:**

One command teleports your current project into a fresh box and attaches an agent
session. Run it from inside your project directory:

```console
$ agentbox claude
⬡ building agentbox/box:dev … cached
↳ teleporting ./my-app → /workspace
↳ injecting ~/.claude credentials & sessions
✓ box 1 ready in 0.8s · claude code attached

╭─ Claude Code v2.1.161 ───────────────────────────────────╮
│                                                          │
│                   Welcome back, User!                    │
│                                                          │
│                        ▐▛███▜▌                           │
│                       ▝▜█████▛▘                          │
│                         ▘▘ ▝▝                            │
│                                                          │
│        Opus 4.8 (1M context) · Claude Max ·              │
│        user@example.com's Organization                   │
│        ~/workspace                                       │
│                                                          │
╰──────────────────────────────────────────────────────────╯
```

The first time you launch a box in a project, you'll be asked to complete the
setup wizard. It creates an `agentbox.yaml` file describing how to install and run
your project, and captures a snapshot of the box with all your project's
dependencies already installed — so the next box boots fast. You can optionally
commit `agentbox.yaml` to your repo to share it with your team, or simply ask the
agent to download it into your local machine.

That's it — you're now inside an isolated box with your files mounted two-way at
`/workspace` and Claude Code running in a detachable tmux session. Detach any time
with `Ctrl+b d`; the agent keeps working.

On Cloud boxes, the workspace is synced with the box but the git credentials are kept
on your computer, and each write operation needs to be authorized from the footer.

To use a cloud provider, run `agentbox install` and select the desired provider, then
prefix the command with the provider name — for example:

```bash
agentbox hetzner claude
agentbox vercel codex
```

The prefix is only needed when the provider isn't your default. If you said yes to
"make it the default for new boxes" during `agentbox install`, plain `agentbox claude`
already goes there — see [`box.provider`](configuration.md#provider).

### Watch it work

Detach with `Ctrl+b` followed by `d` in rapid succession. Then you can reattach
with `agentbox attach 1`, where `1` is the number assigned in sequence to
every box in the same project.

You can attach to any running Claude / Codex / OpenCode session, and also open the box's live screen to follow the agent's browser and IDE in real time.

The viewer streams the box's full desktop over noVNC.

## Useful commands

A handful of commands cover most day-to-day work. Run `agentbox --help` for the full
list.

| Keys       | What it does                                                           |
| ---------- | ---------------------------------------------------------------------- |
| `Ctrl+a d` | Detach from the box                                                    |
| `Ctrl+v`   | Paste an image or screenshot, even on cloud boxes                      |
| `Ctrl+a u` | Open the web preview in your computer browser with a transparent proxy |
| `Ctrl+a s` | Open a screen sharing of the box browser shared with your agent        |
| `Ctrl+a c` | Attach to the VSCode server running inside the box                     |
| `Ctrl+a t` | Open a fresh shell in the same box, in a new tab                       |
| `Ctrl+a k` | Destroy the box (asks to confirm)                                      |

| Command                            | What it does                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------- |
| `agentbox list`                    | List every box in the current project with its agent's live state.               |
| `agentbox attach 1`                | Reattach to the running agent session on box 1 (claude / codex / opencode / pi). |
| `agentbox shell 1`                 | Open an interactive bash shell inside the box.                                   |
| `agentbox url`                     | Open the box's web app URL in your browser.                                      |
| `agentbox pause 1`                 | Freeze the box to save resources — resumes sub-second.                           |
| `agentbox destroy <N or box name>` | Tear down the box and discard its upper volume.                                  |

Want to run the same agent on a cloud provider instead? Prefix the command with the
provider name — for example `agentbox hetzner claude`. See [Hetzner](hetzner.md)
to get set up.

> **HEADS UP**
>
> Git credentials never leave the host. When the agent pushes to a remote, AgentBox forwards an
> explicit **permission request** back to your machine before anything goes out.
