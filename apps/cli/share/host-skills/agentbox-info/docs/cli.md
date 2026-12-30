# CLI commands

Every agentbox command grouped by task, with the flags you reach for most

This is the command catalog. Conceptual depth lives in the linked task pages — here you get what each command does and the flags worth knowing.

> **TIP**
>
> `agentbox --help` shows only the core workflow (start an agent, attach, git flow, list, destroy). Run `agentbox help` for the full grouped list of every command, or `agentbox <command> --help` for every flag on a specific command.

## Two conventions that apply everywhere

**Box references.** Almost every command takes an optional `[box]` argument: a project index (`1`, `2`, …), the box name, an id (or id prefix), or the container name. Omit it and AgentBox uses the only box in the current project. Paused or stopped boxes are auto-resumed when you act on them.

**Provider sugar.** `agentbox <provider> <subcommand>` is rewritten to `--provider <provider>` before parsing. So `agentbox hetzner claude`, `agentbox digitalocean codex`, `agentbox vercel codex`, `agentbox e2b create`, `agentbox vz claude`, `agentbox vz-macos create`, `agentbox vz-omarchy claude`, and `agentbox docker create` all work — they're identical to passing `--provider`.

A provider can be **host-qualified**: `agentbox docker:<host> claude` runs the box on that machine's Docker engine over SSH (the [remote-docker](remote-docker.md) provider). `<host>` is any SSH destination — an `~/.ssh/config` alias or `[user@]host[:port]` — so `agentbox docker:buildbox claude` and `agentbox create --provider docker:dev@10.0.0.9:2222` both work, as does `agentbox prepare --provider docker:buildbox`.

## Create & run

`create` makes a box but launches no agent. `claude`, `codex`, `opencode`, `pi`, and `antigravity` (alias `agy`) create (or reuse) a box _and_ launch that agent in a detachable tmux session — they mirror `create`'s entire flag surface, so you can swap the verb without relearning flags. `fork` teleports the agent session you're running on the host right now into a fresh box.

```bash
# Create a box, no agent
agentbox create

# Create a box and launch an agent (tmux, detachable — Ctrl+a d to detach)
agentbox claude
agentbox codex
agentbox opencode
agentbox pi
agentbox antigravity

# Create a box that HOSTS a daemon, and print its URL (no TUI to attach to)
agentbox openclaw
```

