<!-- Generated from apps/web/content/docs/(providers)/remote-docker.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Remote Docker

Run your agents on a machine you already own, using Docker over SSH

Run boxes on a machine you already own instead of your laptop or a cloud: the workstation under the desk, a spare Mac, a team server. AgentBox SSHes in and drives **that machine's Docker engine**, so the box gets its CPU, its RAM and its disk while your laptop stays cool and its fans stay quiet. No account, no API token, no bill — if `ssh <host> docker version` works from your terminal, you can run boxes there.

```bash
agentbox remote-docker add buildbox marco@10.0.0.9   # register the host once
agentbox docker:buildbox claude                      # then run boxes on it
```

You register a machine under a short **alias**, then address it as `docker:<alias>`: "docker, but over there". Pick Remote Docker when you have a machine with real resources and want the local-Docker experience on it — a fast Dockerfile-based image, `docker commit` checkpoints, instant `docker pause`, and full [Docker-in-Docker](docker-in-docker.md). Comparing options? See [local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md), [vercel](vercel.md), and [e2b](e2b.md).

## Set up

There is no login step, because there is no credential. The provider connects **as you**, using your own `~/.ssh/config`, your agent and your `known_hosts`. It mints no keys for the connection and reads no tokens. You need one thing on the remote machine: Docker, on the login-shell `PATH` of the user you SSH in as.

The install wizard walks you through it — `agentbox install`, pick **Remote Docker**, and it prompts for the alias name and SSH connection, then offers to bake the image. Or do it directly:

Register the host under an alias. The second argument is the SSH connection — an `~/.ssh/config` alias or `[user@]host[:port]`:

```bash
agentbox remote-docker doctor marco@10.0.0.9            # check if the host is compatible
agentbox remote-docker add buildbox marco@10.0.0.9      # alias `buildbox` → marco@10.0.0.9
agentbox remote-docker add mini dev@10.0.0.9:2222       # a custom port works too
```

`add` probes the connection end to end — SSH reachable, `docker` found, daemon answering — then **bakes the box image on the host** so your first `create` is instant (pass `--no-bake` to skip; it builds lazily on first create). The build is driven by your [hub](hub.md) — this machine's, or your [control box](deployed-hub.md) once the host has been shared with it (which `add` does for you) — never inline by the CLI, so it runs in the same place `agentbox prepare` would put it. Pass `--default` (or `--global`) to also make it the default host, so you can drop the `docker:<alias>` prefix. Check a host any time with:

```bash
agentbox remote-docker doctor buildbox
```

Boxes are created against the **alias**, not the raw address — so when the machine's IP changes, one command retargets every box you created on it:

```bash
agentbox remote-docker update buildbox marco@10.0.0.42  # existing boxes follow
```

To re-bake later (e.g. after an AgentBox upgrade), run `agentbox prepare --provider docker:buildbox`.

This isn't a required step, unlike the cloud providers' `prepare`. A remote engine can build from a Dockerfile, so `create` ensures the image itself if it's missing — `prepare` just does the slow part when you're not watching.

> **NOTE**
>
> Every host must be a registered alias — `docker:<alias>` (and `--remote-host <alias>` / `box.remoteDockerHost`) reject a raw connection string with "register it first". The alias is what gets baked into each box's id, which is why `update` can move a box to a new address without recreating it. The SSH connection you register can itself be an `~/.ssh/config` alias, so keys, ports and `ProxyJump` keep working — AgentBox hands it to `ssh` untouched.

## Use it

```bash
agentbox docker:buildbox claude          # start Claude in a box on buildbox
agentbox docker:buildbox create          # just the box
agentbox create --remote-host buildbox   # same thing, explicit flag
```

With a default host set, plain `--provider remote-docker` works too. Multiple machines need no extra setup — name each one as you go, and each box remembers the machine it lives on:

```bash
agentbox docker:buildbox claude     # the big Linux box
agentbox docker:gpu-rig claude      # the GPU machine
agentbox docker:mac-mini claude     # the Mac in the closet
```

The [hub](hub.md) web UI and the macOS tray also list each registered host as a **Docker (&lt;alias&gt;)** option in their create-box provider pickers, so you can start a box on a specific machine without the terminal.

Everything else is the same as any other box: `list`, `shell`, `logs`, `url`, `checkpoint`, `pause`, `destroy`.

## Use a Mac Mini as dev box

Enable Remote Login from: System Settings → General → Sharing → turn on Remote Login

then from your pc:

```bash
ssh username@mac-mini-ip
```

Then for extra safety enable key-based auth:

```bash
ssh-copy-id username@mac-mini-ip
```

The Mac must have either Docker or OrbStack installed.

## How it works

Remote Docker is a **cloud** provider that happens to speak Docker. That sounds like a contradiction, and the reason it isn't is worth understanding, because it explains the one real behavioral difference.

The [local Docker](local-docker.md) provider bind-mounts your repo's `.git/` straight into the container. That's what makes an in-box commit land in your host repo instantly, with no sync at all. A bind mount cannot cross a network — so on a remote engine, your workspace has to be **synced** rather than shared, exactly like [Hetzner](hetzner.md) or [Daytona](daytona.md):

- **Into the box**, at create: a shallow git clone plus your uncommitted and untracked changes, carried over as-is. Your working state arrives intact.
- **Your agent config**, at every create: the box image on the remote engine is shared and agentless, so it holds none of your host config. AgentBox uploads the static config of the box's own agent (`~/.pi/agent`, `~/.claude`, `~/.codex`, …, plus the shared `~/.agents` skills) into each new box, symlinks resolved on your machine, and pushes the login separately — the same split the cloud providers use.
- **Back out**, on `git push`: the box's branch travels home as a git bundle through the host relay, and the push runs from _your_ machine with _your_ credentials. The remote machine never sees a git credential. See [sync-and-git](sync-and-git.md).

Everything reaches the box over **one SSH connection per box** (an OpenSSH ControlMaster), so `docker` commands don't pay a handshake each time. The box's web app, VNC and sshd are published on the remote's loopback and forwarded to yours, so `agentbox url` opens in your browser as usual.

`agentbox open` and `agentbox code` work too, via `ProxyJump`: your SSH hops through the remote machine, which dials the box's published sshd port on its own loopback. That's plain OpenSSH, so VS Code Remote-SSH and sshfs work with no tunnel for AgentBox to keep alive.

### Checkpoints

A [checkpoint](checkpoints-and-pausing.md) is a `docker commit` on the remote engine — fast, and as big as a docker image.

```bash
agentbox checkpoint create my-box --name setup --set-default
```

> **NOTE**
>
> A checkpoint lives on **the engine that made it**. Boot a box on a different machine and AgentBox
> can't find that image there, so it builds a fresh box from the base image instead of failing.
> Checkpoints don't follow you between machines.

## Share a host with your control box

With a [control box](deployed-hub.md) configured, your laptop stops being the
machine that runs boxes — which is the point, but an engine registered here means
nothing there: the alias resolves through _your_ `~/.ssh/config`, and the hub has
neither that config nor your ssh agent.

```bash
agentbox remote-docker share buildbox
```

That does three things:

1. expands the alias with `ssh -G` into a real host / user / port,
2. **mints a dedicated key for the hub** and installs its public half in the
   engine's `~/.ssh/authorized_keys` (over the access you already have — your own
   key never leaves this machine), and
3. sends both to the control box, which probes ssh **and** docker with that key
   before saving. If it can't reach the engine, nothing is registered.

`agentbox remote-docker add` does this **automatically** when a control box is
configured — a host only this laptop can reach is a half-registered host — and a
`hub setup` / `hub deploy` re-shares every host you had shared before, so a
rebuilt control box doesn't lose them. Pass `--no-share` to keep an engine to
yourself; nothing is installed on it then.

Once shared:

- `agentbox docker:buildbox claude` is **built by the control box** (it clones the
  repo itself), so the box keeps running with your laptop closed.
- `agentbox prepare --provider docker:buildbox` bakes from there too — as does the bake `agentbox remote-docker add` runs for you.
- The engine shows up in the hub's web UI create picker as `Docker (buildbox)`.

`agentbox remote-docker unshare buildbox` reverses it: the control box forgets the
host and the key it was given is removed from the engine's `authorized_keys`.

> The control box dials the engine **directly**, so it has to be reachable from the internet (or
> over a VPN both share) — a laptop behind NAT is not. The one engine that always works is your
> control box's own: see `docker:hub` below.

## `docker:hub` — your control box's own engine

A control box runs docker; that is what the hub itself runs on. Setup registers
that engine as the host **`hub`** on both sides, so:

```bash
agentbox docker:hub claude          # a box on the control box's own docker
```

and — because a control box otherwise leaves you with no docker-shaped provider
at all — if your default was still plain `docker`, setup moves it:

```yaml
box:
  provider: remote-docker
  remoteDockerHost: hub
```

