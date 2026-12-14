# Daytona

Run your agents in a managed **Daytona** cloud sandbox when the work outgrows your laptop or a teammate needs to attach. No local Docker is needed. A box defaults to **2 cores / 4 GB RAM / 20 GB disk**, and you drive it with the same `agentbox` commands as a local box.

AgentBox runs on **Daytona v2** (app.daytona.com, SDK `@daytona/sdk` 2.x). Every box is a **Linux VM** (Firecracker) created as a persistent sandbox, so `agentbox pause` keeps CPU state and memory: a running agent, build or dev server picks up where it left off. Pause takes about 2.5 s and resume about 3 s (measured).

Use it for one box with `--provider daytona`, or for a whole project with `box.provider: daytona` in [`agentbox.yaml`](agentbox-yaml.md). Compare with [local-docker](local-docker.md), [hetzner](hetzner.md), [vercel](vercel.md) and [e2b](e2b.md).

> **Moving from an older AgentBox (Daytona v0)**
>
> Boxes, snapshots and credential volumes made by an AgentBox before Daytona v2 live on Daytona v0 (app.daytona.io), which this version no longer drives. Your API key works on both. Then:
>
> - Every command on an old box fails with a message saying so. Delete the sandbox from [app.daytona.io](https://app.daytona.io) (it keeps billing while it runs there), then drop the local record with `agentbox destroy <name>` (it removes only the record; the v0 sandbox is not touched).
> - The old base snapshot can't boot on v2: `daytona-prepared.json` from before reads as "not prepared". Run `agentbox prepare --provider daytona` once.
> - A `box.imageDaytona` pin naming an old `agentbox-base-*` snapshot fails the create with a message to re-bake.
> - Old checkpoints don't carry over; take new ones.
> - `box.daytonaClass` is gone (there is one class). An old config still loads, with a warning that the key was removed.
> - `agentbox daytona resync` is gone with the credential volumes (see [Credentials](#credentials)).

## Idle boxes

AgentBox pauses a box after **25 idle minutes**. The pause keeps memory, so the dev server, tmux sessions and the agent's session are still there when it resumes.

Set `box.daytonaTimeoutMs` to choose the idle time (`5400000` for 90 minutes), or `0` to never pause for idleness. A box is never paused while an agent is working, and a box you use only through an attached shell, with no agent running, is left alone.

The setting is read when a box is created, on the machine that creates it: your PC for `agentbox create`, the control box for a box made from the web UI or the tray. A change applies to new boxes only.

Use a paused box (`agentbox shell`, `agentbox claude`, …) and it resumes.

> **The host does this, not Daytona**
>
> Daytona's idle timer counts authenticated preview traffic as activity, and the host relay polls every box continuously, so Daytona's timer never runs out for a box AgentBox is tracking. The host enforces the timeout itself. Daytona's timer is set to the same window with a **pause** action, as the backstop for when the relay isn't running (laptop asleep, `agentbox relay stop`). That backstop pauses a box even while its agent is working, since work inside the box is not activity to Daytona. A pause loses nothing, and the box is created with `wakeOnRequest`, so the hub's next poll (or an attach, or a preview link) resumes it and the agent carries on.

### The 24-hour lifetime

Daytona also has a wall-clock lifetime per start or resume, 24 hours at most on the Starter plan (a longer one is refused). AgentBox sets it to 24 hours with a pause at the end, and the keepalive re-anchors it to a full 24 hours whenever it holds a working box open. A box that does reach it is paused, not deleted, and resumes on next use. Unset, Daytona's default would have been 300 s.

## Set up

The interactive wizard takes your API key and bakes the base image in one flow:

```bash
agentbox install        # then select daytona
```

Paste a **`DAYTONA_API_KEY`** when prompted; the wizard offers to open [the keys page](https://app.daytona.com/dashboard/keys) first. There is no browser sign-in: the key is the whole auth. If you paste a **JWT** instead, you're also asked for a **project ID** (`DAYTONA_PROJECT_ID`): Daytona v2 scopes a JWT to a project, while an API key carries its own. Credentials persist to `~/.agentbox/secrets.env`; project `.env` files are never harvested. `DAYTONA_V2_API_URL` overrides the API endpoint (the v0-era `DAYTONA_API_URL` / `DAYTONA_TARGET` mean nothing to the v2 client).

For CI or scripted setup:

```bash
agentbox daytona login                 # credentials only
agentbox prepare --provider daytona    # bake the base image
```

## Use it

```bash
agentbox daytona claude
```

`agentbox daytona create|claude|codex|opencode|pi` is sugar for the same command with `--provider daytona`.

## Prepare image

Daytona does **not** build the box image on first `create`. Run `agentbox prepare --provider daytona` once: it builds a **base image** on Daytona (runtime + your agent static config: plugins, skills, settings, Codex/OpenCode config) and pins its id into config as `box.imageDaytona`, so later creates boot in seconds.

```bash
agentbox prepare --provider daytona
```

How the build works: AgentBox writes a Dockerfile whose first line is `FROM` the box image CI publishes for this exact build context (`ghcr.io/madarco/agentbox/box:sha-<context-sha>`), then the seed layers, and hands it to Daytona's builder (`images.buildFromContext`). Nothing is booted. Measured: about 45 s for a small layer on top, about 2 minutes for the whole bake.

- **A locally modified `Dockerfile.box`** (you're developing AgentBox itself) has no published image, so the bake builds the whole Dockerfile on Daytona instead, from exactly the files it COPYs. Measured at about 2 minutes 15 s.
- **`box.daytonaVmBaseImage`** names another published image to build FROM (a private mirror, your own build). It must be amd64 with an explicit tag or digest; changing it changes the bake fingerprint.

The image lives in a **city-level region**: Daytona refuses `earth`, `us` and `eu` as an image's home ("too broad for an image"), so the bake goes to `us-east` unless `box.daytonaRegion` names a narrower region, which is then used for both. A box requested in `earth` boots from it.

If `box.imageDaytona` names a base image that no longer exists (a bake on another machine, such as a control box's hub, replaced it), `create` boots the current prepared base and warns that the pin is stale; clear it with `agentbox config unset box.imageDaytona --global` (or `--project`).

### Agents are a separate tier

The base carries **no agent**. Add one as its own image:

```bash
agentbox prepare --provider daytona --agents claude
```

The agent recipe is appended to the same Dockerfile, so Daytona's builder serves every layer below it from cache. Each agent set gets its own record, so baking `--agents codex` later does not invalidate the claude one, and each rebake deletes only the image it replaces.

Skipping this is fine: a box whose agent isn't baked installs it on first use (~30–60 s), and the result is identical — the bake and the on-demand install run the same recipe.

When you upgrade AgentBox, `create --provider daytona` notices if the new install would bake a different image (checksum-based on the baked files) and offers to rebake inline; with `-y` or non-TTY it warns and boots the existing image. `agentbox daytona login` also nudges you toward `prepare` on the first successful login.

### Size

Resources apply **per box at create**: `--size <cores>-<GB RAM>-<GB disk>`, or `box.sizeDaytona` / `box.size`.

```bash
agentbox create --provider daytona --size 4-8-40
```

The default is **2 cores / 4 GB / 20 GB disk**. The Starter plan allows up to 64 cores, 128 GB RAM and 512 GB disk per sandbox. A box booted from a checkpoint can have a different size from the box it was captured from.

### Region and price

Boxes run in **`earth`** by default: Daytona's cheapest price multiplier (1.0x), where Daytona places the box in a city that holds its image. Pin one with `box.daytonaRegion` or `--location` (`us`, `us-east`, `us-east-ash-1`, …); a narrower region costs more (`us-east-ash-1` measured at 2.0x). Which regions an organization may use is Daytona's answer at create: `eu` was "unavailable" for our org.

Pricing is per second: CPU per core-hour, RAM $0.0162/GiB-h, persistent disk $0.000108/GiB-h, all times the region multiplier. A paused box holds no CPU or memory.

## Workspace seeding

Docker bind-mounts your `.git/`; Daytona can't, so each box is seeded from a host git clone plus your uncommitted and untracked files. Booting from a checkpoint skips the seed entirely. See [teleport a project](teleport-a-project.md).

> **WHY**
>
> `git push` from inside a Daytona box works without your SSH keys ever entering the sandbox —
> pushes tunnel back through the host relay. See [sync & git](sync-and-git.md).

## Credentials

Agent _static config_ is baked into the image at `prepare` time. _Renewable tokens_ (Claude `.credentials.json`, Codex/OpenCode `auth.json`) are uploaded into each box at create, the way [Hetzner](hetzner.md) does it, and the hub's credential fan-out sends fresh tokens to running boxes after you log an agent in again on the host.

There are no credential volumes any more: on Daytona v2 a sandbox with a volume attached cannot pause, and disk volumes were not enabled for our organization. See [run an agent](run-an-agent.md) for logging agents in on the host.

## Docker in the box

Docker works in every box. The image ships `dockerd`; AgentBox creates the box with `DAYTONA_DOCKER_START=off` and starts it with its own launcher (overlay2 storage), because Daytona's own start mode leaves the socket unusable for the `vscode` user. `docker run` works as `vscode`, including non-root containers. See [docker in docker](docker-in-docker.md).

## Attach and exec

Interactive attach goes over Daytona's **SSH gateway** with a per-box access token scoped to SSH on that one sandbox (`ssh -p 2222 '<sandboxId>#<token>'@<gateway>`), valid for an hour. v2 has no token revoke call, so the token's lifetime bounds it. Exec and file transfer go through the Daytona SDK. Both land as `vscode`, in `/workspace`.

## Preview URLs

Cloud boxes run the same `@agentbox/relay` in box mode, reached over preview URLs:

- **Signed** — token embedded in the URL; a browser attaches by click. Used by `agentbox url` and `agentbox screen`. Up to 7 days.
- **Header-token** — used by programmatic clients (the host poller, cp/upload helpers). This token expires an hour after it is minted and changes on resume; the host poller re-mints it when the proxy refuses a poll. The URL itself stays the same across pause and resume.
- **Per-service** — every `services.*.expose.port` in `agentbox.yaml` gets its own URL, alongside the WebProxy URL on port **8080**.

```bash
agentbox url       # the box's web preview URL
agentbox screen    # the noVNC desktop (port 6080)
```

> **TIP**
>
> AgentBox gives the host browser and the in-box agent **symmetric** `https://<box-name>.localhost` URLs via Portless. See [web apps & tunnels](web-apps-and-tunnels.md) and [browser & screen](browser-and-screen.md).

## Checkpoints

A checkpoint is a **Daytona image** captured from the running box (`captureImage`, filesystem only), paired with a local host manifest. The capture is live: the box keeps running, and nothing reconnects. Measured at about 55 s until the image is ready.

```bash
# capture /workspace state (deps installed, DB seeded, …) and make it the default
agentbox checkpoint create --set-default
```

`--set-default` writes `box.defaultCheckpointDaytona`, a per-provider key so Docker creates in the same project don't pick up an image they can't resolve. Booting from a checkpoint **skips workspace seeding** and starts fresh (no processes from the source box), at any size:

```bash
agentbox create --provider daytona --checkpoint setup
```

Differences from Docker: no `--merged` (images are flattened by construction) and no `--replace` (`checkpoint rm` then recreate). Daytona's memory snapshots (processes included) are not used: a restored box would come back running the source box's relay with its identity. Full mechanics in [checkpoints & pausing](checkpoints-and-pausing.md).

## Specs

| Spec             |                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| Platform         | Daytona v2, Firecracker VM, persistent sandbox, user `vscode`                                         |
| Base image       | Daytona image built by `agentbox prepare --provider daytona` FROM the published box image             |
| Docker-in-Docker | Yes (`dockerd` started by AgentBox, overlay2)                                                         |
| SSH              | Daytona SSH gateway with a per-box access token (interactive attach)                                  |
| Arch             | x86_64 (amd64)                                                                                        |
| Checkpoints      | Live image capture, ~55 s; the box keeps running                                                      |
| Pause            | Keeps CPU state and memory; ~2.5 s pause, ~3 s resume                                                 |
| Idle             | Paused after 25 min idle by the host (Daytona pauses at the same window as a backstop)                |
| Lifetime         | 24 h per start or resume, re-anchored while an agent works; paused, not deleted, when reached         |
| Preview URL      | Signed link per port (1 h default, up to 7 days); header token for the host poller, re-minted hourly |

## Caveats

- **`prepare` is required** — Daytona doesn't build the image on first create.
- **Regions depend on your Daytona organization** — a region it can't use fails at create (`region 'eu' is unavailable`).
- **No live stats** — `agentbox top` and `dashboard` render `—` for cloud CPU/mem and no live attach pane.
- **`download.env|config|claude` not implemented for cloud** — `download.workspace` works.

```bash
# find and clean up Daytona sandboxes AgentBox no longer tracks
agentbox prune --provider daytona
```

Every command honors `box.provider`, so once a project pins Daytona the whole CLI routes there. Flag-level detail is in the [CLI reference](cli.md); the per-provider config keys (`box.imageDaytona`, `box.sizeDaytona`, `box.daytonaRegion`, `box.daytonaTimeoutMs`, `box.daytonaVmBaseImage`, `box.defaultCheckpointDaytona`, `box.bundleDepth`, `box.provider`) are in [configuration](configuration.md).