The agent-agnostic `agentbox attach [box]` reattaches to whichever agent session is running in the box (it prompts when more than one is live). It never auto-starts: when nothing is running it prints a warning and exits non-zero. Each agent command also exposes its own `attach` / `start` / `login` subcommands: per-agent `attach` reattaches _and_ starts a session if none is running (never re-syncs config), `start` (re)starts a session in an existing box (rsyncs host config unless `--no-sync-config`), and `login` runs that agent's auth flow. In a terminal, `login` prints the approval URL and prompts you for the code itself — the agent's own sign-in TUI never takes over your terminal, so it behaves the same in every emulator. Pass `--interactive` to hand the terminal to that TUI instead (needed for login methods the guided prompt can't drive). `agentbox codex login --browser` runs Codex's own browser sign-in instead of the device code, forwarding its `localhost:1455` callback from this computer into the login container (see [Codex's browser sign-in](run-an-agent.md#codexs-browser-sign-in)). With no TTY (or `--headless`), `claude login` prints the OAuth approval URL — including a greppable `AGENTBOX_LOGIN_URL=` marker — and you finish with `agentbox claude login --code <CODE>`, so an orchestrating agent can drive the sign-in. See [first-run auth](run-an-agent.md#first-run-auth). `login` signs in the agent's **default** account and, once the sign-in completes, pushes it to the boxes on `default`; named accounts, setup tokens and API keys live under `agentbox credentials`. Bare on a terminal it is one table screen: **Add an account…** and **What do new boxes here use?** sit above a bordered table of the accounts (NAME, kind, email and plan, status (`ok` / `expired` / `at limit` / `expiring`), plan meters, default markers, boxes). Arrow keys or `j`/`k` move one highlight across both, Enter picks, Esc or `q` quits, Ctrl-C cancels; picking an account opens its actions (renew or replace its token, use for this project or everywhere, move a box, remove), and the table comes back refreshed after each one; without a terminal it prints the list. On a hub with accounts each row names its owner (`claude work_2 (Bob)`), a person's own default login shows as `claude: Bob's default`, and you see your own accounts (an admin, everyone's). The subcommands: `credentials list [--json]`; `credentials add <agent> <name> --login | --setup-token | --api-key [--replace]` (a setup token or API key the agent would ignore is refused, with the same check the account switch makes; the name is the account's id: a new one is lowercased and runs of spaces or `-` become `_`, so `claude "Work Max"` is stored as `claude work_max`, and anything else outside letters, digits and `_` is refused; a pasted secret is read from a hidden prompt or stdin, never argv; `--headless` / `--code` drive a login without a terminal; `--browser` (codex, implies `--login`) signs it in with Codex's browser sign-in instead of a device code; `--replace` pastes a new token over an existing setup token or API key, whose boxes keep it and get it written into their agent env at once (each agent uses it from its next start); on a hub with users a name another person already holds is stored suffixed (`claude work_2`), and `add` prints the stored name; an existing login is refused, renew it instead); `credentials renew <agent> <account> [--skip-sign-in] [--box <box>...] [--browser]` signs a login in again (`--browser`: codex's browser sign-in) and pushes it to every box on the account (a box showing "Login expired" works again), or only to the boxes named with `--box`, or asks a setup token or API key for its new token (written into every running box on it; `--box` also restarts those boxes' agents on it, and `--skip-sign-in` re-applies the stored token without asking for a new one); `credentials use [<agent> <account>] [--global] [--clear]` shows or sets the account new boxes get in this project (or everywhere; against a remote hub with accounts `--global` also sets your own default there, which the web UI, the tray and your other computers create with); `credentials rm <agent> <name>` removes its stored login and config volume (refused while a box still uses the account); `credentials switch <box> <agent> <name>` moves a box's agent to another account and keeps its conversation (a login is written into the box's own credential file on any provider and Claude keeps running; a token restarts the agent with it; switching to the setup token or API key the box already runs on writes it again and restarts the agent). See [switching a box to another account](run-an-agent.md#switching-a-box-to-another-account). `agentbox credentials` talks to this machine's own hub (`/api/v1/accounts`), even when a remote control box is configured; `agentbox list` shows each box's account in its SUBSCRIPTION column (`default`, `claude work`, and `ls --json` carries `subscriptions` in the API form `claude/work`) and `agentbox status` lists a box's accounts. Pick the account a new box runs on with `agentbox <agent> --account <name>`, `agentbox create --account <agent>=<name>` (repeatable), or the `<agent>.account` config key (global or per-project, never `agentbox.yaml`); it is recorded on the box at create. See [several accounts per agent](run-an-agent.md#several-accounts-per-agent). `--llm-proxy forward|off` on `create` and the agent commands routes the box's model traffic through the hub's egress proxy (default: the `llm.proxy` key; fixed at create). See [route LLM traffic through the hub](run-an-agent.md#route-llm-traffic-through-the-hub).

```bash
# Create a box and drop into a shell once it's ready
agentbox create --attach

# Reattach to whichever agent is running on box 1
agentbox attach 1

# Per-agent: reattach (auto-starts if none running) / restart a session
agentbox claude attach 1
agentbox claude start 1

# Teleport + resume your most recent host Claude session into the box
agentbox claude -c
agentbox claude --resume <session-id>

# Fork the host session you're in now into a new box (opens a new tab)
agentbox fork
agentbox fork hetzner                 # provider as a positional shorthand
agentbox fork --agent codex --attach-in background

# Anything after -- is forwarded to the in-box agent
agentbox claude -- --model sonnet
```

Shared create/agent flags include `-n, --name`, `-w, --workspace <path>`, `--provider <name>`, `--snapshot <ref>` (start from a checkpoint), `--image <ref>`, `--build` (build the base image locally instead of pulling), `-y, --yes`, `--with-env`, `--with-playwright`, `--no-vnc`, `--persistent` / `--no-persistent` (always-on box: never auto-paused, idle-lapsed or pruned, and restarted by the relay after a reboot — on `create` and on every agent command, so `agentbox claude --persistent` is an always-on coding box; see [persistent boxes](checkpoints-and-pausing.md#persistent-boxes)), `--portless` / `--no-portless`, `--from-branch <ref>`, `-b, --use-branch <name>`, `--repo <source>` (a repo for the box, repeatable; see [below](#several-repos---repo)), `--memory`, `--cpus`, `--disk`, `--size <spec>` (cloud VM size — hetzner server type `cx33`, digitalocean Droplet slug `s-4vcpu-8gb`, daytona `4-8-20`, vercel vCPUs `4`, vz `<cpus>x<memory GB>[x<disk GB>]` like `6x12` or `8x16x128`, vz-macos and vz-omarchy `<cpus>x<memory GB>`), `--location <name>` (hetzner datacenter e.g. `fsn1`, or digitalocean region e.g. `fra1`; a typed `--location` pins a hetzner box there, while a configured one [fails over](hetzner.md#when-a-location-has-no-capacity) when the location has no capacity), `--remote-host <dest>` (remote-docker: the SSH destination whose Docker engine runs the box — same as `--provider docker:<dest>`), `--inbound <spec>` (VPS firewall access: `locked` / `open` / a CIDR list — reach a box from a phone with the laptop off; see [remote access](access-your-box.md#use-a-box-with-your-laptop-offline)), `--carry-yes` / `--carry <mode>` (`--carry-yes` also approves the extra repos a repo's own [`repos:`](agentbox-yaml.md#a-repos-own-repos-needs-your-approval) adds; `skip` disables carry for this box; `ask` re-opens an approval this project already gave — by default a list you have already approved is carried without asking again), `--via-hub` / `--local` (build a cloud box on a configured control box vs on this machine — cloud creates default to the control box when one is set; your project's config travels with the request, and the few flags that cannot are named rather than dropped, see [deployed hub](deployed-hub.md#what-the-control-box-is-told-and-what-stays-home)), and `--dangerously-with-credentials` (copy a git credential into a cloud box so it pushes/pulls with your PC off — an interactive prompt asks token vs SSH; token pushes over HTTPS/unsigned, ssh copies your SSH key and signs. Interactive-only, no CI path; **refused when a control box is configured** — token leasing replaces it there; see [Independent boxes](sync-and-git.md#independent-boxes--dangerously-with-credentials)).

`--skills <names>`, `--skip-skills <names>` and `--no-skills` pick which of the hub's [library skills](skills.md#library-skills-in-boxes) the box gets (only these, all but these, none); without them it gets every one. They are on `create` and every agent command.

`--mcp <names>`, `--skip-mcp <names>` and `--no-mcp` do the same for the hub's [MCP server library](mcp-servers.md#choosing-servers-per-box); without them the box gets every server its bindings allow.

`agentbox create --owner <user-id|email>` (and `agentbox <agent> --owner`, which builds the box on the hub and leaves attaching to its owner) creates the box for another member of a hub with accounts: it is theirs, and you are recorded as its creator. The hub refuses a user who is not a member of your organization. On such a hub `agentbox ls` adds an OWNER column, and only a box's owner attaches: `attach`, `shell`, `open`, `code` and the agent commands' `attach`/`start` refuse anyone else, naming the owner. `agentbox assign <box> [--to <user-id>]` makes the box yours (or someone else's): it waits for the reassign to finish and prints its steps, and whoever was attached is detached. When a step fails after the owner moved, `ls` shows `(assign incomplete)` in OWNER and nobody attaches. Run the same `agentbox assign` again to run the failed steps. On a remote hub, `ls`'s N column shows the number this computer resolves (`agentbox attach <n>`): it is blank for a box you have not opened from this computer yet. Use its name instead. See [who a box belongs to](deployed-hub.md#who-a-box-belongs-to).

`--model-auth <source...>` seeds a box with a model-provider login your host already holds (`none` | `codex`, repeatable or comma-separated). It is on `create`, `pi`, `opencode` and `openclaw` — the agents that can consume a borrowed login — not on `claude` or `codex`, which have their own. On an agent command it defaults to that agent's `<agent>.modelAuth` key (and on `openclaw` asks on a TTY); on `agentbox create` there is no agent to default from, so the flag is the only way in, and the login simply waits at its own path in the box for the first agent you start there. See [share a login you already have](run-an-agent.md#share-a-login-you-already-have).

Agent-specific: `--attach-in <split|window|tab|same>`, `-d, --no-attach`, `-i, --initial-prompt <text>` (background queue), and for `claude` only `-c, --continue`, `--resume <id>`, `--plan <path>`, and `--dangerously-skip-permissions` (on by default in boxes). `fork` adds `--agent`, `--session <id>`, `--attach-in` (default `tab`), and a positional `[provider]` (`agentbox fork hetzner` is shorthand for `--provider hetzner`). When `--agent`/`--session` are omitted, `fork` autodetects the launching agent and current session from its env vars (Claude via `CLAUDECODE` / `CLAUDE_CODE_SESSION_ID`, Codex via `CODEX_THREAD_ID`), so a bare `agentbox fork` forks whichever agent you ran it from.

### Several repos (`--repo`)

`--repo <source>[:<path>][@<base>]` names a repo for the box. It is repeatable, works on `create` and the agent commands, and replaces the [`repos:`](agentbox-yaml.md#repos) list of `agentbox.yaml` for that box. Created from a repo, the flags name its extras; from a folder of clones, every repo.

```bash
# A repo plus an extra, found on this machine or cloned (cloud only)
agentbox claude --repo git@github.com:acme/web.git

# Its folder in the box and the branch the box branch starts from
agentbox create --provider hetzner --repo git@github.com:acme/web.git:site@develop

# A checkout on this machine
agentbox claude --repo ../web
```

- **source**: a URL, or a folder on this machine. A folder starts with `./`, `../`, `~/` or `/` (or is an existing folder); anything else is a URL. A folder must be a checkout with its own `.git`.
- **`:<path>`**: the folder under `/workspace`, one name. Default: the repo's name. It is the last `:` after the source's last `/`, so the `:` of `git@github.com:acme/web.git` is never read as a path. An scp URL with no `/` in its path (`host:repo`) cannot take a `:<path>`; write it `ssh://host/repo`.
- **`@<base>`**: the last `@` that is not the URL's user (`git@`, `https://user@`). A base may contain `/` (`@feature/x`).

A URL is resolved like a `repos:` entry: the folder at its path, then your checkout of it elsewhere on this machine, then a clone on your machine for a cloud box; a docker box with no checkout is refused. `create` prints the list before it builds the box.

On a [control box](deployed-hub.md), a create from a folder of clones goes to the hub with its repos instead of building on this machine: `--repo` (else the folder's `repos:`, else its clones) becomes the repo list the hub clones, a folder source by its `origin`. Each repo with a checkout here starts from that checkout's current branch (`--from-branch` sets the primary's), and the folder's `agentbox.yaml` goes with it. `--repo` from inside a repo has no such route yet: use `--local`, or list the extras in the repo's `repos:`.

> **HEADS UP**
>
> `-i` / `--initial-prompt` is AgentBox's background-queue prompt, not the agent's own `-p` print
> mode. To run the agent headless, pass it after `--` (e.g. `agentbox claude -- -p "..."`). Note
> also that `-i` means `--inline` on the `attach`/`start` subcommands.

These commands tee progress to `~/.agentbox/logs/<command>.log`; `~/.agentbox/logs/latest.log` always points at the most recent run.

### Service agents

`agentbox openclaw` creates or resumes a box that HOSTS a daemon rather than a TUI you attach to, waits for it to report ready, and prints its URL. None of the TUI surface applies — there is no `attach`, `login`, `--resume`, `-i` or `--dangerously-skip-permissions` — and its subcommands are the ones a hosted service has:

```bash
agentbox openclaw                     # create-or-resume, wait for ready, print the URL + token
agentbox openclaw url [box]           # URL on line 1, gateway token on line 2
agentbox openclaw status [box]        # the supervisor's view of the unit
agentbox openclaw logs [box] -f       # tail the daemon's log
agentbox openclaw restart [box]
agentbox openclaw stop [box]          # stop the daemon; the box keeps running
```

It takes the create flags a box still needs — `-w`, `-n`, `-p/--provider`, `--image`, `--snapshot`, `-y`, `--carry-yes`, `--carry <mode>`, `--verbose` — plus `--timeout <seconds>` (how long to wait for the service to report ready, default 180) and `--model-auth <source...>` (`none` | `codex`, repeatable or comma-separated: seed the box with host model-provider logins; default: the `<agent>.modelAuth` key, else ask on a TTY). The same flag is on `agentbox pi` and `agentbox opencode`, which can also run on your Codex login. A service agent's box is [persistent](checkpoints-and-pausing.md#persistent-boxes) by default: it hosts a daemon, so an autopause or an idle lapse would be an outage. Pass `--no-persistent` for an expendable one. That default also means `--provider e2b` / `--provider vercel` are **refused** — their platform session cap makes an always-on box impossible — so pick a provider without one, or opt out with `--no-persistent`. See [OpenClaw](openclaw.md).

See [Run an agent](run-an-agent.md), [Teleport a project](teleport-a-project.md), [Background & parallel](background-and-parallel.md), and [Sync & git](sync-and-git.md).

## Access

```bash
# Interactive shell in box 1 (tmux session)
agentbox shell 1
agentbox shell 1 -n logs     # a second, named shell
agentbox shell 1 --new

# One-shot command after `--`:
agentbox shell 1 -- ls /workspace               # multi-token: run as a literal argv
agentbox shell 1 -- 'cd web && npm run build'   # single quoted string: run as a shell snippet
agentbox shell exec 1 ls -la /workspace          # the same, no `--` needed: the command's flags pass through

# Open the box's web app / desktop / IDE
agentbox url 2
agentbox screen 2
agentbox code 2

# sshfs-mount /workspace and reveal in Finder (needs `brew install macfuse sshfs`)
agentbox open 2
agentbox open 2 --unmount     # tear the mount down

# Open the box in a host app
agentbox open 2 --in claude   # add the box to Claude desktop's SSH connections (docker + Hetzner boxes)
agentbox open 2 --in codex    # auto-open Codex's add-SSH-connection form (docker + Hetzner boxes)
agentbox open 2 --in herdr    # new Herdr workspace running `agentbox attach`
agentbox open 2 --in cmux     # new cmux workspace running `agentbox attach`
agentbox open 2 --in vscode   # same as `agentbox code`
agentbox open 2 --in iterm2   # new iTerm2 window running `agentbox attach`
agentbox open 2 --in finder   # same as bare `agentbox open` (sshfs mount + reveal)
agentbox open --targets       # which apps are installed (add --json for machines)

# Multiplexed box dashboard (TUI)
agentbox dashboard
```

`url` opens the box's web app in your browser even with no `expose:` service. `screen` opens the in-box desktop over noVNC. `code` opens the box in VS Code or Cursor via Dev Containers. `dashboard` shows a box list alongside the selected box's live session.

Add `--print` to `url`, `screen`, or `code` to print the URL instead of opening it. `url`/`screen` accept `--loopback` (docker: use `127.0.0.1` instead of the OrbStack/Portless URL) and `--ttl <seconds>` (cloud signed-URL expiry). `shell` has `attach`, `ls`, and `kill` subcommands.

On a `vz-macos` or `vz-omarchy` box, `screen --native` opens the VM's own window on the Mac that runs the hub (or brings it to the front), `screen --native --hide` closes it without stopping the box, and `screen --screenshot <file>` saves a PNG of that window. A headless box (a `vz` Linux box, or any other provider) refuses them. See [the vz screen](vz.md#the-screen).

The PROJECT column of `agentbox ls` names each box's project the same way the hub and the menu-bar app do: the folder's name, or `owner/repo` for a box built on a control box or adopted with no local checkout. Two projects that would share a name get their parent folder too (`app/src`, `lib/src`). When the folder is on this machine the name links to it. In a folder of clones, `agentbox ls` lists the boxes of the folder's multi-repo project, including those a control box built.

With a [control box](deployed-hub.md) on another machine, `agentbox ls` also lists the boxes this machine's own hub runs (a [vz](vz.md) VM, a docker box built here) in a second section. The control box's boxes come first under `Control box <host>`, then this machine's under `This Mac`; each section has its own project grouping and its own offline note, so a control box that is down or refuses this computer shows its last known boxes (or the re-login hint) while the boxes here stay live. This machine's hub is asked only when it is running or owns a box here, and is started for the listing only in the second case. With no control box, or when the control box is this machine (`hub expose`), there is one hub and one list, as before. `ls --json` stays one flat array; every box carries `hub: {name, url}`, where `name` is `local` (this machine's hub) or `remote` (the control box). The last answer of each hub is cached for offline use in `~/.agentbox/hub-boxes-cache.<key>.json` (no token in it).

Every command that acts on one box (`start`, `stop`, `destroy`, `agentbox git push|pull|checkout|branch`, …) goes to the hub that owns it: a box on this machine through this machine's hub, a cloud box through the control box. `agentbox assign` refuses a box on this machine's hub in one line, since owners exist only on a hub with users.

`agentbox ls` also links each box's desktop: the URL column carries a `(VNC)` hyperlink next to the box's web URL. On docker and hetzner it points straight at the box; on the cloud providers it points at the hub, which mints a fresh signed URL when you click (their signed URLs expire, so a printed one would be dead by then).

`url` and `screen` resolve the box's live endpoint through the hub, so they work the same against a local hub and a remote control box — on every provider. On a **hetzner** or **DigitalOcean** box a control box built, the web app and the desktop are SSH forwards, and a forward is only usable on the machine that opened it, so `url` and `screen` take the URL from the hub on **this** machine: it opens its own forward over the box's SSH connection and routes `https://<box>.localhost` (`https://vnc-<box>.localhost` for the desktop) to it through Portless. The start of a stopped box still goes to the control box. The first desktop link asks the control box once for the box's VNC password and keeps it in this machine's box record. In `agentbox ls`, the links of such a box under `Control box <host>` go to this machine's hub too. `--loopback` is the one exception: it means "the `127.0.0.1` URL on _this_ machine", which a remote control box can't answer, so it resolves locally against the provider. If the box is **paused or stopped**, they start it first (a stale preview URL would 404 and a stopped box serves nothing) and print a one-line notice to **stderr** — so `--print` output on stdout stays clean and pipeable while the side effect stays visible.

`open --in <app>` opens the box in a host app instead of Finder: `claude` writes the box's SSH alias into the Claude desktop app's own settings (`~/.claude/settings.json` → `sshConfigs`) and launches it — the box appears in the app's Environment dropdown, where it can also list and resume the box's existing Claude sessions over SSH; `codex` writes the box's SSH alias and auto-opens Codex's add-SSH-connection deep link (both need a persistent SSH key, so docker + Hetzner boxes); `herdr`, `cmux`, and `iterm2` open a new workspace/window in that terminal app running `agentbox attach <box>` (the box is auto-started first); `vscode` is equivalent to `agentbox code`. `open --targets [--json]` reports which of these apps are installed on the host, with a `reason` explaining any that aren't (Finder counts as installed only when `sshfs` is on PATH, since the mount needs it) — the AgentBox Tray app and the hub's box page use it to render their "Open In…" entries, disabling unavailable ones with the reason as a tooltip. cmux rejects control connections from outside the app by default: enable `socketControlMode: automation` (or set a socket password) in cmux's settings for `--in cmux` to work.

A one-shot command after `--` is run under the box's login shell. A single quoted argument is treated as a shell snippet (so `&&`, pipes, redirections, and `$VAR` are interpreted by the box); multiple tokens are passed through verbatim as a literal argv (like `docker exec`), so quoting and format strings such as `curl -w '%{http_code}'` reach the command intact — no double-parsing.

> **TIP**
>
> `agentbox screen` needs VNC, which is on by default — boxes created with `--no-vnc` can't use it.

See [Access your box](access-your-box.md), [Web apps & tunnels](web-apps-and-tunnels.md), and [Browser & screen](browser-and-screen.md).

## Inspect

```bash
# List boxes (this project, then all projects)
agentbox ls
agentbox ls -g

# Service + task status from the box's supervisor
# (a cloud box also shows its size and location: hetzner cx33 / hel1, ...;
#  the text view ends with the box's library MCP servers, from the hub that owns it;
#  `--json` carries them as `mcp`)
agentbox status 1
agentbox status 1 --inspect

# Rename a box (cosmetic label; leaves the container, branch, and URL unchanged)
agentbox status 1 --set-name auth-work
agentbox status 1 --clear-name

# Live cpu/mem/pids/disk monitor
agentbox top
agentbox top --once

# Tail (and stream) a service log
agentbox logs 1 web
agentbox logs 1 web -f

# Block until the box's autostart units are ready
agentbox wait 1
```

`list` (alias `ls`) lists boxes in the current project; `-g` spans all projects. Under a box whose agent is working, `list` prints the agent's working-on line (`> claude: bash: npm test`), cut to the terminal width; `--json` carries the hub's full `agentStatus` (title, `activity`, `usage`). `status` shows live service/task state from the in-box `agentbox-ctl` daemon, and `status --inspect` adds detailed box info (volumes, limits, paths) plus, from the hub, each agent's session title, working-on line and token usage (total, context fill, the per-kind breakdown, and the cost when recorded); `--inspect --json` adds the same under `agentLive`. On a running vz box `status` adds a `memory` line (`3.6 / 8 GB`: what the VM holds on the hub's Mac against its size), `--json` a `memory` field, and `list` a MEM column (`3.6/8G`, shown only when some box in the listing has one); see [vz memory](vz.md#memory). `status --set-name <name>` (and `--clear-name`) **renames** a box — it sets a cosmetic display label shown in `list`, the hub, and the tray. The label is display-only: the container, git branch, and web/VNC URL keep the box's original name, and you can still address the box by either name. Works for every provider and any box state. `top` is a live resource monitor (on a vz box: CPU% of the VM's process on the Mac, memory as `status` counts it against the box's size, the disk's allocated blocks, and the configured CPUs in `--json`'s `limits`; PIDS and NET stay `—`), `logs` tails a service log, and `wait` blocks until autostart units are ready. `logs` runs through the hub (the hub reaches into the box), so it tails a box on a configured [control box](deployed-hub.md) the same way it tails a local one; `--daemon` tails the supervisor's own log instead of a service.

| Command       | Useful flags                                                   |
| ------------- | -------------------------------------------------------------- |
| `list` / `ls` | `-j, --json`, `-g, --global`, `--watch`, `--live`, `--cmux`    |
| `status`      | `-j, --json`, `--inspect`, `--set-name <name>`, `--clear-name` |
| `top`         | `--once`, `-j, --json`, `--interval <s>`, `--live`             |
| `logs`        | `-n, --tail <n>`, `-f, --follow`, `--daemon`                   |
| `wait`        | `--timeout <ms>`, `--units <names...>`, `-j, --json`           |

The `agent` group is a scripting surface for the agent's live state: `agent state`, `agent wait-for <state>`, and `agent get-plan-question`, all with `--json` and `--agent <id>` (read through the hub, so they work against a local hub and a configured control box alike). Their stdout carries **only** the value — spinners, warnings and errors go to stderr — so `$(agentbox agent state 1)` is safe to capture. `wait-for` takes a repeatable `--box <ref>` to race several boxes with one waiter (first match wins, and it prints which box), retries a hub that goes away mid-wait until `--timeout` elapses rather than ending there, and exits `7` when the hub never answered at all — distinct from `1` (the agent never reached the state), `2` (unknown state or box) and `3` (credential rejected). Without `--agent` they report the box's most active agent, so they work on a codex, opencode or pi box as well as a claude one. It also unifies **approvals** an orchestrator answers on a box's behalf: `agent approvals [box]` lists everything the box is blocked on — relay host-action confirms (git push, cp, gh PR writes, checkpoint) **and** the agent's in-TUI prompts (plan approval, question, tool permission) — each with an id, and `agent approve <id>` (with `--option`/`--deny`, or `--in-box` to open a link in the box's own browser) answers that exact one. The id is a safety token: a prompt that changed since you listed it is refused, not mis-answered. Pair it with `agentbox drive` (snapshot the screen / send keystrokes) to drive one agent from another — see [Orchestration & queue boxes](background-and-parallel.md).

> **TIP**
>
> Most inspect commands take `-j/--json` for scripting; `top` and `list` also offer `--live` to
> probe real cloud state (slower) instead of last-known host state.

See [Services & tasks](services-and-tasks.md) and [Background & parallel](background-and-parallel.md).

## Performance

```bash
# Boot time and failures by placement, agent tokens/s, and each box's latest minute
agentbox perf
agentbox perf --since 30d

# One box: its work score and its latest resource minutes
agentbox perf --box auth-work
agentbox perf --box auth-work --since 1h --rows 30 --json
```

`perf` prints what the hub measured, in boot time (p50, p90) per provider, size and location, and the create failure rate per provider with failures by category and the step they ended on (your own configuration errors, such as a location that does not exist, counted apart); agent throughput per agent, model and placement (tokens/s p10/p50/p90 and API errors by category); and every box that reported resource samples, with what it was doing in its latest minute (`boot`, `failed`, `agent`, `idle`), its CPU (the box's own; `h` marks the host's view on a box without cgroup v2), steal, throttling and memory, its work score, and any stall flagged (`steal`, `throttled`, `io-stall`, `mem-pressure`). Percentiles need 5 samples; below that the table shows the count (`n=3`). `--since` sets every table's window (default 7 days for boot, 24 hours for throughput, 1 hour for boxes; the boxes table reads at most the last day). `--box <ref>` prints that box's latest minutes (`--rows`, default 10, over `--since`, default 15 minutes) and its work score; a destroyed box is reached by its id until [`perf.retentionDays`](configuration.md#perf--box-resource-history) drops its samples. `--json` prints the hub's answers as they are (with `--box`, every minute of `--since`; `--rows` shapes only the table). The command exits 1 when the hub answers none of the routes (an older hub, or its perf stores off). It reads the [`/api/v1/perf`](api.md#history) routes, like the hub's [Benchmarks page](hub.md#benchmarks); `--local` reads this machine's hub.

| Command | Useful flags                                                       |
| ------- | ------------------------------------------------------------------ |
| `perf`  | `--box <ref>`, `--since <when>`, `--rows <n>`, `--local`, `--json` |

## Session history

```bash
# Recorded agent sessions, newest activity first
agentbox sessions ls
agentbox sessions ls --box auth-work --since 2026-11-01 -q "migration"

# One session: box, files, tools and a condensed transcript
agentbox sessions show 3e383de9
agentbox sessions show 3e383de9 --all

# Full-text search across every recorded turn
agentbox sessions search flaky test retry

# Download the transcript files byte for byte (main + subagents)
agentbox sessions download 3e383de9 -o ./transcripts

# Sessions run directly on this PC (opt-in): status, toggle, per-project allow/deny
agentbox sessions host
agentbox sessions host on
agentbox sessions host deny ~/code/private-thing
agentbox sessions host allow            # the current repo
```

The hub records the transcript of every claude, codex, pi, opencode and openclaw session your boxes run (and, opt-in, the claude sessions you run on your PCs: see below), attributed to its box, and keeps it after the box is destroyed (see [`history.*`](configuration.md#history--session-history) for the opt-out and retention). `sessions` reads that record through the hub's [`/api/v1/history`](api.md#history) routes. A session is named by its id, by an id prefix of at least 8 characters, or by `<agent>:<id>`. `show` prints the box, the files (the main transcript plus one per subagent), tool counts and the first 40 transcript rows (`--turns <n>`, or `--all`). `download` writes each file to `<dir>/<sessionId>/<path>`, where `path` is the agent-relative path (`projects/-workspace/<id>.jsonl`, `projects/-workspace/<id>/subagents/…`), so a `diff -r` against the box's `~/.claude/` lines up (codex: `sessions/YYYY/MM/DD/rollout-…jsonl` under `~/.codex/`; pi: `sessions/--workspace--/…jsonl` under `~/.pi/agent/`). An opencode session lives in a sqlite database, so what is recorded and downloaded is `agentbox-history/<id>.jsonl`: one JSON line per session, message and part row, written in the box as the rows settle. An openclaw session is the same shape: `agentbox-history/<id>.jsonl` under `~/.openclaw/`, one line per session-window and transcript-event row (compressed events are decompressed in the box). The bytes are what the box shipped: known secrets were masked before they left the machine, with the length kept. Reads go to the configured hub (a [control box](deployed-hub.md) when one is set); `--local` reads this machine's hub instead.

| Command             | Useful flags                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions ls`       | `--agent <id>`, `--box <ref>`, `--project <text>`, `--host <machineId>`, `--since <iso>`, `-q, --query <words>`, `-n, --limit <n>`, `--json` |
| `sessions show`     | `--turns <n>`, `--all`, `--json`                                                                                                             |
| `sessions search`   | `-n, --limit <n>`, `--json`                                                                                                                  |
| `sessions download` | `-o, --out <dir>`, `--json`                                                                                                                  |

| `sessions host` | `[status\|on\|off\|allow\|deny\|inherit] [dir]`, `--json` |

All but `host` take `--local`.

**Host sessions.** `sessions host on` turns on the relay's host-session watcher on this PC: the claude sessions you run outside a box (the CLI and the Claude desktop app, which write the same `~/.claude/projects/` tree) are shipped to the hub like a box's, listed with provider `host` and the PC's machine id in the `PC` column. Only project folders agentbox knows on this PC are read (registered projects and the folders of this PC's boxes), never the whole tree. `deny [dir]` keeps one project out whatever the global toggle, `allow [dir]` ships one even with the toggle off (and registers the folder, which is how you add a project you never made a box for), `inherit` goes back to the global value; `dir` defaults to the current repo. The settings are [`history.hostSessions`](configuration.md#history--session-history), global and per project. Sessions go to the configured hub: with a [control box](deployed-hub.md) set, this PC ships to it with its own device token (`agentbox hub login`), so several PCs land in one history. `sessions host` (status) shows the toggle, each known project's setting and outcome, and the watcher's last pass: where it shipped, how much, and any error. A hub that refuses the uploads (an older control box, a revoked device token) or cannot be reached is left alone for 10 minutes, shown as `paused`. Only a session whose transcript records the project folder as its working directory is shipped, so a similarly named folder never rides along. The watcher runs in this PC's relay and acts on this machine's config, so `host` works locally and takes no `--local`. claude keeps host transcripts for 30 days, so that is as far back as a first upload reaches.

## Usage

```bash
# The last 30 days: agent-hours, agents at once, what shipped
agentbox usage

# The last year, in another time zone; one subscription only
agentbox usage --since 365d --tz America/New_York
agentbox usage --subscription "claude work"

# The whole UsageStats (daily rows, Gantt lanes, sessions, streaks) as JSON
agentbox usage --since 7d --json
```

`usage` prints what your agents did in a window, from the hub's [recorded sessions](#session-history) and its activity ledger, for every box, provider and PC that ships to the hub:

- **Agent-hours**: the time agents were busy, from their transcripts. Each turn counts from its prompt to the agent's last reply or tool call, plus a minute; the time an agent waits for your next prompt never counts, however long. A pause of more than 10 minutes inside a turn (a permission prompt, a hung tool) cuts it. A wakeup you did not type (a background task's notification, a scheduled tick) counts only when the agent stayed busy with it for 30 seconds or more; an acknowledgement, in text or through a tool call, counts nothing. Two sessions in one box at once count once. Sessions on a PC (no box) count as provider `host`.
- **Wall hours**: the hours with at least one agent busy, not the hours a session was open. **Speed-up** is agent-hours over wall hours counted only while two or more boxes ran at once (time with one box would pull it towards 1x); it is none when boxes never overlapped. **Hours saved** is agent-hours minus wall hours (never below 0): how much longer the same agent work would have taken one agent at a time. It is machine time against a serial run, not your time, and the same number whether or not the one-box time is counted, since that time is in both terms. **Peak at once** is the most boxes active at the same moment, with its day. **At API prices** is what the window's tokens would cost at the model vendors' API list prices (an estimate, with the price table's date): an agent's own reported cost where it gave one, list prices otherwise, and tokens of unlisted models left out and counted.
- **PRs merged**, **commits** and **lines** added and removed, from the boxes' pushes and pull requests. A `push --host-only` landing counts only when no published push of the same box follows it.
- **Box-hours**: how long boxes ran, from their lifecycle (created or started to stopped, paused or destroyed).

Days are local days in `--tz`, and `--until` is included; a window may be at most a year. Agent-hours outlive transcript retention: a session's intervals are kept when [`history.retentionDays`](configuration.md#history--session-history) deletes its turns. The numbers come from [`GET /api/v1/usage/stats`](api.md#history).

**With a remote hub** (a [control box](hub.md) set in `relay.controlPlaneUrl`), your local docker boxes and the sessions on this PC stay in this PC's hub. Their transcripts are not uploaded; their metrics are: this PC's hub sends the control box a usage contribution every 5 minutes while something changed, and `agentbox usage` sends one before it reads the control box. The control box adds it to its own numbers, counting a box it also holds only once. What leaves the PC: each agent's active intervals (start, end, agent, provider, box or session id), tokens per day and agent, pushes, commits, lines, files and merged PRs per day and box, and box running time. No transcript text, box names, projects, branches or PR titles, so on the control box a PC's box is listed by its id, and a `--subscription` view leaves contributions out. Turn it off with [`history.contributeUsage: false`](configuration.md#history--session-history).

| Flag                            | Meaning                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--since <when>`                | first day, `YYYY-MM-DD`, or a number of days or weeks ending at `--until` (`7d`, `2w`, `365d`); default `30d` |
| `--until <day>`                 | last day, `YYYY-MM-DD`; default today                                                                         |
| `--tz <zone>`                   | IANA time zone the days are in, e.g. `Europe/Rome`; default this machine's                                    |
| `--subscription <subscription>` | only sessions and boxes on this subscription, as `"<agent> <account>"` (`"claude work"`)                      |
| `--local`, `--json`             | read this machine's hub; print the whole `UsageStats` JSON                                                    |

### Usage share

```bash
# Publish the last 30 days on agent-box.sh, print the URL
agentbox usage share --name "Marco D'Alia"

# See exactly what would be sent, post nothing
agentbox usage share --since 7d --dry-run

# The shares this hub made, and deleting one
agentbox usage share list
agentbox usage share rm <id>
```

`usage share` publishes a window's usage as a public page at `agent-box.sh/s/<id>`, with a new random id each time, and prints its URL. The hub builds the share and posts it; only metrics leave it, with the optional name: hours, counts, dates, and agent and provider ids, never a box, project, branch, pull request or session name (see [Sharing your usage](hub.md#sharing-your-usage-on-agent-boxsh)). In a terminal it asks before publishing; `-y` skips that.

| Flag                                           | Meaning                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--name <text>`                                | a name to lead the page and its cards: letters, digits, single spaces and `. _ ' -`, up to 39. Not an account |
| `--since`, `--until`, `--tz`, `--subscription` | the window, as for [`agentbox usage`](#usage); default the last 30 days                                       |
| `--dry-run`                                    | print the JSON that would be sent and post nothing                                                            |
| `-y, --yes`                                    | don't ask before publishing                                                                                   |
| `--local`                                      | use this machine's hub                                                                                        |

`usage share list` (`--json`) prints the shares this hub made, newest first. `usage share rm <id>` deletes one on the site with the delete secret the hub kept for it; the page then answers 404. The site refuses more than 10 shares an hour from one address, which comes back as a clear error.

### Usage tokens

```bash
# Tokens per agent over the last 7 days (the default window)
agentbox usage tokens

# Per day and agent this month, in this machine's time zone
agentbox usage tokens --by day,agent --since 30d

# One project's usage by box, or one box by model, over all time
agentbox usage tokens --by box --project acme/api --since all
agentbox usage tokens --by model --box auth-work --since all --json
```

`usage tokens` sums the tokens the [recorded sessions](#session-history) spent, one count per model response: input, output, cache read and cache write, plus how many responses and sessions they came from. It covers every box, provider and PC that ships to the hub, and keeps counting sessions whose transcripts retention already deleted. `--by` groups by up to two of `day`, `agent`, `account` (the subscription, `<agent> <account>`: the box's [named LLM account](run-an-agent.md#several-accounts-per-agent), `default` for the agent's default login; a box that borrows another agent's login with `--model-auth` counts under the lender's; `--account` takes the same form, quoted: `--account "claude work"`), `box`, `project`, `host` (the PC), `model` and `session`; the last row is the total. `--since`/`--until` take an ISO-8601 time or a duration back from now (`24h`, `7d`, `2w`; `--since all` for no bound) and select on each response's own time. Cost is not computed. The hub web UI's **Usage** page shows the same numbers, and the data comes from [`GET /api/v1/usage`](api.md#history).

| Flag                                                              | Meaning                                                                                                                                                          |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--by <dims>`                                                     | up to two of `day`, `agent`, `account`, `box`, `project`, `host`, `model`, `session` (default `agent`)                                                           |
| `--since <when>`, `--until <when>`                                | window; default `--since 7d`                                                                                                                                     |
| `--agent`, `--account`, `--box`, `--project`, `--host`, `--model` | filters (`--box` takes an id or a name, `--project` a repo URL or key such as `github.com/acme/api`, matched exactly, or any other text, matched as a substring) |
| `-n, --limit <n>`                                                 | at most this many groups (default 200); the total row still covers all of them                                                                                   |
| `--local`, `--json`                                               | read this machine's hub; print the API's JSON                                                                                                                    |

## Agent memory

```bash
# This repo's memory files on the hub (latest version of each)
agentbox memory ls
agentbox memory ls --all-repos

# One file, and its history
agentbox memory show MEMORY.md
agentbox memory versions MEMORY.md
agentbox memory show MEMORY.md --version 2

# Bring the hub's latest into this PC's ~/.claude/projects/<project>/memory/
agentbox memory pull --dry-run
agentbox memory pull
```

The hub keeps claude's auto-memory per repo, with every version. A box's claude writes memory to a
dir on the box's own disk; when the box starts, `agentbox-ctl` fills that dir with the hub's latest
set for the box's repo. The copy in the hub machine's own `~/.claude/projects/<project>/memory/`
(the folder the box was created from) counts as one more writer. A host file is added to the set
when the hub has not seen it before, or when it has changed since the hub last took it. An unchanged
host file never replaces a newer version a box wrote. Every change the box's claude makes ships back as a new version within about 15 seconds, and
again when the box is destroyed. When two boxes edit the same file, the last write wins and
both versions are kept.

So memory written in one box is in the next box of the same repo, on any provider, and
survives the box. A project with [`history.capture`](configuration.md#history--session-history)
`false` still gets the host copy at create, but nothing is stored on the hub. Boxes need an image or
snapshot built with this release.

The repo defaults to the current folder's `origin` (`--repo <url>` picks another; any spelling of
the URL works). `pull` writes the hub's files into this PC's memory dir for the current git
toplevel, and refuses outside a git checkout unless `--dir <folder>` names the project. A
`--repo` that is not that folder's repo is refused unless `--dir` is also given. `pull` first
prints the plan: files to add, files to update, files the hub has deleted, and files only on
this PC (always left alone). It then asks before changing anything. Without a terminal it
refuses unless you pass `-y`. Files it overwrites or deletes are first copied to
`~/.agentbox/memory-backups/<agent>/<project>/<time>/`. `--prune` deletes only files whose
latest hub version is a deletion, never files the hub has not seen. `--dry-run` prints the plan
and stops. The files come from box agents and your PC's claude reads them, so review the plan.

| Command           | Useful flags                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| `memory ls`       | `--all-repos`, `--repo <url>`, `--agent <id>`, `--json`                                         |
| `memory versions` | `<path>`, `--repo <url>`, `--agent <id>`, `--json`                                              |
| `memory show`     | `<path>`, `--version <n>`, `--repo <url>`, `--agent <id>`, `--json`                             |
| `memory pull`     | `--dir <folder>`, `--prune`, `--dry-run`, `-y, --yes`, `--repo <url>`, `--agent <id>`, `--json` |

| `sessions host` | `[status\|on\|off\|allow\|deny\|inherit] [dir]`, `--json` |

All but `host` take `--local`.

**Host sessions.** `sessions host on` turns on the relay's host-session watcher on this PC: the claude sessions you run outside a box (the CLI and the Claude desktop app, which write the same `~/.claude/projects/` tree) are shipped to the hub like a box's, listed with provider `host` and the PC's machine id in the `PC` column. Only project folders agentbox knows on this PC are read (registered projects and the folders of this PC's boxes), never the whole tree. `deny [dir]` keeps one project out whatever the global toggle, `allow [dir]` ships one even with the toggle off (and registers the folder, which is how you add a project you never made a box for), `inherit` goes back to the global value; `dir` defaults to the current repo. The settings are [`history.hostSessions`](configuration.md#history--session-history), global and per project. Sessions go to the configured hub: with a [control box](deployed-hub.md) set, this PC ships to it with its own device token (`agentbox hub login`), so several PCs land in one history. `sessions host` (status) shows the toggle, each known project's setting and outcome, and the watcher's last pass: where it shipped, how much, and any error. A hub that refuses the uploads (an older control box, a revoked device token) or cannot be reached is left alone for 10 minutes, shown as `paused`. Only a session whose transcript records the project folder as its working directory is shipped, so a similarly named folder never rides along. The watcher runs in this PC's relay and acts on this machine's config, so `host` works locally and takes no `--local`. claude keeps host transcripts for 30 days, so that is as far back as a first upload reaches.

## Past sessions for agents (MCP)

Agents in a box can read the same record. Every box registers an `agentbox` MCP server in its
agents' own MCP config (claude `~/.claude.json`, codex `~/.codex/config.toml`, opencode
`~/.config/opencode/opencode.json`; pi has no MCP client). Its tools:

| Tool              | What it does                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `sessions_list`   | Recorded sessions, newest first (`agent`, `box`, `since`, `limit`, `offset`).                         |
| `sessions_search` | Full-text over prompts and replies, with snippets and session ids.                                    |
| `session_get`     | One session, condensed (prompts, replies, the tools between them) or `detail: full` for a range.      |
| `memory_list`     | The repo's agent memory files on the hub.                                                             |
| `memory_get`      | One memory file (`version` optional).                                                                 |
| `memory_propose`  | New content for a memory file. It waits in the hub's approvals; nothing is written until you approve. |

The same server also serves the skills library (`skills_list`, `skill_get`, `skills_propose_install`), limited to the skills the box's bindings allow; see [skills](skills.md#library-skills-for-agents-mcp).

In a box, every tool is limited to the box's own repository: an agent sees the sessions and memory
of earlier boxes of the same repo, never another project's. The box never holds the hub token:
the server is `agentbox-ctl mcp`, which forwards each call through the box's relay channel, and
the relay authenticates the box and applies its scope. A box built from an image or snapshot that
predates this needs a rebuild or re-bake to get it.

Outside a box, the hub serves the same tools at `POST /api/mcp` (streamable HTTP, JSON replies)
with the hub credential, unscoped; pass `repo` to limit a call. For an agent on your PC, register
`agentbox mcp`, a stdio server that reads the hub credential when it runs (`--local` uses this
machine's hub when a control box is configured):

```bash
claude mcp add agentbox -- agentbox mcp
codex mcp add agentbox -- agentbox mcp
```

### Boxes for agents on your PC (MCP)

A client connected to the hub's own MCP server (`agentbox mcp`, or `POST /api/mcp` with a hub
credential) also gets tools to launch and drive boxes on that hub: the local one, or the control
box `agentbox mcp` points at. Each tool calls the same `/api/v1` route the CLI and the web UI use,
with your credential's role, person and organization, so it can do exactly what that credential can
do over REST and nothing more. A box you create this way is yours, as one from `agentbox create`
is.

| Tool                                               | What it does                                                                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `boxes_list`                                       | Boxes, newest activity first: id, name, state, provider, agent state, project, branch, owner (`project`, `state`, `limit`).                            |
| `box_get`                                          | One box in full, as `GET /api/v1/boxes/{id}` returns it. `box` is an id, a unique id prefix or a name.                                                 |
| `projects_list`                                    | The projects boxes can be built from, with the `projectId` that `box_create` takes.                                                                    |
| `box_create`                                       | Starts a build from `projectId` or `repoUrl` with `agent` (`none` for a plain box), plus `provider`, `name`, `prompt`, `fromBranch`. Returns a job id. |
| `job_get`                                          | A create job: status, steps, the box id once built, the error when it failed.                                                                          |
| `box_start`, `box_stop`, `box_pause`, `box_resume` | Change a box's state.                                                                                                                                  |
| `approvals_list`                                   | What boxes are waiting on a person for. Read only: answer them in the hub, the tray or the CLI.                                                        |

There is no destroy tool. A create whose project carries files from a PC (`carry:` in
`agentbox.yaml`) needs that decision from a person, so it fails from MCP; the job says why.
An agent on another computer, a bot or claude.ai connects to the same server over OAuth instead, signing in as you; see [Connect agents to the hub](mcp-clients.md). Agents in a box never get these tools: `agentbox-ctl mcp` serves the history, memory and skills
tools only, so a box cannot start other boxes.

### Library servers the hub calls (`mcp login`, `mcp test`)

For an MCP server in the hub's library with placement `hub` (see [MCP servers](mcp-servers.md)):

```bash
agentbox mcp login linear          # log the hub in over OAuth; the token stays on the hub
agentbox mcp login linear --no-open  # print the authorization URL instead of opening it
agentbox mcp test linear           # initialize + tools/list from the hub; --json for the raw result
agentbox mcp test fake             # a box-placement server: its definition is checked instead
```

Both take `--local` (this machine's hub when a control box is configured) and `--url <hub>`. For a `pc` server, `mcp test` starts it on this PC instead, as a box would (grant check included).

### A box's library servers (`mcp sync`)

```bash
agentbox mcp sync my-box           # the box re-reads its servers; running agents refresh their tools
```

It goes to the hub that owns the box and runs `agentbox-ctl mcp sync` in it, the same as **Sync now** on the box page. A box that is not running is not started; it syncs when it is started or resumed. See [a box's servers](mcp-servers.md#a-boxs-servers).

### MCP servers on this PC (`mcp grant`, `mcp revoke`, `mcp grants`)

`agentbox mcp grant` lets a library server in `pc` placement run on this PC for boxes ([MCP servers](mcp-servers.md#servers-on-your-pc-pc-placement)). These commands write host-only files on this machine; they only read the library from the hub.

```bash
agentbox mcp grant <name>                      # this project's boxes; shows what runs, then asks
agentbox mcp grant <name> --global             # every project's boxes
agentbox mcp grant <name> --env 'KEY=$KEY'     # a PC-side env value ($NAME read at start)
agentbox mcp grant <name> --header 'Authorization: Bearer $TOKEN'   # remote server
agentbox mcp grant <name> --allow-env NODE_OPTIONS   # let it receive a sensitive key its definition sets
agentbox mcp grant <name> --tool-deny 'delete_*'     # this PC's own tool policy, on top of the hub's
agentbox mcp grant <name> --cwd-checkout       # run in the box's checkout (default: an empty folder)
agentbox mcp grant <name> --clear-tools --clear-allow-env --no-cwd-checkout  # drop settings an earlier grant set
agentbox mcp grant <name> --yes                # no question (scripts)
agentbox mcp grants                            # grants that apply here; names a broken grant file
agentbox mcp revoke <name> [--global]
```

A re-grant keeps this PC's settings from the last grant (allowed env keys, tool policy, working folder) unless a flag changes them, and lists what changed. `--local` on `grant` reads the library from this machine's hub when a control box is configured.

### Project MCP requests (`mcp requests`, `mcp secret`)

The MCP servers a project asks for (`agentbox.yaml mcp:`, its `.mcp.json`, Claude's per-project servers) are asked about at create. A create with `-y` or no terminal approves nothing and points here ([MCP servers](mcp-servers.md#project-requests)).

```bash
agentbox mcp requests                          # pending requests, with their ids
agentbox mcp requests --state all --json       # every answer too
agentbox mcp requests approve docs             # store it in the library and bind it to the project
agentbox mcp requests decline docs             # not asked again until the request changes
agentbox mcp requests decline docs --not-now   # leave it pending
agentbox mcp secret docs DOCS_TOKEN            # set a key the server reads (hidden prompt; --stdin, --remove)
```

When several projects request one name, pass `--project <repoKey>` or the request id.

Boxes do not receive the MCP servers from your agents' configs on the PC: your own servers reach a
box through the hub's [MCP server library](mcp-servers.md) and its `servers` entry. On a
terminal, `agentbox mcp` opens that library instead of serving.

## Lifecycle

```bash
# Cheap freeze / resume
agentbox pause 1
agentbox unpause 1

# Full stop / start (volumes preserved)
agentbox stop 1
agentbox start 1

# Reconnect to an already-running box (no power-cycle) and resume its agent
agentbox recover 1
agentbox recover --all              # every box in local state (no attach)
agentbox recover --provider hetzner --adopt   # rebuild state for a box created elsewhere

# Destroy (discard the box; alias rm)
agentbox destroy 1
agentbox rm 1 -y
agentbox destroy --box 1 --box review --box docs -y   # repeatable: one confirmation, each torn down in turn
agentbox destroy review -y          # a box still being created: stops the create and tears down what it built

# Reassign a box on a hub with accounts (only its owner attaches)
agentbox assign 1                   # make it yours
agentbox assign review --to <user-id>

# Remote access — reach a VPS box from a phone with the laptop off (hetzner/DO)
agentbox inbound 1 open             # open the firewall (0.0.0.0/0, key-only)
agentbox connect 1 --add-key @phone.pub   # authorize a device's key; print the ssh line
```

`pause`/`unpause` is the cheap context switch (docker freezes the cgroup, sub-second resume; a Daytona box keeps its memory and resumes in about 3 s; other clouds snapshot and restore, slower). `stop`/`start` is a full stop that preserves the upper volume, including `node_modules`. These all run through the hub's `/api/v1` (a local hub, or a configured control box), so they behave the same in both modes. `destroy` (alias `rm`) wipes the box and its writable layer; `--keep-snapshot` leaves the snapshot dir under `~/.agentbox/snapshots/` in place. `destroy` only drops a box's local record once a hub has actually torn the box down — if no hub AgentBox knows about owns the box (so it may still be running), it refuses rather than silently deleting the record, and `--force` drops the stale record deliberately. On a [persistent box](checkpoints-and-pausing.md#persistent-boxes) `-y` alone does not destroy it — confirm interactively, or pass `--force`. If the name/id matches no tracked box but a leftover `agentbox-<name>` container exists, `destroy` removes that orphan container directly (then suggests `prune -y` for any leftover volumes). `--box <ref>` is repeatable for tearing down a fan-out in one call: every ref is resolved before anything is destroyed (a typo fails the batch rather than destroying its neighbours), you confirm once for the whole set, and the boxes go down in turn — one refusal doesn't strand the rest, and the exit code reports the worst outcome (`2` if any box was refused, `1` on a hub error).

`recover` re-establishes a box's **host-side** connectivity without power-cycling it — for after a host reboot, a relay restart, or a fresh CLI process on another machine. It ensures the host relay is up and re-registers every box with it, re-opens the host transport (the Hetzner SSH tunnel + port forwards), re-registers the Portless aliases, relaunches the in-box daemons, and brings back the agent the box was last running (`claude`/`codex`/`opencode`/`pi` — resuming its session, or starting fresh), then attaches. With no argument it recovers the current project's box; `--all` recovers every box in state (and skips the attach); `--no-attach` restores without attaching. `agentbox recover --provider <cloud> --adopt [id|name]` first rebuilds local state for a running sandbox that this host has no record of (e.g. one created on another machine), minting fresh relay tokens from what the box exposes. For Hetzner, adoption needs the box's per-host SSH key — a box created on a different host can't be controlled and `recover` says so.

> **TIP**
>
> Prefer `pause`/`unpause` to switch between boxes — it frees CPU and RAM while frozen and resumes
> instantly on docker. Use `stop` when you want the box off but kept.

`inbound`/`connect` (Hetzner/DigitalOcean) let you drive a box from a phone with the laptop off. `agentbox inbound <box> open|lock|<cidr…>` sets the per-box firewall's inbound policy (`--show` prints it); `agentbox connect <box>` prints the SSH connection bundle, `--add-key <pubkey>` authorizes another device's key (the box's own key stays on the host), and `--export-key` prints the box key for a mobile client, and `--dangerously-git-credentials` copies a git credential into an already-running box so it pushes on its own (the post-create equivalent of `create --dangerously-with-credentials`; restart the agent afterward; **refused when a control box is configured** — leasing replaces it). See [remote access](access-your-box.md#use-a-box-with-your-laptop-offline) and [sync & git](sync-and-git.md#independent-boxes--dangerously-with-credentials).

See [Checkpoints & pausing](checkpoints-and-pausing.md) and the provider pages for cloud pause/stop semantics.

## Git & sync

```bash
# Pull the box's /workspace back to the host (gitignore-aware)
agentbox download 1
agentbox download 1 --dry-run
agentbox download 1 --with-env
agentbox download --backup ada       # capture the bot into .agentbox/bots/
agentbox download --backup --keep 5 ada

# Put a backed-up bot back into a new box, identity and all
agentbox openclaw --restore ada
agentbox openclaw --restore ada --provider hetzner -n ada-hz
agentbox create --restore ada        # the workspace half only (no agent)

# Push the host workspace INTO a live box (the box wins every conflict)
agentbox upload
agentbox upload 1

# New box from another box's workspace files, with a fresh agent identity
agentbox clone 1 --name svc2
agentbox clone 1 --name svc-hz --provider hetzner --into ~/projects/svc-hz
agentbox clone 1 --name scratch --no-persistent   # expendable clone of an always-on box

# Copy files/dirs (direction inferred from the box: prefix)
agentbox cp mybox:/workspace/.env      # download to cwd
agentbox cp ./local.txt mybox:/workspace/   # upload
agentbox cp a.txt b.txt src/ mybox:/workspace/dest/   # many sources into a dir
agentbox cp ./*.log mybox:/workspace/logs/   # shell-expanded wildcard
agentbox cp ./dir mybox:/workspace/ --exclude=.git --exclude="*/cache"  # upload, trimmed
agentbox cp ./data.csv hub:            # upload to a remote hub, readable by this
                                       # project's boxes with this machine off

# Git/gh through the host relay (your credentials stay on the host)
agentbox git push 1
agentbox git push 1 --host-only            # land the branch in the host's local repo, don't publish
agentbox git push 1 --host-only --as feat/login   # ...under a chosen branch name
agentbox git fetch 1
agentbox git pull 1 main --ff-only
agentbox git checkout 1 feature-x                 # switch the box's working branch
agentbox git branch 1 login-refactor              # create+switch a new agentbox/login-refactor branch
agentbox git branch 1 hotfix --from main          # ...forked from a given base ref
agentbox git status 1
agentbox git pr create 1

# A box with several repos: every repo by default, --repo for one
agentbox git push 1                        # each repo with commits to push
agentbox git push 1 --repo web             # just /workspace/web
agentbox git checkout 1 main --repo web    # checkout always names a repo
agentbox git pr create 1 --repo web        # or --all for one PR per repo
agentbox download 1 --repo web

# Services declared in agentbox.yaml
agentbox services 1                        # list services with their live state
agentbox services list 1 --json            # same, as JSON (services, tasks, ports)
agentbox services restart 1                # restart every service
agentbox services restart 1 web            # restart one service
```

`download` pulls `/workspace` back into your host workspace, honouring `.gitignore`. It has typed subcommands for agent state: `download env`, `download claude`, `download codex`, `download opencode`, `download pi`, `download antigravity`, `download openclaw`, `download config`. The agent subcommands work on every provider (docker reads the config volume, cloud reads the live box) and can propagate the pulled items to your other boxes with `--propagate project|all|none` — see [sync and git](sync-and-git.md). `download claude|codex|opencode|pi|openclaw` also proposes skills an agent wrote in the box to the hub's skills library, one approval each (`--no-propose` skips it; see [skills](skills.md#skills-written-in-a-box)). `download openclaw` is the exception: it pulls only the gateway's agent definitions (its config and state are that box's identity), and takes no `--propagate` — see [OpenClaw](openclaw.md#state-sync-and-clones). `cp` copies files or directories in either direction, like `docker cp`. `git` runs git/gh operations against the box from the host through the relay, so push and fetch use your host credentials and the box never sees them.

`cp` to a `docker:hub` box (one running on a deployed control box's own docker engine) dials that engine only from the computer that deployed the control box. From any other computer the copy goes through the control box (`/api/v1/boxes/{id}/file`), and `attach` / `shell` refuse with a pointer to the web UI rather than dial a different engine.

`upload` is `download`'s mirror: it pushes the host workspace into a **live** box. A git workspace merges your branch into the box's and overlays your uncommitted/untracked changes; a non-git one gets a plain file overlay. **The box wins every conflict** — a file the box changed is left alone and reported, and no branch is ever reset. Untracked [generated dirs](sync-and-git.md#generated-dirs) (`node_modules`, `dist`, `build`, `.venv`, ...) are never pushed unless `box.carryAll` is set; `--all` pushes them for one non-git upload. The push runs on the hub (`POST /boxes/{id}/upload`), which also starts the box if it is paused. Because the hub reads the workspace off its **own** disk, a box owned by a [deployed control box](deployed-hub.md) is refused rather than uploaded from the wrong tree — run `agentbox upload` there, or move specific files with `agentbox cp`.

`url [box]` opens a box's web app in your browser. It resolves the URL **live** through the hub (`GET /boxes/{id}/web`) rather than reading the box list's recorded `webUrl`, and auto-starts a box that is paused or stopped. For a hetzner or DigitalOcean box a control box built, the hub that resolves it is the one on this machine (see above), and the box is started through the control box. On a box running a **service agent** (openclaw) it opens the agent's UI already signed in, with the token in the URL fragment. `--print` writes the bare URL to stdout so it stays pipeable, and puts the sign-in link on stderr; `--loopback` and `--ttl` need provider-level URL computation the hub route does not express, so they take the provider path (and still resolve the sign-in link).

`clone <box>` creates a new box from the source box's current workspace files and its `agentbox.yaml`, with a **fresh agent identity**: the agent's config volume and credential are deliberately not copied, so it onboards from scratch. The export and the create are one call to the hub (`POST /boxes/{id}/clone`), so the clone's workspace dir lands on the machine running the hub — the same machine the new box runs on. That dir is `<project>/.agentbox/bots/<name>/workspace/` when the source box has a project, `~/.agentbox/clones/<name>` when it does not, and `--into <dir>` overrides both. A relative `--into` is resolved against your own working directory before the request goes out, since the hub has no notion of one. `-n/--name`, `-p/--provider` and `-y` behave as on `create`; `--all` keeps the [generated dirs](sync-and-git.md#generated-dirs) in the export. Persistence is inherited from the source box (cloning an always-on service box gives an always-on clone); `--persistent` / `--no-persistent` override it. The clone is the same kind of box as its source: it keeps the source's skills selection (`--skills` / `--skip-skills` / `--no-skills`) and box-scope skill bindings, its LLM egress (`--llm-proxy`, on or off), its named accounts and borrowed logins, Playwright and VNC, and, when it stays on the same provider, its resource limits, size, location, inbound firewall policy, sandbox class, shared docker cache and Portless route. It never inherits the source's image or checkpoint, branch, git push mode, ports or agent identity. `.git` is not exported — the clone is a template; a git-backed second box on the same project is a plain `agentbox create`. There is no `--with-state`; to move a box's full state, use a [checkpoint](checkpoints-and-pausing.md). A clone of a **service-agent** box (a bot) runs that same agent, applying the agent's own `clone` rules — files it regenerates are dropped, files naming the bot are rendered through the workspace's `identity` rule-set, and a per-box secrets file is required before the clone will proceed (see [sync and git](sync-and-git.md#what-a-spawned-bot-gets-of-its-own)). A clone of a coding-agent box is created without an agent — start one in it with `agentbox claude <clone>`.

`cp` takes multiple sources in one call — list several files/dirs (or a shell-expanded wildcard like `./*.log`) before the destination, which must then be a directory (trailing `/`). Wildcards are expanded by your shell, so a box-path glob (`mybox:/workspace/*.log`) only expands when run from inside the box; from the host, glob box contents from inside the box or list the files explicitly.

`cp` drops heavy, regenerable directories by default (`.git`, `node_modules`, `bin`, `obj`, `packages`, `dist`, `.next`, `target`) — keep them with `--no-default-excludes`, or add more with repeatable `--exclude=<glob|name>`. An upload whose size (after excludes) exceeds `box.cpMaxBytes` (default 100 MB) is **blocked** and prints a `du`-style tree of the biggest remaining folders so you can decide what to drop; trim it with `--exclude`, copy the heavy folders one at a time, or pass `--yes` to copy it all anyway. The limit is checked per source.

When `/workspace` is not a git repo, `download` and `upload` select files with an **exclude list** rather than `.gitignore` — the normal mode for a service box, not a fallback, and the output labels it. It drops `.git`, `.agentbox`, `media/`, the [generated dirs](sync-and-git.md#generated-dirs), live databases (`*.sqlite*`, `*.db`, `*.db-*`) and every agent's state directory.

`download --backup` writes to `<project>/.agentbox/bots/<bot>/<timestamp>/` instead of your working dir, and captures the agent's **state directory with its identity** alongside the workspace — the portable, cross-provider alternative to a checkpoint. `--name <bot>` sets the bot name (default: the box name), `--keep <n>` how many backups to retain (default 3), `--agent <id>` which agent's state to take. It never asks about agent-generated files. See [sync and git](sync-and-git.md#back-a-bot-up).

`--restore <bot>` is the other direction: it creates a **new** box seeded from that bot's backup. On a service-agent command (`agentbox openclaw --restore ada`) it also puts the captured state directory back, so the bot keeps its gateway identity, pairings and history — the same bot on a new box, and on a different provider if you pass one. On `agentbox create` it restores the workspace only, because an agentless box has no agent state directory to restore into. `--stamp <t>` picks a backup other than the newest, `--into <dir>` where the restored workspace lives (default `<project>/.agentbox/bots/<bot>/workspace`), and `--force` proceeds when the backed-up box is still running or the destination is not empty. See [sync and git](sync-and-git.md#bring-a-bot-back).

Useful flags: `download` takes `--dry-run`, `--no-respect-gitignore` (force exclude-list mode), `--all` (also take the untracked [generated dirs](sync-and-git.md#generated-dirs) skipped by default, such as `node_modules`, `dist`, `build`, `.venv` and `__pycache__`, in both modes; never `.git` or `.agentbox`), `--include-agent-files` (take agent-generated files like `AGENTS.md` without being asked), `--with-env`, `--pattern <glob>`; `git push`/`fetch` take `--remote <name>` (default `origin`; a remote configured in your repo, never a URL) and forward extra args like `--force-with-lease`. `git push --host-only` lands the box's branch in your **local** repo without pushing to any remote (nothing is published online) — `--as <branch>` picks the host branch name (default: the box's branch) and `--force` allows a non-fast-forward overwrite. Because nothing leaves the host, `--host-only` skips the push-approval prompt.

**A box with several repos** (a primary at `/workspace` or the first clone, plus extras under it) takes `--repo <name>` on every `git` subcommand and on `download`. A repo is named by its folder under `/workspace` (`web`), by its origin's repo name when only one repo has it (`web`, `acme/web`), or `.` for the primary. Without `--repo`:

| Command                    | On a box with several repos                                                                                                                                                                                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `git push`                 | Every repo with commits its remote does not have; the others print `nothing to push`. `--force` or extra flags push every repo.                                                                                                                                                                                                                                          |
| `git push --host-only`     | Every repo, each into its own host checkout (a repo with nothing new says so).                                                                                                                                                                                                                                                                                           |
| `git fetch`                | Every repo.                                                                                                                                                                                                                                                                                                                                                              |
| `git pull [branch]`        | Every repo. With `branch`, only the repos that have it switch and pull; the others are named and left alone, and the command fails when no repo has it.                                                                                                                                                                                                                  |
| `git checkout`             | Refused (exit 64): name the repo with `--repo`.                                                                                                                                                                                                                                                                                                                          |
| `git branch`               | `agentbox/<name>` in every repo.                                                                                                                                                                                                                                                                                                                                         |
| `git status`               | Every repo, one block each.                                                                                                                                                                                                                                                                                                                                              |
| `git pr create`            | The one repo with commits ahead of its base. With several, `--repo` is required, or `--all` for one PR per repo. The head is that repo's current box branch (the one a host `checkout --repo` or `branch` last put it on). `--fill` needs a checkout of the repo where `gh` runs, so for a repo with none there (a box a control box built) pass `--title` and `--body`. |
| `git pr view/list/merge/…` | The primary.                                                                                                                                                                                                                                                                                                                                                             |
| `download`                 | Every repo, each selected by its own `.gitignore`, plus the loose top files of a folder of clones.                                                                                                                                                                                                                                                                       |

An op that ran on several repos prints one block per repo, headed `==> web (/workspace/web) <==`, and exits with the first failing repo's code after running the others. An unknown repo name is refused with exit 64 and the list of names. This applies to docker and cloud boxes alike. A box with one repo ignores all of this: no headers, the same output and exit codes as before, and `--repo .` is accepted.

`git branch <box> <name>` forks a fresh `agentbox/<name>` branch (an `agentbox/` prefix is added when missing) from the box's current HEAD — or from `--from <ref>` — and switches the box onto it, handy for reusing a box on a new task. `services <box>` lists the [services](services-and-tasks.md) from the box's `agentbox.yaml` with their live state (running / ready / crashed / …); `services restart <box> [name]` restarts one service, or all of them when no name is given. All of these operations are also available on the [hub](hub.md) box-detail page and the [REST API](api.md).

> **TIP**
>
> `agentbox git push` runs through the host relay — your git/SSH credentials stay on your machine.
> The box requests the push; the host performs it — silently for an ordinary push, and only asking
> for approval when the push is destructive (see [sync & git](sync-and-git.md#git-permissions)).

See [Sync & git](sync-and-git.md) and [Environment](environment.md).

## Checkpoints

A checkpoint is warm box state that new boxes start from instantly. `checkpoint` (alias `checkpoints`) defaults to `ls`.

```bash
# List this project's checkpoints; -g spans all projects
agentbox checkpoint ls
agentbox checkpoint ls -g

# Capture box 1 and pin it as the project default
agentbox checkpoint create 1 --set-default

# Capture with a name; recapture idempotently
agentbox checkpoint create 1 --name warm --replace

# Pin / clear / scope the default
agentbox checkpoint set-default warm
agentbox checkpoint set-default --clear
agentbox checkpoint set-default --provider hetzner warm

# Delete a checkpoint
agentbox checkpoint rm warm
# A name that exists both here and on the control box: say which one
agentbox checkpoint rm warm --remote
agentbox checkpoint set-default warm --local
# An unmatched group from `ls -g` (by its segment)
agentbox checkpoint rm warm --remote --segment 0123456789abcdef-widgets

# Start a box from a checkpoint
agentbox create --snapshot warm
agentbox claude --snapshot warm
```

Checkpoints are per-project and provider-aware. `set-default --provider <name>` pins for one provider; otherwise it sets the cross-provider fallback. Docker stacks `docker commit` layers; cloud providers use native snapshots. `create`, `ls`, and `rm` run through the hub, so they capture and manage checkpoints on whichever hub owns the box — a local hub or a configured [control box](deployed-hub.md) — the same command in both modes. With a control box configured, `ls` lists this machine's checkpoints and the control box's checkpoints for this repo (each row says `[local]` or `[hub <host>]`); `rm` and `set-default` act where the name is, and refuse a name found in both unless you pass `--local` or `--remote`. A checkpoint on the control box gets a default stored there, per repo and provider (`set-default --clear --remote --provider <p>` clears it). See [checkpoints on a control box](checkpoints-and-pausing.md#checkpoints-on-a-control-box).

> **HEADS UP**
>
> `--merged` (flatten layers) is docker-only — cloud snapshots are always flattened. On vercel,
> creating a checkpoint stops and reboots the box; pass `-y` to skip the confirmation. Cloud
> snapshots can't be used by docker boxes, so pin them with `--provider`.

See [Checkpoints & pausing](checkpoints-and-pausing.md).

## Config

`config` reads and writes layered config; precedence is **CLI flag > workspace `defaults:` > per-project > global > built-in default**.

```bash
# Read / write keys (--project is the default layer)
agentbox config get box.hostSnapshot
agentbox config set box.memory 2g
agentbox config set box.memory 2g --global
agentbox config unset box.memory

# Inspect layers and file locations
agentbox config get box.provider --all
agentbox config list
agentbox config path --project
agentbox config edit
```

```bash
# First-run wizard (auto-runs on first command; or run it explicitly)
agentbox install
agentbox install --skills-only   # just (re)install the host /agentbox skill
agentbox install cmux            # add a box-list panel to the cmux sidebar dock
agentbox install herdr           # install the Herdr plugin (boxes overlay, shortcuts, Ctrl+click)
agentbox install portless        # start the Portless proxy at boot, so <box>.localhost URLs survive a restart
agentbox install codex           # install + enable the AgentBox Codex plugin (drive AgentBox from Codex)
agentbox install app             # install the AgentBox menu-bar app (macOS)

# Diagnose system + provider readiness
agentbox doctor
agentbox doctor -p hetzner
agentbox doctor --json           # machine-readable report, this machine + the control box (what the menu-bar app's setup wizard reads)

# Prepare base images / snapshots, or just show status
agentbox prepare
agentbox prepare -p hetzner
agentbox prepare -p docker --build                 # build locally instead of pulling the registry base
agentbox prepare -p vz --build                     # bake the vz base on this Mac instead of downloading it
agentbox prepare -p hetzner --agent-setting claude.install=npm  # install Claude via npm (native-CDN 403 fallback)
agentbox prepare -p daytona --size 4-8-20          # bake daytona resources (cpu-mem-disk GB)
agentbox prepare -p e2b --size 4-8                 # bake e2b resources (cpu-mem GB)
agentbox prepare -p hetzner --location fsn1        # datacenter for the bake VPS
agentbox prepare -p hetzner --agents claude        # bake a claude snapshot on top of the base
```

`install` is the first-run setup wizard (system check, offer [Portless](web-apps-and-tunnels.md#same-url-inside--out) for `https://<box>.localhost` URLs — default yes on macOS with Docker Desktop or where Portless is installed, default no elsewhere since only Hetzner, DigitalOcean and remote Docker would use it, and asked again if you then pick one of those — then pick a provider, log in, prepare its base image, offer to make it the default backend for new boxes via [`box.provider`](configuration.md#provider), install the host skill). `install cmux` pins a live `agentbox list` panel (all your boxes) to the [cmux](https://cmux.com) sidebar dock — see [cmux integration](integrations-cmux.md#the-agentbox-dock-right-sidebar). `install herdr` installs a [Herdr](https://herdr.dev) plugin with a boxes overlay, shortcuts, and Ctrl+click — see [Herdr integration](integrations-herdr.md#the-herdr-plugin). `install portless` sets up [Portless](https://portless.sh) properly: it installs the CLI if missing, turns `portless.enabled` on, and registers Portless's own OS startup service, so the proxy that serves `https://<box>.localhost` is back after a reboot instead of staying down until you start it by hand. A Portless proxy already holding port 443 that the service did not start is stopped first, so the service can take the port instead of restarting forever beside it; `doctor` flags a service stuck that way as failing, and re-running the command repairs it. It asks for your password once (the service runs HTTPS on port 443 — the same `https://<box>.localhost` URL that works _inside_ a box, which is why that mode is the target), and `--uninstall` removes it again. `install codex` registers the AgentBox [Codex](https://openai.com/index/introducing-codex/) plugin (marketplace + `codex plugin add`) and enables it by default in `~/.codex/config.toml`, so the `/agentbox` skill works in Codex with no manual toggle — it also runs automatically during `install` when Codex is detected. `install app` installs the **AgentBox** macOS menu-bar app into `/Applications` and launches it (a live view of every box with one-click actions); once installed, `agentbox app start|stop|restart|status` controls the running process — bare `agentbox app` starts it, and is a no-op when it is already running (see [Maintenance](#maintenance)). `doctor` diagnoses system and provider readiness — including a per-provider **base freshness** check that warns when an already-baked snapshot is out of date (a CLI upgrade changed a baked file) and should be re-run through `agentbox prepare --provider <name>` — and reports each granted [host tool](host-tools.md): is the host binary actually installed? The system group also reports `git` and `gh` (optional — PRs from a box need it). On a Mac running vz boxes, the `vz` group's `memory` row totals what every running vz VM holds against the Mac's RAM minus the reserve kept for macOS, with one row per VM (see [vz memory](vz.md#memory)). `--json` prints the same report as `{ version, platform, status, groups, portless, controlBox }` for other programs — the menu-bar app's setup wizard reads it — with the Portless facts (`installed`, `proxyRunning`, `serviceInstalled`, `serviceFailing`, `relevant`, which is false on OrbStack) as a top-level block so they are there even while Docker is down. `controlBox` is the second top-level block: with a [control box](deployed-hub.md) configured it carries **that machine's** providers and bakes (`url`, `reachable`, and per provider `id`, `hasCredentials`, `configured`, `baseStatus`, `state`) — the groups above only ever describe this machine, while cloud boxes are built from the control box's bakes. It is absent when no control box is configured (or it is this machine), and a control box that cannot be reached is present with `reachable: false` and never changes `status` or the exit code. `prepare` builds base images or snapshots — omit `--provider` for status only (the status marks a recorded base that is gone at the provider, and a bake replacing a base deletes the old snapshot only when this machine baked it; see [Base images are baked on the control box too](deployed-hub.md#base-images-are-baked-on-the-control-box-too)); `--agent-setting <agent>.<key>=<value>` (repeatable) overrides one of an agent's own declared settings for this bake — `claude.install=npm` switches how Claude Code is installed, with `npm` as a fallback for cloud egress IPs the native installer's CDN 403s; the matching config key (`claude.install`) persists it. `agentbox config list` shows what each installed agent declares. `--build` forces a local build instead of pulling the prebuilt registry base (docker: the box image; vz: the base disk, baked on this Mac). `--agents <list>` (comma-separated: `claude`, `codex`, `opencode`, `pi`, `antigravity`) bakes those agents on top of the base as a separate, additive tier: the base itself carries **no** agent, and each agent set gets its own image layer (docker) or snapshot/template (hetzner, digitalocean, vercel, e2b, daytona), so baking `codex` never invalidates your `claude` one. Omit it and boxes install their agent on first use (~30-60s), which is also the fallback when no matching bake exists — see [Agents](run-an-agent.md). For e2b, the one bake-time-sized provider, `--size <spec>` bakes the box resources into the template (`cpu-memory` GB) — a changed size re-bakes (daytona takes its size per box at create); `--location <name>` sets the hetzner/digitalocean bake datacenter, or the daytona image region; `--name` names the daytona image. Each of these bake inputs falls back to its config pin (`box.size<Provider>`, `box.hetznerLocation` / `box.digitaloceanRegion`, `box.daytonaRegion`) when the flag is omitted. The bake **always runs on the hub**: with only a local hub that is this machine (a local hub is auto-started if it isn't already up); with a [control box](deployed-hub.md) configured a **cloud** bake runs **there** (that is where cloud boxes are built, so a local bake would produce a snapshot nothing boots) and the resulting record is adopted back onto this machine. The bake inputs travel with the request, so `--size`/`--location`/`--name`/`--build` work the same in both modes (a remote bake fills any you omit from the control box's own config). `docker`, `vz`, `vz-macos` and `vz-omarchy` always bake on _this_ machine (a local image, a disk on this Mac); `docker:<host>` routes to that host when the control box knows the alias, since the image lands on the shared remote host. A bake the hub could not finish because the hub stopped or restarted under it (a `hub update`, a reboot) fails with a reason that starts `interrupted:`, and the next hub start deletes the cloud resources it had created: the temporary server and its firewall (hetzner, digitalocean), the builder sandbox (vercel), and any snapshot or image it had not recorded yet (daytona's bake creates only an image). What could not be deleted is named in the job's reason and retried on the following start. Run the bake again to get the snapshot.

```bash
# Grant host CLIs to your boxes (the host runs them with host credentials)
agentbox tools list
agentbox tools add terraform
agentbox tools add aws --global --allow '^s3 ls' --deny '^s3 rm'
agentbox tools add terraform --timeout 600000
agentbox tools rm terraform
```

`tools` manages the [host-tool proxy](host-tools.md): a granted CLI gets a shim in every box that forwards to the host relay, so the box drives the tool without ever holding its credentials. Grants are per-project unless `--global`. `--allow`/`--deny` are regexes matched against the argv — `--allow` runs those calls with no prompt, `--deny` refuses them outright (on top of a built-in list that always refuses argv which would print a host credential, like `gh auth token` or `aws configure get`). `gh` is granted built-in; toggle it with `agentbox config set tools.gh.enabled false`. A running box picks up a change within a minute (an approved in-box request applies instantly). From inside a box, `agentbox-ctl tool list` shows what's granted and `agentbox-ctl tool request <bin>` asks you for something new.

> **TIP**
>
> `agentbox config get <key> --all` shows which layer each value comes from. See the full key reference in [Configuration](configuration.md).

```bash
# Your own box instructions: appended to the system prompt of every box you own
agentbox instructions edit              # in $EDITOR
agentbox instructions set rules.md      # from a file, or - for stdin
agentbox instructions show
agentbox instructions clear
agentbox instructions apply my-box      # write the owner's current text into a running box
```

`instructions` keeps your own Markdown (at most 16 KiB) on the hub that builds your boxes and adds it to the system prompt of every agent in every box you own (after the box facts in `/etc/claude-code/CLAUDE.md`, codex's `developer_instructions`, opencode's `instructions`, a pi extension, openclaw's box facts), at create and at a reassign. `apply <box...>` writes the box **owner's** current text into a running box, whoever runs it; a box that is not running is left as it is. Every subcommand takes `--local` to use this computer's hub when a control box is configured. See [Your own box instructions](configuration.md#your-own-box-instructions).

See [Configuration](configuration.md), [agentbox.yaml](agentbox-yaml.md), and [Environment](environment.md).

## Multi-repo projects

A **project** is what a box is created from. Usually it is one repo. A **multi-repo project** holds
several repos and owns none of them: on your computer it is a folder of clones (a folder that is not
a repo itself, holding the clones); on the hub it
is a record with its own id (`mr-…`), linked to that folder. One repo may belong to several projects
(`api` on its own, and `shop` = `api` + `web`): each keeps its own boxes.

```bash
agentbox project link                 # link the current folder of clones (created on first use)
agentbox project link ~/src/shop --name shop
agentbox project list                 # every project on the hub, with its kind and repos
```

`link` takes any folder that is not a repo and holds two or more clones (or whose `agentbox.yaml`
lists `repos:`). It reads each clone's `origin` (or the folder's `repos:` list), sends them with this machine's
id and the folder, and prints the project. Running it again, after a hub restart too, finds the same
project; the same folder of clones on another computer, or a project with the same repos made in the
web UI, is joined rather than duplicated. Without a hub configured nothing changes: the folder is a project of its own, as before.
In the web UI, **New project → Several repos** creates one from repo URLs, and the project page lists
its repos and edits them.

A multi-repo project can keep its own `agentbox.yaml` **on the hub**. It sets up the boxes created for
the project from the web UI or the tray, where there is no folder to read one from (a
[control box](deployed-hub.md) has none). A box created from the folder on your computer still
uses that folder's own file. Nothing syncs the two automatically; move it explicitly:

```bash
agentbox project config push                  # send <project folder>/agentbox.yaml; shows a diff and asks
agentbox project config push ./shop.yaml -y   # another file, no prompt
agentbox project config pull                  # write it to <project folder>/agentbox.yaml
agentbox project config pull --out -          # print it
```

The hub refuses a file that is not valid YAML with a mapping at the top, or is over 64 KiB, and lists
unknown top-level keys as warnings. A `repos:` list in the file replaces the project's repos. Pushing
an empty file clears it. Both commands take `-p, --project <id|name>` (default: the project linked to
the current folder; `push` links the folder first when it is not linked yet), and talk to the hub
`agentbox hub target` names, local or remote. In the web UI the same file is the **agentbox.yaml**
button on the project's page (admins only: the file can hold environment values). A repo project has
no stored file: the one committed in its repo is the one.

## Workspaces & tasks

A **workspace** groups one or more projects — the unit you plan across when a feature spans several
repos. It owns a **task** list and its **managers**: the coding agent sessions that read the list,
group tasks into boxes so their diffs do not collide, and drive them.

A workspace is identified by its projects' **repos**, not by a path, and it records the folder each
machine keeps them in. So the same workspace can be registered from your laptop and from another
machine (or held by a [control box](deployed-hub.md) that has no checkout at all), and a box
still joins the right one. The scan runs on **your** machine: `workspace add` walks the folder here
and posts what it found.

You do not have to set any of this up. Run `agentbox create`, an agent command or `agentbox tasks add`
from inside a Claude Code or Codex session and that session is registered as a manager; if no
workspace contains its folder, one is created there, named after the folder. The boxes it creates
group under it, and so do the tasks it adds.

These tasks are the work items you and the manager write. They are not the `tasks:` block in
`agentbox.yaml`, which is the setup commands the in-box supervisor runs — see
[Services & tasks](services-and-tasks.md) for those.

```bash
# Register a folder (its subfolders with a .git or agentbox.yaml become projects)
agentbox workspace add ~/code
agentbox workspace add                # the current directory
agentbox workspace list
agentbox workspace show
agentbox workspace rescan             # re-scan here, to pick up a repo cloned in since
agentbox workspace rename storefront
agentbox workspace rm -y              # unregisters only; the folder and its boxes stay
agentbox workspace rm -y --force      # even while one of its managers reads as running
```

A folder inside the workspace (or the workspace folder itself) whose `agentbox.yaml` lists `repos:`
or `include:` is listed as **one** project, a [multi-repo project](#multi-repo-projects), not one per
clone. Clones alone, or a shared `agentbox.yaml` without those keys, never make one: a folder of
unrelated repos stays a group of projects. Link any other folder of clones explicitly with
`agentbox project link`.

Every command below finds its workspace the same way: `--workspace <id|path>` if you pass one, else
`$AGENTBOX_WORKSPACE` (which a hub-run manager's session has set), else the registered workspace
containing your current directory — and, inside a Claude Code or Codex session with none of those,
the workspace registering that session creates. That never happens at `/`, your home folder or a
folder above it (you get a warning: run `agentbox workspace add <project folder>` instead), and a
workspace you name with `--workspace` never gets another one created beside it: a session from a
different workspace just isn't attached to the task.

```bash
# Plan the work. List order is the priority.
agentbox tasks add "Retry failed charges with backoff" -p <project-id>
agentbox tasks add "Add copy snapshot tests" --depends-on T-11
agentbox tasks add "Review the retry PR" --for ada@example.com    # on a teammate's list (a hub with users)
agentbox tasks add "Fix the flaky test" --for Ada                 # a member's display name, when only one has it
agentbox tasks update T-12 --for bob@example.com                     # move it to another list
agentbox tasks update T-12 --no-for                                # take it off any list
agentbox tasks list                   # open tasks
agentbox tasks list --by-box          # grouped by the box working them
agentbox tasks list --mine            # the tasks of the session running this command
agentbox tasks list --for-me          # the tasks on your own list (a hub with users)
agentbox tasks list --manager 3f9a    # one manager's tasks
agentbox tasks list -a --json
agentbox tasks show T-11
agentbox tasks update T-11 --status blocked
agentbox tasks reorder T-14 T-11 T-12 # list every id
agentbox tasks reorder T-14 T-11 T-12 --note "T-14 unblocks the payment tasks"  # say why
agentbox tasks done T-11
agentbox tasks rm T-11 -y

# Put tasks on a box — or take them back
agentbox tasks assign T-11 T-12 --box b169ec5
agentbox tasks assign T-11 --box none
```

`--tasks` assigns while the box is being created, on `agentbox create` and on every agent command:

```bash
agentbox create -n payment-retries --tasks T-11,T-12,T-13
agentbox claude -n checkout-copy --tasks T-14,T-15
```

The ids are checked before anything is provisioned. On a hub with users each task must be on the
box owner's list: a box runs as its owner, so a teammate's task waits for their own manager (the hub
answers `409`). When a teammate wrote the task, the box shows them as `triggeredBy`. While the box is still building the tasks point
at the create job; they move to the box the moment it lands. Destroy the box and they return to the
backlog with their progress intact.

```bash
# Managers: the agent sessions that create and watch boxes
agentbox manager list                       # running first; -w to filter, --running, -j
agentbox manager status                     # this session's manager, else the workspace's
agentbox manager status 3f9a                # one manager, by id or unique prefix
agentbox manager resume 3f9a --attach       # reopen an ended session here
agentbox manager stop 3f9a                  # hub-run managers only
agentbox manager forget 3f9a -y             # drop a stopped manager's record
agentbox manager forget 3f9a -y --force     # drop it even if it reads as running
agentbox manager start --agent claude       # a new hub-run manager; offers to resume a session
agentbox manager start --agent codex --new  # --new skips the resume picker
agentbox manager attach                     # the running hub-run manager, or a Claude background session; or --attach-in split|window|tab
agentbox manager attach 3f9a --raw          # no lead-in line and no detach chord, for a terminal that embeds the session
agentbox manager pin 3f9a                   # keep it running with nothing attached (--off to undo)
agentbox manager sessions --agent codex     # resumable sessions in this folder
agentbox manager message 3f9a "rebase T-12 onto main"  # type it into the session and submit
agentbox manager note "holding T-12 until #405 merges" --replan  # on the timeline, at this turn
agentbox manager note "split checkout into two boxes" 3f9a       # a manager by id, from anywhere
```

A manager is either **external** — the Claude Code or Codex session in your own terminal, detected
when it runs `agentbox` — or **hub-run**, started by AgentBox on a terminal it owns, so the CLI, the
tray and a second `attach` all reach the same running agent (the session takes the size of whichever
client attached or resized last, so two attached at once do not clamp each other, and typing never
resizes anything).

A hub-run manager runs on an AgentBox **pty host**: one small process per session, holding the
agent's terminal and handing its bytes to whatever attaches. There is no multiplexer in between, so
scrollback, mouse, selection and copy/paste are your own terminal's, and a modified Enter
(Shift+Enter for a newline in Claude Code) reaches the agent as typed. `agentbox manager attach`
forwards every byte except one chord — `Ctrl-] d` detaches without stopping the session (change it
with `manager.detachKey`, or `none` to forward that too). The host outlives the hub, so restarting
or updating the hub never ends a session.

Where the optional terminal prebuild is missing, a start falls back to a tmux session instead
(`manager.carrier` chooses deliberately) — the same agent, with tmux's own keys and scrollback.

An external manager is yours: AgentBox reports whether it is still running but never stops it. Once
it has ended, `manager resume` reopens that same conversation (`claude --resume <id>` /
`codex resume <id>`, in the folder it ran in), where any client can attach to it.

**What ends a session.** A session nothing has ever attached a lease to keeps running until you stop
it. A client that holds one — the macOS tray does — makes the session its own: quit the app and its
terminals are reaped a grace window later (`manager.leaseGraceSeconds`, 60s by default), while an
app restart or update inside that window keeps them. `agentbox manager pin <id>` exempts a session
from that entirely; `manager.lifetime: persistent` exempts every session.

**The manager runs on your machine; the record lives on the hub.** A manager is a process in a
folder, so `start`, `resume`, `stop`, `attach`, `sessions` and `message` go to the hub on **this**
machine — the one with the folder, the tmux server and the transcripts. Everything else (`list`,
`status`, `note`, `forget`) goes to the configured hub, which with a control box is the box: that is
where the workspace, its tasks and its timeline live, and a manager list there shows every machine's.
Each row carries `host` (`manager status` prints it) and the hub keeps it current by reporting what
it sees every 30 seconds; a manager whose machine stops reporting reads as stopped half an hour
later, and `manager forget --force` is the way out. `agentbox hub target --local` prints the hub on
this machine, which is where a client retries an op the configured hub refused as `wrong_host`.

`manager sessions` lists the sessions in the workspace folder a manager could pick up, read from the
agent's own store; `--session <id>` on `start` resumes one. Only `claude` and `codex` are resumable —
each with its own spelling — and the rest report that they are unsupported rather than quietly
starting a fresh agent that looks resumed.

Every change a manager session makes through `agentbox` lands on the workspace **timeline** — the
tray's Manager window, and `GET /api/v1/workspaces/{id}/timeline` — stamped with the session's turn,
next to the boxes that session started, their pushes and the pull requests that merged. The timeline
cannot see the reasoning, so say it: `--note` on `tasks add | update | assign | reorder` and
`manager note` (with `--replan` or `--plan`) record why next to the change. Outside a session,
`manager note` needs a manager id. `manager message` (and the tray's **Approve**) reaches a tmux-run
manager in its session, an external one only when its terminal runs inside tmux, and a stopped one by
resuming it with the text as its prompt.

Detection has limits. OpenCode and Pi export no session id, so their sessions are never registered.
Codex's default `workspace-write` sandbox blocks loopback, so the CLI cannot reach the hub from inside
it at all: set `[sandbox_workspace_write] network_access = true` in `~/.codex/config.toml` (or use a
full-access sandbox). Even then `ps` is not permitted in that sandbox, so a sandboxed Codex manager has
no pid and counts as running for 30 minutes after it last ran `agentbox`. A Claude Code session counts
as running exactly as long as its process lives — the hub records the process's start time, so a pid
the system later hands to another process does not keep it running.

## Providers

The provider commands are both credential/management groups and sugar prefixes. `agentbox <provider> <verb>` is rewritten to `--provider <provider>`, so `agentbox hetzner claude` ≡ `agentbox claude --provider hetzner`.

```bash
# Sugar prefix — identical to passing --provider
agentbox docker create
agentbox docker:buildbox claude    # a box on buildbox's docker engine, over SSH
agentbox hetzner claude
agentbox vercel codex
agentbox e2b claude

# Log in / rotate credentials (saved to ~/.agentbox/secrets.env)
agentbox hetzner login
agentbox vercel login
agentbox daytona login
agentbox e2b login
agentbox hetzner login --status   # show what's configured (masked)

# Provider tools
agentbox hetzner firewall show <box>
agentbox hetzner firewall sync <box>
agentbox remote-docker add <alias> <ssh>    # register a host alias (name -> ssh connection)
agentbox remote-docker update <alias> <ssh> # re-point an alias; existing boxes follow
agentbox remote-docker list                 # your host aliases (alias: ls)
agentbox remote-docker doctor [alias]       # can this host host boxes? (ssh + docker)
agentbox remote-docker remove <alias>       # forget an alias (+ default + bake record; alias: rm)
```

`docker` is the default and is pure sugar (no login). Each cloud provider has a `login` subcommand (run by default); hetzner adds `firewall`, daytona adds `resync`. `remote-docker` has **no login at all** — it connects as you, over your own `~/.ssh/config` — and offers `check` / `use` / `hosts` instead. [`vz`](vz.md) has no login and no subcommands either: `agentbox prepare --provider vz` bakes its base, and `agentbox vz <agent>` runs a box. [`vz-macos`](vz.md#macos-boxes-vz-macos) is the same for macOS guests: `agentbox prepare --provider vz-macos` bakes a macOS base from Apple's restore image on a macOS 27 host, and `agentbox vz-macos claude` runs a box (preview: claude, codex, opencode and pi; no checkpoints). Its Omarchy desktop variant, [`vz-omarchy`](vz.md#omarchy-boxes), works the same way as `vz` (preview; no checkpoints). E2B is the only cloud whose `prepare` builds the base image **directly from a Dockerfile** via the SDK's `Template.build()` — the others bake a one-time snapshot.

See [Local Docker](local-docker.md), [Remote Docker](remote-docker.md), [Hetzner](hetzner.md), [DigitalOcean](digitalocean.md), [Daytona](daytona.md), [Vercel](vercel.md), and [E2B](e2b.md), and [Apple VZ](vz.md).

## Maintenance

```bash
# Clean orphan state records (dry run first)
agentbox prune --dry-run
agentbox prune --all -y
agentbox prune --provider hetzner
agentbox prune --provider remote-docker   # sweeps every engine it knows about
agentbox prune --provider vz              # box folders on this Mac that no box owns

# Background jobs (agentbox claude|codex|opencode|pi -i)
agentbox queue list                   # your local background -i queue (a control box's create queue is `agentbox hub jobs`); bare `agentbox queue` does the same
agentbox queue list --json            # { jobs, maxConcurrent, enabled, skills: { outOfSync, names, unuploadable } | null }
agentbox queue show <id>
agentbox queue cancel <id>             # a queued job is dropped; a running create is stopped and what it built torn down
agentbox queue clear --all

# Skills library on the hub (see Skills)
agentbox skills                        # one table: bulk actions on top, each skill row selectable
agentbox skills --list [--json]
agentbox skills --upload <names> | --upload-all [--allow-findings]
agentbox skills --download <names> | --download-all [--yes]
agentbox skills --discard <names> --yes
agentbox skills add <url>[#path][@ref] [--skill <names>] [--policy auto|manual]
agentbox skills add --marketplace <name|url> --plugin <plugin>
agentbox skills import <path...> [--link]   # --link: re-upload on every change
agentbox skills unlink [names...]
agentbox skills refresh [names...]          # re-fetch git/marketplace skills
agentbox skills update [names...] | --all [--yes]   # approve pending updates
agentbox skills update --box <box>          # sync a running box now
agentbox skills diff <name> [--from <v>] [--to <v>]
agentbox skills policy <name> auto|manual
agentbox skills ls --box <box> [--behind]
agentbox skills enable|disable <names...> [--project [url] | --workspace [ref]] [--clear]
agentbox skills bindings [--json]       # per-workspace / per-project skill bindings
agentbox skills skip|unskip <names...>  # never sync a skill (hub <-> PCs and boxes) / sync it again

# MCP server library on the hub (see MCP servers)
agentbox mcp                           # on a terminal: this PC's servers beside the hub's
agentbox mcp ls [--json]
agentbox mcp add <name> --command <cmd> [--arg <a>...] | --url <url> [--env K=V] [--header K=V] [--secret K=V] [--placement box|hub|pc] [--json <entry>]
agentbox mcp rm <name> [-y]
agentbox mcp test <name>

# Host relay process
agentbox relay status
agentbox relay restart

# Web UI — the relay + a dashboard at https://agentbox.localhost
agentbox hub                 # open the hub — the control box when one is configured,
                             # else start the local one and open it (carries the token)
agentbox hub start --local   # start the hub on THIS machine even with a control box configured
agentbox hub status          # warns `stale:` when the hub predates a rebuild of its own bundle
agentbox hub target          # which hub the CLI/tray talk to (local, or a remote control box)
agentbox hub target --json   # {mode, url, token, onThisMachine} — the seam the macOS tray reads
agentbox hub target --json --all  # every hub you know: [{name, mode, url, token, onThisMachine, active, controlBox, localBoxes?}]
agentbox hub target --local  # the hub on THIS machine, where a manager process is driven
agentbox hub stop
agentbox hub adopt <box>     # make a control-box-created box usable here (record + SSH keys)
agentbox hub pull <box>      # download only its SSH keys

# Menu-bar app (macOS) — control the running AgentBox process
agentbox app                     # start it (the default)
agentbox app status
agentbox app start
agentbox app stop
agentbox app restart
agentbox app log                 # app diagnostics (unified log + crash reports)
agentbox app log --out report.txt  # bundle everything into one file for a bug report

# Update agentbox (refreshes skills, re-checks the box image,
# reloads the relay, and updates the menu-bar app if a new build is published)
agentbox self-update
agentbox self-update --dry-run
agentbox self-update --channel nightly   # opt into pre-release builds
agentbox self-update --channel stable    # opt back out
agentbox self-update --skip-plugins      # leave registered provider plugins alone
agentbox self-update --skip-hub          # leave the deployed control box alone
```

`prune` cleans up orphan state records; `--all` also removes orphan docker resources, and `--provider <cloud>` lists untracked cloud sandboxes and offers to delete them (and reaps their control-box registrations). It runs through the hub — a docker/general prune on the local hub, a cloud-provider prune on the configured [control box](deployed-hub.md) — and never touches checkpoint images (they are durable project assets, kept even under `--all`). `queue` manages background `-i` jobs. `create` (without `--attach`), a queued `-i` run and `queue list` end with one line naming the skills not in sync with the hub, when there are any (see [Skills](skills.md); off with `skills.notice: false`). `relay` manages the host relay (`status`, `stop`, `start`, `restart`). `app` controls the macOS menu-bar app (`start`, `status`, `stop`, `restart`) — bare `agentbox app` starts it; install it first with `agentbox install app`. `app log` collects the app's diagnostics for a bug report: it reads the app's macOS unified-log entries (`--last <window>`, `-f` to stream live, `--crashes` for just the crash reports) and lists its crash reports from `~/Library/Logs/DiagnosticReports`; `--open` reveals that folder in Finder, and `--out <file>` writes a single self-contained bundle (versions, log, newest crash report) to attach. The app keeps no log file of its own — these are macOS-native surfaces.

`self-update` updates the CLI, then refreshes everything that depends on it: the host skill files, [registered provider plugins](build-a-provider.md), the relay, and the menu-bar app (re-downloaded only when the published build's checksum differs from the installed one). A running menu-bar app is **restarted either way**, so it picks up the new CLI version — it reads that version once at launch, so without the restart it would keep offering the update you just installed. The box image is **checked, not deleted**: it is content-addressed by a hash of its build context, so an update that changes none of those files leaves it in place and costs nothing. When the context _has_ changed, the image rebuilds on the next create, `agentbox doctor` flags it as `base freshness: stale`, and the hub/menu-bar app show a **stale — re-bake** pill; `agentbox prepare --provider docker` re-bakes it up front. If you update the package yourself (`npm update -g @madarco/agentbox`), the next interactive command notices the version change and offers the same refresh with a one-line prompt. Independently, at most once per day, an interactive command kicks off a small background check of the npm registry and prints "a newer agentbox is available — run `agentbox self-update`" when one is; normal CLI calls never hit the network outside that daily probe. Disable the check and the nudge with `agentbox config set update.check false` (see [configuration](configuration.md)).

`self-update` also moves each [registered provider plugin](build-a-provider.md) to the newest published version whose provider SDK major this CLI supports — **not** simply `@latest`, so a plugin that works today is never upgraded onto a build the CLI cannot load. A plugin with no compatible release is left exactly as it is and reported; one registered from a local path, or `npm link`ed, is skipped. `--skip-plugins` declines the step. Run it on its own with `agentbox plugin update` (add `--dry-run` to see what would change, or a name to update one), which is also how you retry after a failure. Plugin metadata is read from the registry in `update.registry` — point that at a mirror or a private registry when your plugins are not on the public one.

When you have a [deployed control box](deployed-hub.md), `self-update` offers to update it too — it runs its own copy of AgentBox, and updating only your machine leaves the two on different builds. The step is listed in the plan (`hub: update the control box at … (0.27.1 → 0.28.0)`), asks before it runs, and is skipped when the control box already runs the target build. `-y` accepts it along with everything else; `--skip-hub` declines it. An exposed hub (`hub expose`) needs nothing extra — it is this machine's own hub, and the refresh already restarts it.

`self-update --channel <stable|nightly>` switches **release channel** and remembers the choice in `update.channel`. The nightly channel installs pre-release builds cut from the development branch, and always picks the newest build of _either_ channel — so a stable release supersedes the nightlies that preceded it and reaches you automatically. See [nightly channel](nightly.md).

The **menu-bar app is versioned and released separately from the CLI**, so an app release does not bump the CLI (and vice versa). Both channels watch for it: the same daily probe compares the published app build against the installed one and, when only the app is behind, the next interactive command offers to install it — answering "no" remembers that build, so you are asked once, not on every command. The app checks for itself too: **Check for Updates…** reports the CLI _and_ the app, and offers `agentbox install app` when only the app is stale (a full `self-update` would needlessly bounce the relay). You can always update it directly with `agentbox install app`, which reinstalls the latest published build regardless of what is installed.

`hub` runs the **AgentBox hub** — the host relay plus a local Web UI (dashboard, box detail, live approvals) at `https://agentbox.localhost` (registered by [Portless](https://portless.sh); it falls back to `http://127.0.0.1:8787` when Portless isn't in play, or when its proxy isn't currently running), gated by a per-machine token. Start it with the command rather than by typing the URL: `agentbox hub` opens the page with the token, which the hub then remembers in a cookie. With a [control box](deployed-hub.md) configured, `agentbox hub` opens **that** hub instead — it is the one the CLI already talks to and the one holding your boxes, so booting a second, empty UI here would only invite acting on the wrong one. Nothing is lost: local commands that need the hub on this machine start it themselves, and `agentbox hub start --local` forces it. It's a superset of the relay on the same port (`relay.port`, default 8787 — the key moves relay and hub together): `agentbox hub` takes over from a bare relay, and normal box commands reuse it. Like the bare relay it replaces, the hub binds `0.0.0.0` so your Docker boxes can reach it (their host-action RPCs — git push, `cp`, and the attach footer's approval stream — go to `host.docker.internal:8787`); its Web UI and `/api/v1` stay token-gated, and the internal `/admin/*` relay routes stay local-only (a loopback peer that names this machine in `Host` and carries no tunnel or proxy headers; anything else needs the admin token), so the LAN-reachable surface is the same shape the relay already exposed. Needs Node ≥ 22.5.

## Deployed hub (control box)

The **same `agentbox hub` group** also sets up and drives a _remote_ hub — a full hub deployed on a VPS as your always-on control box. When one is configured, `agentbox hub` opens it and `agentbox hub status` reports it (reachability + box/event counts) instead of the local process, and cloud creates route to it by default (see [Deployed hub](deployed-hub.md)).

```bash
# Set up the hub's git credential, deploy it, and point the CLI at it.
# On success it also pushes your agent logins and shares your local base-image
# bake records with the control box (and names any provider it must re-bake).
agentbox hub setup                    # reuse your own gh token (gh is required)
agentbox hub setup --deploy hetzner   # or digitalocean | local | none (skips the target prompt)
agentbox hub setup --deploy hetzner --location hel1 --size cx33   # skip the location/size prompts (-y: defaults)
agentbox hub deploy hetzner           # deploy a full hub to a new VPS, reusing the setup creds
agentbox hub deploy hetzner --location ash --size cpx31   # placement (default cx23 in nbg1)
agentbox hub deploy digitalocean      # same deploy on a DigitalOcean Droplet (--location / --size)

# Which build the control box runs (default: this CLI's own published version)
agentbox hub deploy hetzner --package nightly   # a different npm spec (version or dist-tag)
agentbox hub deploy hetzner --ref my-branch     # build from source on the VPS instead
agentbox hub deploy hetzner --repo me/fork      # clone a fork (implies building from source)
agentbox hub deploy hetzner --domain hub.example.com   # your own hostname instead of <ip>.sslip.io

# Update the deployed control box in place, or tear it down
agentbox hub update                     # move it to this CLI's version
agentbox hub update --channel nightly   # or the newest published nightly | stable
agentbox hub update --rotate-keys       # new shared keys (admin token, API key), old ones refused
agentbox hub update --rotate-keys --rotate-admin-password   # and a new env admin password
agentbox hub update --rebake            # also queue a bake for every base the new build made stale
agentbox hub update --sign-in-links     # allow one-time sign-in links (a testing aid; --no-sign-in-links)
agentbox hub destroy                    # VPS + firewall + this machine's state

# Or make THIS machine the control box, with no VPS at all
agentbox hub expose                     # flip the local hub into the control box
agentbox hub expose --tunnel cloudflare # let cloud boxes reach it (or: tailscale)
agentbox hub unexpose                   # stop; the plain localhost hub returns

# Use an existing hub from another computer: enroll it with its own token
agentbox hub login https://<your-hub-url>   # prints a code; approve it on the hub's Settings → Devices page
agentbox hub git-identity                   # the identity your boxes commit as (login sets it when empty)
agentbox hub git-identity --name "Ada" --email ada@example.com   # or --from-git, --clear
agentbox hub logout                         # revoke this computer's token and forget it
agentbox hub logout <name>                  # sign out of one named hub

# Several hubs (see deployed-hub.md#several-hubs): every command also takes --hub <name>
agentbox hub ls                             # the hubs you know; * = in use, and why
agentbox hub ls --json                      # [{name, url, selected, controlBox, signedIn, onThisMachine}]
agentbox hub add work https://hub.acme.dev  # add a named hub (local is reserved)
agentbox hub login work                     # sign in to it; a new URL instead becomes the control box
agentbox hub use work                       # global hub.active (what the menu-bar app writes)
agentbox hub use local --project            # this project's hub.default
agentbox hub use --clear                    # or --project --clear
agentbox hub rename work acme
agentbox hub rm acme                        # forget + sign out; refuses local and the control box
agentbox ls --hub local                     # one command, one hub (before or after the command)
agentbox hub add-repo                       # authorize this repo on the control box's GitHub App
agentbox hub devices                        # list enrolled computers
agentbox hub devices approve <code>         # approve from the setup machine (API key + admin token)
agentbox hub devices revoke <id>            # a lost laptop: its next request is refused
agentbox hub devices rename <id> <name>

# Testing a hub with several people: sign in as any member without a password
agentbox hub sign-in-link <email|user-id>                    # prints a one-time link (needs hub.signInLinks)
agentbox hub sign-in-link <email> --redirect /settings/profile --ttl 5   # land there; works 5 minutes

# Repos only another GitHub account can read (a control box in hub.gitAuth=gh mode)
agentbox hub git-account add --owner acme             # device sign-in run by the hub; prints a code
agentbox hub git-account add --owner acme --token-stdin
agentbox hub git-account add --owner acme --gh-user second-user   # this PC's gh token, asks first
agentbox hub git-account ls [--json]                 # SOURCE hub-default: the token hub setup gave the hub
agentbox hub git-account rm second-user               # or: rm --owner acme [--host <host>]

# Point boxes + the CLI at an already-deployed hub (sets relay.controlPlaneUrl)
agentbox hub set-url https://<your-hub-url>

# Status of the configured remote hub (or the local hub when none is set)
agentbox hub status

# Lifecycle runs through the hub's /api/v1 in both modes (a remote control box —
# laptop can be off — or the local hub, started automatically if not running), so
# the top-level commands ARE the hub commands: `agentbox start|stop|pause|unpause`
# and `agentbox destroy <box>` drive a hub box directly, no `hub boxes` subcommand.
agentbox hub boxes list                 # the PC's admin view of the hub's registry
agentbox hub approvals list             # beside a control box: one section per hub
agentbox hub approvals answer <id> y    # answered on the hub that holds the id

# The hub's box-creation queue (where background `-i` cloud runs go)
agentbox hub jobs list
agentbox hub jobs show <jobId>

# Seed material into the control box's custody store
agentbox hub credentials push        # host agent logins → custody (hub setup does this for you; re-pushed on change)
agentbox hub secrets push [--project] # a project's .env → custody
agentbox hub project push             # untracked files + env → custody; lists the repo as a project
agentbox hub custody list [prefix]    # manifest (paths + hashes)

# Drain the box-creation queue and provision boxes (long-running worker)
agentbox hub worker --store "$POSTGRES_URL"
agentbox hub worker --store "$POSTGRES_URL" --once
```

The deployed hub is a full hub (Next.js + Postgres/SQLite) that holds the centralized concerns — the git credential your boxes push through, permission state, the box registry/events — so cloud boxes keep pushing and opening PRs with your laptop off. `setup` provisions the hub's git credential (your own `gh` token — `gh` is required and `setup` fails fast with an install hint if it's missing), deploys the hub (a Hetzner VPS at `https://<ip>.sslip.io`, or this machine via `expose`), and wires `relay.controlPlaneUrl`. On Hetzner the VPS installs **`@madarco/agentbox` from npm pinned to your CLI's version** — the package already ships the hub — so the two sides always run the identical build; `--package <spec>` picks a different one, and `--ref`/`--repo` switch to cloning + building the monorepo on the VPS (for unreleased code, and what a self-built CLI falls back to). `agentbox hub status` reports which build a control box is actually running (version, channel, and a nudge when it has drifted from your CLI); `update` moves it to a new build in place, keeping its data volume; `destroy` tears down the VPS, its firewall and this machine's control-plane state, refusing while the hub still has boxes registered unless `--force`. `expose` is the no-VPS alternative — it flips **this** machine's own hub into the control box, optionally behind a cloudflare/tailscale tunnel so cloud boxes can reach it, with a launchd/systemd unit so it survives a reboot; `unexpose` reverses it. `login` enrolls another computer with its own revocable device token (approved by the owner on the hub's **Settings → Devices** page, or with `hub devices approve` from the operator's machine), so the hub-wide keys in `control-plane.env` never leave the machine that ran `setup`; `logout` and `devices revoke` take a computer off again. `sign-in-link <email|user-id>` prints a one-time link that signs that member in, for automated testing; it needs [`hub.signInLinks`](configuration.md) on the hub (`hub deploy`/`hub update --sign-in-links`) and the admin token this machine holds, works once within `--ttl` minutes (default 10, at most 60), lands on `--redirect`, and ends when the setting changes or the hub restarts; the hub's log names only a fingerprint of it. Anyone holding that credential can become any member (see [Sign-in links for testing](deployed-hub.md#sign-in-links-for-testing)). `set-url` points boxes at an existing deployment; `boxes`/`approvals`/`jobs` drive + inspect it from the PC; `credentials`/`secrets`/`project`/`custody` seed its custody store; `worker` provisions boxes from the hub's queue. Hetzner clones the repo on the VPS, so you don't need to own it.

> **HEADS UP**
>
> `agentbox queue cancel` drops a queued job and stops a running create: the sandbox it had provisioned (or the box it had registered) is destroyed. It waits for that, up to about two minutes. It only covers the **local** queue: a control box's create queue is listed *and* managed with `agentbox hub jobs` (both read the hub's `/api/v1/jobs`). And `prune --all` removes docker containers, volumes, and snapshots — run `--dry-run` first.

See [Background & parallel](background-and-parallel.md), [Core concepts](core-concepts.md), and [Configuration](configuration.md).
