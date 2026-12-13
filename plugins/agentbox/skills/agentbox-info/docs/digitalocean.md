<!-- Generated from apps/web/content/docs/(providers)/digitalocean.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# DigitalOcean

Run your agents on a DigitalOcean Droplet with full root and Docker-in-Docker

Run your agents on a DigitalOcean Droplet you fully control — no local Docker needed. Each box is its own Droplet (1:1) you drive with the same `agentbox` commands as a local box, reached over pure OpenSSH (no third-party agent in the box — you own root). Heads up: a Droplet is a real VM that bills by the hour even while stopped — pause is power-off/power-on, not free — and its Cloud Firewall locks to your current egress IP.

Switch per box with `--provider digitalocean`, or pin it project-wide with `box.provider: digitalocean` in [`agentbox.yaml`](agentbox-yaml.md). Pick DigitalOcean for bare-VM control (full kernel, your own region), a Cloud Firewall locked to your egress IP, and full [Docker-in-Docker](docker-in-docker.md). Cost is roughly $24/mo per _running_ `s-2vcpu-4gb` box (~$0.036/hr). Comparing options? See [local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md), [vercel](vercel.md), and [e2b](e2b.md).

## Set up

The easiest path is the interactive wizard — it signs you in and bakes the base snapshot in one flow:

```bash
agentbox install        # then select digitalocean
```

