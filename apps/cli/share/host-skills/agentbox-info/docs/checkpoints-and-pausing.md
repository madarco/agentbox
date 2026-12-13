<!-- Generated from apps/web/content/docs/(work)/checkpoints-and-pausing.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Checkpoints & pausing

Freeze a live box for sub-second context switches, and capture warm state new boxes can start from

Beyond "running," a box has four lifecycle states — **paused**, **stopped**, **checkpointed**, and **destroyed** — each a different cost and permanence trade-off.

Two mechanisms are at play, and they're orthogonal. **Pause** and **stop** freeze a _single live box_ for cheap context switching. **Checkpoints** capture a box's accumulated state into a reusable image so _new_ boxes start warm. This builds on the box lifecycle from [Core concepts](core-concepts.md).

## Pause & resume

`agentbox pause <box>` runs `docker pause` — the cgroup freezer stops every process. Zero CPU, RAM stays mapped but pageable, nothing is lost. `agentbox unpause <box>` runs `docker unpause` and resumes in under a second: `vscode-server`, the TypeScript server, and any running agent pick up mid-instruction with no cache to rehydrate.

This is the core trick for working across many boxes. Pause the one you're leaving, unpause the one you're entering — each switch is sub-second.

**In the menu-bar app:**

The menu-bar app can't pause a box, so pause it from the CLI or the hub. To resume a paused box, choose **Resume** in its submenu.

**With the CLI:**

```bash
agentbox pause alpha     # docker pause — 0 CPU, RAM stays mapped
agentbox unpause alpha   # docker unpause — resumes mid-instruction
```

**In the hub web UI:**

On the box's page, click **Pause** in the header, and **Resume** to bring the box back. Each row of the dashboard's box table has the same actions in its menu.

The `<box>` argument is optional — it defaults to the only box in the current project, otherwise resolves by name, id, or project index (see [CLI commands](cli.md) for all flags).

> **TIP**
>
> Pausing is the right move when juggling boxes in parallel — see [Background & parallel
> runs](background-and-parallel.md). A paused box keeps its full RAM working set, so resuming is
> instant but it still consumes memory. `stop` a box you won't touch for a while. On
> [Daytona](daytona.md), what `pause` does depends on the sandbox class: a `container` box (the
> default) is archived to cold storage — no quota while archived, but the first resume is slower and
> nothing running survives; a `linux-vm` box, available to orgs Daytona has authorized for VM
> sandboxes, is frozen with its memory intact, so even running processes survive the resume.

## Stop & start

`agentbox stop <box>` runs `docker stop`: zero cost. The container's writable layer persists, so `/workspace` — including `node_modules`, `.next`, `target`, `.venv`, and in-box `.env` files — survives the stop/start cycle natively. It's the writable layer, not a volume.

`agentbox start <box>` runs `docker start` and relaunches the in-box daemons that die with the container: `agentbox-ctl` (the supervisor), the in-box `dockerd`, and `Xvnc`.

The difference from pause: stop fully shuts the box down, freeing RAM and killing running processes, but everything on disk is intact. Pause keeps processes frozen in place.

**In the menu-bar app:**

Choose **Stop** in the box's submenu. When the box is stopped, the same submenu shows **Start**.

**With the CLI:**

```bash
agentbox stop alpha    # docker stop — writable layer (node_modules included) preserved
agentbox start alpha   # docker start — relaunches ctl/dockerd/vnc daemons
```

**In the hub web UI:**

On the box's page, click **Stop** in the header, or use the menu on the box's row in the dashboard. The hub can't start a stopped box yet: start it from the CLI or the menu-bar app.

On cloud providers, `stop` leaves the sandbox in your account with disk preserved; `start` re-resolves preview URLs and re-registers with the host relay.

> **HEADS UP**
>
> Stopping kills any running agent process and live services inside the box — only on-disk state
> survives. If a Claude or Codex session was running, you'll start a fresh one on next attach. To
> freeze a running agent in place instead, use `pause`.

## Persistent boxes

Most boxes are expendable. The relay pauses idle ones once more than `autopause.maxRunningBoxes` are running, a cloud box lapses when its keepalive window runs out, and `agentbox prune` drops records whose container is gone. That is the right default for a coding-agent box you destroy after the PR merges, and the wrong one for a box that hosts something you dial.

`--persistent` opts a box out of all of it:

```bash
agentbox create -n gateway --persistent
agentbox claude -n reviewer --persistent            # same flag on every agent command
agentbox config set box.persistent true --project   # default for this project
```