`docker:hub` is the shorthand you type; the pair above is what gets stored, so
`agentbox config get box.provider` answers `remote-docker`. Plain `agentbox create`
then keeps making the same kind of box, on a machine that stays on. Pin something else any time with
`agentbox config set box.provider <name>`, and `agentbox hub destroy` puts it
back to `docker`.

**From another computer.** A `docker:hub` box shows in `agentbox ls` on every
enrolled computer with its real provider and state, and the hub-side actions work
from all of them (the web UI, the tray, start/stop/pause/destroy, checkpoints,
services and logs, `agentbox git …`): they run on the control box, which owns the box. Attaching,
shells and `cp` talk to the box **directly**, through the control box's SSH, and
that access belongs to the computer that deployed the control box alone (it is
root on the control box, firewalled to that computer). So from any other computer
those commands stop with a message saying so. For boxes you want to drive from
several computers, use a cloud provider.

## Good to know

- **Boxes are unlimited by default.** The remote engine is _your_ machine, so a box isn't capped at some cloud default. Cap it if you want to: `--size 4-8` gives it 4 CPUs and 8 GB (`--cpus` / `--memory` on the container).
- **Ports are fixed at create.** Docker port mappings are immutable for a container's life, so a service you add to `agentbox.yaml` _after_ the box exists is still reachable through the box's web proxy, but won't get its own preview URL until you recreate it.
- **macOS remotes work.** Docker Desktop, OrbStack and Colima are all found, because AgentBox runs `docker` in a login shell on the remote (which is why OrbStack's `~/.orbstack/bin` is on the PATH).
- **Orphaned processes are reaped.** Boxes run with `docker run --init`. If the remote engine doesn't ship `docker-init`, the box starts without it and `create` logs a warning, and zombie processes then build up until the box is recreated.
- **The remote engine is trusted.** Anyone with root on that machine can read the box. This is a "your own machine" provider, not an isolation boundary against the machine's owner.
- **Concurrent boxes share the machine.** Nothing arbitrates between them beyond the limits you set.
- **Host aliases are per machine until you share them.** `agentbox remote-docker add` writes `~/.agentbox/remote-docker-hosts.json` on the machine you ran it on. A [control box](deployed-hub.md) has neither that file nor your `~/.ssh/config`, so it knows nothing about your engines until you run `agentbox remote-docker share <alias>` — see below.

## Configuration

| Key                                 | Meaning                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box.remoteDockerHost`              | Default SSH destination, and where `box.provider: docker:<alias>` stores its host. Overridden by `docker:<host>` / `--remote-host`. Layerable per project via [`agentbox.yaml`](agentbox-yaml.md). |
| `box.sizeRemoteDocker`              | `cpu-memory` GB (e.g. `4-8`) → the container's `--cpus` / `--memory`. Empty = unlimited.                                                                                                              |
| `box.imageRemoteDocker`             | Pin an image ref on the remote engine. Normally leave empty — AgentBox derives a fingerprint-tagged ref and ensures it there itself.                                                                  |
| `box.defaultCheckpointRemoteDocker` | Checkpoint new boxes boot from.                                                                                                                                                                       |

## Commands

```bash
agentbox remote-docker add <alias> <ssh>     # register a host + bake its image (--no-bake, --default)
agentbox remote-docker update <alias> <ssh>  # re-point an alias (existing boxes follow)
agentbox remote-docker list                  # your host aliases (alias: ls)
agentbox remote-docker doctor [alias]        # is this host usable? (ssh + docker)
agentbox remote-docker remove <alias>        # forget an alias (+ default + bake record; asks to confirm, -y to skip; alias: rm)
agentbox remote-docker share <alias>         # let your control box run boxes here (--use-existing-key)
agentbox remote-docker unshare <alias>       # take that back, and revoke the key it was given
agentbox prepare --provider docker:<host>
agentbox prune --provider remote-docker   # reap containers with no local record
```

## Troubleshooting

**`docker` is not on the login-shell PATH.** AgentBox runs `bash -lc docker …` on the remote, so `docker` must be found by a _login_ shell. If `ssh <host> 'bash -lc "docker version"'` fails but `ssh <host> docker version` works, add Docker to that user's profile.

**Cannot SSH to the host.** The provider uses your own SSH config and mints nothing, so the test is simply `ssh <host> true`. If that prompts for a password or a passphrase, set up key auth (or an agent) first — AgentBox connects in batch mode and will not prompt.