Paste a DigitalOcean **Personal Access Token** when prompted — a token with **read + write** scope from the _API → Tokens_ page of your DigitalOcean Console. Credentials persist to `~/.agentbox/secrets.env`; project `.env` files are never harvested. `install` also bakes the base snapshot (a one-time `agentbox prepare --provider digitalocean` under the hood) with the AgentBox runtime — `agentbox-ctl`, tmux, the VNC stack — so every new box boots ready in ~15-20s. The base carries no agent; see [Prepare snapshot](#prepare-snapshot).

For CI or scripted setup, run the explicit equivalents:

```bash
agentbox digitalocean login                 # credentials only
agentbox prepare --provider digitalocean    # bake the agentless base snapshot
```

> **NOTE**
>
> The token needs **write** scope — read-only tokens can't create Droplets. Auth is a single API
> token; there's no OAuth app or `doctl` to install.

## Use it

```bash
agentbox digitalocean claude
```

`agentbox digitalocean create|claude|codex|opencode|pi` is sugar for the same command with `--provider digitalocean`.

## Prepare snapshot

DigitalOcean can't build an image from a Dockerfile, so a one-time base snapshot must be baked before the first `create`. `agentbox prepare --provider digitalocean` boots a throwaway Droplet, runs the install script, snapshots the result, then cleans up.

```bash
agentbox prepare --provider digitalocean
```

The snapshot is a shell mirror of the Docker box image (Node, Python, Docker, the VNC stack, Google Chrome, and the `agentbox-ctl` supervisor). First run takes ~15–20 minutes; after that, every `create --provider digitalocean` boots from it in ~15–20s. Re-running is idempotent — pass `--force` to rebake.

The base carries **no agent**. Add one as its own snapshot, on top of the base:

```bash
agentbox prepare --provider digitalocean --agents claude
```

That boots the base, runs just Claude Code's install recipe and re-snapshots. `agentbox claude --provider digitalocean` then boots that snapshot with the agent already in place. Each agent set gets its own record, so baking `--agents codex` later does not invalidate the claude one, and each rebake deletes only the snapshot it replaces.

Skipping this is fine: a box whose agent isn't baked installs it on first use (~30–60s), and the result is identical — the bake and the on-demand install run the same recipe. It just moves that minute from bake time to every box's create.

When you upgrade AgentBox, `create --provider digitalocean` notices if the new install would bake a different snapshot (the comparison is checksum-based on the baked files — CLI version strings on their own don't count) and offers to rebake inline; with `-y` or non-TTY it instead warns loudly and boots on the existing snapshot. `agentbox digitalocean login` also nudges you toward `agentbox prepare --provider digitalocean` on the first successful login.

Every bake pins `box.imageDigitalocean` to the new base's name. A bake on another machine (a control box's hub) replaces the base without re-pinning this machine's config, so the pin can name a snapshot that is gone. `create` then boots the current prepared base and warns that the pin is stale; clear it with `agentbox config unset box.imageDigitalocean --global` (or `--project`). If the prepared base itself was deleted, `create` names it and asks you to run `agentbox prepare --provider digitalocean`. An image ref that is neither one of your snapshots nor a DigitalOcean image fails naming the ref.

> **If the bake fails installing Claude Code**
>
> The bake installs Claude Code with Anthropic's native installer, whose CDN
> occasionally returns a Cloudflare 403 to cloud-datacenter egress IPs. The bake
> retries three times and then aborts rather than shipping a Claude-less snapshot.
> If it keeps failing, switch to the npm installer:
>
> ```bash
> agentbox prepare --provider digitalocean --agent-setting claude.install=npm
> # or persist it: agentbox config set claude.install npm
> ```
>
> `npm` installs `@anthropic-ai/claude-code` and symlinks it into the same
> `~/.local/bin/claude` path the native installer uses, so the box behaves
> identically. Bake-time only — changing it re-bakes the snapshot.

> **HEADS UP**
>
> The bake costs a few minutes and a few cents, but you only do it once per account.

## Create a box and run an agent

Once login and prepare are done, `create`/`claude`/`codex`/`opencode`/`pi`/`shell` behave exactly like local Docker — only `--provider digitalocean` (or the pinned config) differs. The workspace is seeded from a host git bundle plus your uncommitted and untracked changes, the same as the other clouds (see [teleport a project](teleport-a-project.md) and [sync & git](sync-and-git.md)).

```console
$ agentbox create -y --provider digitalocean
# Droplet provisioned + firewall locked + SSH up (~60-90s cold, ~15-20s from snapshot)

$ agentbox shell 1 --no-tmux -- uname -a
Linux agentbox-7f3a ... x86_64 GNU/Linux
```

Or jump straight into an agent, which auto-creates the box:

```bash
agentbox claude --provider digitalocean
```

See [run an agent](run-an-agent.md), [access your box](access-your-box.md), and [background & parallel](background-and-parallel.md).

## Sizes and regions

The default VM is `s-2vcpu-4gb` (2 vCPU / 4 GB / 80 GB SSD, ~$24/mo while running) in region `nyc3` (New York). On DigitalOcean, `--size` is the **Droplet size slug** and `--location` is the **region**. Change them per box, or pin them with `box.sizeDigitalocean` and `box.digitaloceanRegion` (precedence: flag > `box.size<Provider>` > `box.size` / `box.digitaloceanRegion`) — see [configuration](configuration.md).

```bash
agentbox create -y --provider digitalocean --size s-4vcpu-8gb --location fra1
```

Common regions are `nyc1`/`nyc3` (New York), `sfo2`/`sfo3` (San Francisco), `ams3` (Amsterdam), `fra1` (Frankfurt), `lon1` (London), `sgp1` (Singapore), `tor1` (Toronto), `blr1` (Bangalore), and `syd1` (Sydney). `--location` on a provider other than DigitalOcean/Hetzner is ignored with a warning.

After the box comes up, AgentBox reports the **real** provisioned resources for the chosen plan — e.g. `provisioned 4 vCPU / 8 GB RAM / 160 GB disk` — and stores them on the box record.

### Preflight validation

Before AgentBox creates any billable resource (firewall, SSH key, Droplet), it validates your size + region choice against DigitalOcean's live `/sizes` catalog and fails fast with an actionable message — so a typo never bills you for a half-created box:

- **Unknown size** (`--size s-99vcpu`) → lists valid available size slugs.
- **Unavailable size** → rejected, with available alternatives.
- **Size not offered in the region** (`--size s-4vcpu-8gb --location <where it isn't sold>`) → lists where it _is_ offered and reminds you of `--location`.
- **Disk too small** for the base snapshot → asks for a larger size.

> **Account Droplet limits**
>
> New DigitalOcean accounts start with a low Droplet limit. If DigitalOcean refuses the create
> because you've hit it, AgentBox surfaces the limits explanation and points you at the DigitalOcean
> Console (**Account → your team → Droplet limit**) to request an increase. An out-of-capacity error
> suggests trying another `--location`.

## Projects

DigitalOcean groups resources into **Projects** (for billing and visibility). By default every box lands in your account's **default project** — which is fine until you keep client or environment work separate.

`agentbox digitalocean login` asks which project new boxes should go into (when your account has more than one) and stores the answer in `box.digitaloceanProject`. You can also set it directly, with either the project's name or its UUID:

```bash
agentbox config set box.digitaloceanProject client-x
```

Because it's a normal config key it follows the usual [precedence](configuration.md) — so a repo can put its own boxes in their own project via `agentbox.yaml`, while everything else uses your global choice:

```yaml
defaults:
  box:
    digitaloceanProject: client-x
```

Leave it unset for today's behavior (the account default project). A name that doesn't match any of your projects fails **before** anything is created, listing the real ones. To go back to the default project later:

```bash
agentbox config unset box.digitaloceanProject
```

(The settings form's **Project** field can set or change the project, but not clear it — a blank field there means "leave unchanged", since the form doesn't show the saved value. `agentbox digitalocean login` can clear it, by choosing _Skip_.)

> **Placement is best-effort**
>
> DigitalOcean has no project field on Droplet-create, so AgentBox assigns the box to its project
> immediately *after* creating it. If that one call fails (an API blip, a token without project
> write), the box is still created and fully usable — it just stays in the default project, and the
> create log says so. A working box is never torn down over a grouping error.

The temporary Droplet that `agentbox prepare` bakes the base snapshot on is placed in the same project, so it doesn't show up in the default one for the few minutes it lives.

## Memory and swap

Every DigitalOcean box gets a `/swapfile` when it boots: min(RAM, 8 GiB), at least 2 GiB, never more than a quarter of the free disk, with `vm.swappiness=10` so it only catches overflow. Without it, an agent running subagents on the default `s-2vcpu-4gb` (4 GB) can be killed by the kernel's out-of-memory killer while `agentbox list` still says `working`. The swap survives stop/start and reboots, and control boxes made with `agentbox hub deploy digitalocean` get it too.

Set the size, or turn it off, with `box.swap`:

```sh
agentbox config set box.swap 4G    # a fixed size (or e.g. 2048M)
agentbox config set box.swap off   # no swap
agentbox config unset box.swap     # back to auto
```

It applies to boxes created after the change. If an agent still runs out of memory, use a bigger `--size`.

## Firewall

Each box gets its own DigitalOcean Cloud Firewall: inbound TCP port 22 only from the machines you use the box from (plus the mandatory allow-all outbound rules DigitalOcean requires, or the Droplet would have no egress). All box traffic flows over SSH, so port 22 from your own machines is genuinely all that's exposed.

The allowed set is **per machine**. The machine that creates the box is added first; when you attach from another computer (with your provider keys and the box's SSH key on it), that computer adds its own egress IP alongside, and neither locks the other out. Each machine only ever replaces its own entry, labelled with its hostname, so a new IP on one machine never removes another's. A box keeps up to 10 entries; past that the least recently written goes first. On a [deployed hub](deployed-hub.md), the control box's own entry is never removed.

AgentBox connects to the box over its public IPv4, so the rule admits your host's **IPv4** egress address, detected over IPv4 even on a dual-stack (IPv6-capable) network. If no IPv4 egress can be detected (an IPv6-only network, or every probe blocked), the command fails with a message listing what each probe returned. To supply the address yourself, set `AGENTBOX_DIGITALOCEAN_FIREWALL_SOURCE=<cidr>` (or use `--inbound open`) on `create`, and pass `--source <cidr>` to `agentbox digitalocean firewall sync`. An address you set by hand is pinned: the automatic repairs leave it alone (useful behind a split-tunnel VPN), and `agentbox digitalocean firewall sync <box>` without `--source` switches back to detection. `--source` does not take `0.0.0.0/0`; to open SSH to the world use `agentbox inbound <box> open`, and `agentbox inbound <box> locked` closes it again.

If you change networks (new Wi-Fi, VPN toggle), your egress IP changes. The relay notices: it re-checks your IP every 5 minutes (only while you have a running Hetzner or DigitalOcean box, so it makes no calls otherwise) and updates this machine's entry on every running box. The first attach after a change also repairs it. To do it by hand, `agentbox digitalocean firewall sync <box>` re-detects your IP and updates this machine's entry with no reboot:

```bash
agentbox digitalocean firewall sync smoke
agentbox digitalocean firewall show smoke   # inspect the current rules
```

> **TIP**
>
> Moved networks and `agentbox shell` times out before the relay caught up? Run `agentbox digitalocean firewall sync <box>`. `agentbox digitalocean firewall show <box>` lists which machine owns which address.

To reach a box from **another device** (a phone over Terminus/Blink, with your laptop off), open the firewall and hand the device a key: `agentbox inbound <box> open` then `agentbox connect <box> --add-key <device.pub>`. The baked sshd is key-only, so `open` exposes port 22 to the internet but only your keys get in. See [remote access](access-your-box.md#use-a-box-with-your-laptop-offline).

## Web apps, checkpoints, and Docker

The box's standard capabilities work as on any provider, with a few DigitalOcean specifics:

- **Web apps / preview URLs.** `agentbox url <box>` returns a URL, and the in-box portless proxy mirrors it so `https://<box-name>.localhost` resolves the same content from your host browser and from inside the box. `agentbox screen` works too. See [web apps & tunnels](web-apps-and-tunnels.md) and [browser & screen](browser-and-screen.md).
- **Checkpoints** map to DigitalOcean Droplet snapshots. A running box's disk is flushed first; if that fails the checkpoint is refused, so retry or stop the box and checkpoint it while it is off. Set a per-provider default with `agentbox checkpoint set-default --provider digitalocean <ref>`. See [checkpoints & pausing](checkpoints-and-pausing.md).
- **Docker-in-Docker works** unmodified. See [Docker-in-Docker](docker-in-docker.md).
- **Services & tasks** from `agentbox.yaml` run via the in-box supervisor. See [services & tasks](services-and-tasks.md).

```bash
agentbox checkpoint create smoke setup
```

> **TIP**
>
> Because DigitalOcean checkpoints are full-disk snapshots, capturing one after your project's setup
> lets later boxes boot ready-to-go and skip workspace seeding.

## Specs

| Spec             |                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Base image       | Ubuntu 24.04 snapshot                                                                                                              |
| Build method     | Baked snapshot — install script on a throwaway Droplet then `snapshot` (`agentbox prepare --provider digitalocean`); no Dockerfile |
| Docker-in-Docker | Yes (full root, unmodified)                                                                                                        |
| SSH              | Yes — one persistent OpenSSH ControlMaster per box                                                                                 |
| Arch             | x86_64 (amd64)                                                                                                                     |
| Live snapshots   | Droplet snapshots; pause = power-off/power-on and a stopped Droplet still bills                                                    |
| Preview URL      | SSH local port forward via `ssh -O forward`, mirrored to `https://<box-name>.localhost` (Portless)                                 |

## Caveats

- **Pause still bills.** DigitalOcean charges the full hourly rate even for a _stopped_ (powered-off) Droplet — the resources stay reserved. Destroy the box (`agentbox destroy <box> -y`) to stop billing entirely — it deletes the Droplet, its firewall, and the per-box SSH key.
- **No live stats.** `agentbox top` and `dashboard` render `—` for CPU/mem; the create/list API doesn't stream per-Droplet metrics.
- **No shared credential volume.** Agent credentials are pushed to each box via scp at create time (DigitalOcean has no shared-volume primitive).
- **Agent env rides a 0600 file, not the VPS user data.** Cloud-init user data is readable from inside the box, so forwarded keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) and a named account's token are written to `/run/agentbox/agent.env` (mode `0600`, box user) at create and on every start, and the agent launcher sources it. They are re-read from the host that starts the box, so start it from where those keys are set.
- **IPv4 only.** SSH targets the Droplet's public IPv4 address; IPv6-only host networks aren't exercised yet.
- **Clean up orphans** with `agentbox prune --provider digitalocean` (lists Droplets not tracked in this CLI's state and offers to delete them); the `DIGITALOCEAN_TOKEN` also lives in `~/.agentbox/secrets.env` if you prefer the DigitalOcean dashboard or REST API.

> **HEADS UP**
>
> Destroying is the only way to stop billing. A stopped box keeps accruing the hourly charge.