Every surface that creates a box takes it: `create`, the agent commands
(`claude`, `codex`, `opencode`, `pi`), a [service agent](openclaw.md) (which
defaults to persistent), and `clone` (which inherits the source box's). In the
hub's web UI it is a checkbox under **Advanced** in the create form.

A persistent box is:

- **never auto-paused** — autopause skips it, and it does not count against `autopause.maxRunningBoxes`, so it cannot push expendable boxes out of the running budget either;
- **never idle-lapsed** on a cloud provider — the host keepalive renews its session on every tick regardless of agent state. A service box usually has no agent reporting at all, which every idle heuristic otherwise reads as abandoned;
- **skipped by `agentbox prune`**, `--all` included — a persistent box that happens to be stopped would otherwise look like an orphan record;
- **confirmed before `destroy`** — `agentbox destroy <box> -y` refuses on one, and `--force` is the deliberate override;
- **started again by the relay** after a host reboot, a docker daemon restart, or a provider-side stop.

The restart goes through the provider's own start path, so `/workspace`, the `agentbox-ctl` supervisor, the in-box dockerd and the published host ports come back with the box. A docker `--restart` policy would return the container without any of them. The relay reconciles once when it starts and on a slow tick after that.

`agentbox list` marks a persistent box with a `*` after its state; `agentbox status <box>` prints `PERSISTENT` at the top. `--no-persistent` opts a single box back out when `box.persistent` is set for the project.

> **Not on e2b or vercel**
>
> Both run boxes as Firecracker microVMs with a hard platform session cap (E2B 1h on Hobby, Vercel
> ~45m). The host keepalive can push the deadline out within that cap but cannot remove it, so the
> box lapses on its own however it is configured. `--persistent` refuses on those two by name. Use
> [docker](local-docker.md), [hetzner](hetzner.md), [digitalocean](digitalocean.md),
> [remote-docker](remote-docker.md), or [daytona](daytona.md).

## Checkpoints

A checkpoint captures a box's accumulated state — all of `/workspace` (deps installed, project built, build caches) plus everything else the agent wrote into the writable layer — so a _new_ box can start warm instead of from bare host code. Under the hood it's a `docker commit` into a project-scoped image; only metadata lives on the host.

> **HEADS UP**
>
> The writable layer is what's captured — **not** [docker-in-docker](docker-in-docker.md)
> volumes. A database or cache run as a *container* starts empty on a box launched from a checkpoint
> (its data lives in the separate per-box `/var/lib/docker` volume). Re-seed it on boot by querying
> the DB for existing data rather than trusting a restored marker file — see [services &
> tasks](services-and-tasks.md).

The primary workflow: after the setup wizard runs or a PR merges, capture a checkpoint with `--set-default` so every future box in the project inherits the warm state.

```bash
# Capture box `alpha` and pin it as the default for new boxes in this project
agentbox checkpoint create alpha --set-default
```

See [CLI commands](cli.md) for the rest (`ls`, `set-default`, `rm`, `--name`, `--merged`, `--replace`). In-box agents capture through the host relay (`agentbox-ctl checkpoint`), so no host credentials leak into the box.

```console
$ agentbox checkpoint create alpha --set-default
checkpoint alpha-1 (layered) -> /Users/you/.agentbox/checkpoints/<hash>/alpha-1  [project default]
```

> **TIP**
>
> `--set-default` writes the per-provider config key `box.defaultCheckpointDocker` (cloud providers
> get their own — `...Daytona`, `...Hetzner`, `...Vercel`). The bare `box.defaultCheckpoint` is the
> cross-provider fallback. See [Configuration](configuration.md).

> **Checkpoints remember which agent they came from**
>
> A checkpoint records the agent set of the box it was captured from. Because a default applies to
> *every* box on that provider, a default captured from an `agentbox claude` box would otherwise
> boot silently under `agentbox codex`. It still boots — the missing agent is installed at create —
> but AgentBox warns so you know the box carries the other agent baked in too. Capture a separate
> checkpoint per agent, or pass `--snapshot` explicitly, to silence it. Checkpoints captured before
> this shipped carry no agent set and never warn.

### Checkpoints on a control box

A box a [control box](deployed-hub.md) builds for you is cloned from your repo into a throwaway
folder, so its checkpoints are filed under the **repo** instead of a folder path: every spelling of
the origin (`https://…`, `git@…:`, an `~/.ssh/config` alias your PC expands) is the same repo, and a
project in a subfolder of the repo (a monorepo package with its own `agentbox.yaml`) keeps its own
checkpoints. So `checkpoint create` on such a box, then `create --snapshot <name>` from any PC with
the same repo, finds it.

A box of a multi-repo project holds several repos, so its checkpoints are filed under the
**project** (`project:<id>`) instead of one repo: every box the control box builds for that project
sees them, and a box of one of its repos alone does not. A box built from some of the project's repos
keeps its own checkpoints under the project. They show in `agentbox checkpoint ls -g`, labelled
with the project's name; remove one with `agentbox checkpoint rm <name> --hub --segment <segment>`,
which also clears the default that names it.

- `agentbox checkpoint ls` lists both stores: this machine's, and the control box's for this repo.
  Every row ends with where it lives (`[local]` or `[hub <host>]`). Run in a folder of clones, it
  lists the checkpoints of the folder's multi-repo project, labelled with the project (and the
  repos, for a box built from some of them).
- `checkpoint create --set-default` on a box the control box built stores the default **on the
  control box**, per repo and provider. `checkpoint set-default <name>` does the same when the
  checkpoint lives there. A new box from the repo starts from, in order: `--snapshot`, your
  project's configured default, the control box's default for the repo, the base image.
- `checkpoint rm` and `set-default` refuse a name that exists both here and on the control box;
  pass `--local` or `--hub`. Removing a checkpoint clears any default that named it.
- `--snapshot <name>` that the control box does not have **fails the create** before anything is
  provisioned, naming the repo and the checkpoints it does have. A configured default it does not
  have starts the box from the base image and says so in the create output (and in the box's
  terminal footer).

Checkpoints a control box captured before this change are re-filed under their repo on first use,
as long as the box they came from is still registered there. Any other old one shows up in
`checkpoint ls -g` as an unmatched group with its segment; remove it with
`agentbox checkpoint rm <name> --hub --segment <segment>`.

## Warm starts

The payoff of a checkpoint is booting a new box _from_ it instead of building from scratch — workspace seeding is skipped entirely since the image already has `/workspace` populated. Two ways to start warm:

- **Explicit** — `agentbox create --snapshot <ref>` (also works on `claude` / `codex` / `opencode`); overrides any configured default.
- **Implicit** — once a checkpoint is `set-default`, every plain `agentbox create` in that project starts from it automatically.

By default, starting from a checkpoint still merges the host's current branch and overlays your uncommitted changes on top of the captured state. `--no-resync` uses the frozen tree as-is.

```bash
# Start a fresh box from an explicit checkpoint
agentbox create --snapshot warm
```

> **NOTE**
>
> Don't confuse `--snapshot <ref>` (start from a checkpoint — box-side warm state) with `--host-snapshot` (a per-box APFS clone of the host workspace, used only as a stable copy source in the no-git case). They're orthogonal. See [Teleport a project](teleport-a-project.md).

## Lifecycle & cost

The writable layer is the agent's diff against the base image: it persists across pause and stop, and is discarded on `destroy`.

| State     | Trigger                  | Cost                               | What survives                                                |
| --------- | ------------------------ | ---------------------------------- | ------------------------------------------------------------ |
| Running   | attached / agent working | full CPU + RAM                     | everything                                                   |
| Paused    | `agentbox pause`         | 0 CPU, RAM pageable                | processes frozen in place                                    |
| Stopped   | `agentbox stop`          | 0                                  | writable layer (`/workspace`, `node_modules`, in-box `.env`) |
| Destroyed | `agentbox destroy`       | container + per-box volumes purged | only checkpoints (project assets)                            |

`agentbox destroy <box>` purges the container and all per-box state, but checkpoint images stay — they're cross-box project assets. To reclaim them, `agentbox prune --all` reaps unreferenced checkpoint images, or `agentbox checkpoint rm <ref>` deletes one explicitly.

**In the menu-bar app:**

Choose **Destroy…** in the box's submenu and confirm.

**With the CLI:**

```bash
agentbox destroy alpha          # purge container + per-box volumes (checkpoints kept)
agentbox prune --all            # also reap unreferenced checkpoint images
```

**In the hub web UI:**

On the box's page, open the menu in the header, choose **Destroy** and confirm. Each row of the dashboard's box table has the same menu.

> **HEADS UP**
>
> `agentbox destroy` is irreversible for box-side state. Anything in the writable layer that wasn't
> committed to git, pushed, downloaded, or checkpointed is gone. Capture a checkpoint, or `git push`
> / `agentbox download` first — see [Sync & git](sync-and-git.md).
