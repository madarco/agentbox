# Vercel

Run your agents in a fast Vercel cloud sandbox with public preview URLs and persistent pause/resume

Run your agents in a fast Vercel cloud sandbox with a public HTTPS preview URL and persistent pause/resume — no local Docker needed. Each box is a remote Vercel sandbox you drive with the same `agentbox` commands as a local box. It supports [Docker-in-Docker](docker-in-docker.md) (baked into the snapshot and auto-started), and capturing a checkpoint stops the VM first (pause auto-snapshots on stop).

Switch per box with `--provider vercel`, or pin it project-wide with `box.provider: vercel` in [`agentbox.yaml`](agentbox-yaml.md). Comparing options? See [local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md), and [e2b](e2b.md).

## Set up

The easiest path is the interactive wizard — it signs you in and bakes the base snapshot in one flow:

```bash
agentbox install        # then select vercel
```

Approve the browser CLI login when prompted (or paste an access-token trio / OIDC for CI — the access-token trio is best for long bakes since OIDC dev tokens expire on a ~12h cycle). Credentials persist to `~/.agentbox/secrets.env`; project `.env` files are never harvested. `install` also bakes the base snapshot (a one-time `agentbox prepare --provider vercel` under the hood) with the AgentBox runtime — `agentbox-ctl`, tmux, the VNC stack — so every new box boots ready in seconds. The base carries no agent; see [Prepare snapshot](#prepare-snapshot).

For CI or scripted setup, run the explicit equivalents:

```bash
agentbox vercel login                 # credentials only
agentbox prepare --provider vercel    # bake the agentless base snapshot
```

> **WHICH AUTH**
>
> OIDC dev tokens expire on a ~12h cycle with no headless refresh. For long-running ops — especially
> `agentbox prepare --provider vercel`, whose bake can outlive a token — use the access-token trio.
> CLI login self-refreshes, so it's fine for interactive use.

On a hub (including a control box), set the token in **Settings**, under the Vercel provider's
credentials. Create it at [vercel.com/account/settings/tokens](https://vercel.com/account/settings/tokens),
scoped to the team that owns your project or to Full Account. A token scoped to one team also needs
that team's ID. A blank Team ID or Project ID keeps the saved one.

See [environment](environment.md) for where the `VERCEL_*` vars and `~/.agentbox/secrets.env` live.

## Use it

```bash
agentbox vercel claude
```

`agentbox vercel create|claude|codex|opencode|pi` is sugar for the same command with `--provider vercel`.

## Prepare the base snapshot

Vercel can't build a Dockerfile image, so the base environment is a one-time Vercel snapshot (like Hetzner's prepare). `agentbox prepare --provider vercel` boots a fresh sandbox, provisions it (relay shims, VNC, Google Chrome), then snapshots it. The snapshot id is recorded in `~/.agentbox/vercel-prepared.json`, and every `create --provider vercel` boots from it.

The base carries **no agent**. Add one as its own snapshot, on top of the base:

```bash
agentbox prepare --provider vercel --agents claude
```

That boots the base, runs just Claude Code's install recipe and re-snapshots. `agentbox claude --provider vercel` then boots that snapshot with the agent already in place. Each agent set gets its own record, so baking `--agents codex` later does not invalidate the claude one, and each rebake deletes only the snapshot it replaces.

Skipping this is fine: a box whose agent isn't baked installs it on first use (~30–60s), and the result is identical — the bake and the on-demand install run the same recipe. It just moves that minute from bake time to every box's create.

```bash
agentbox prepare --provider vercel
```

A repeat `prepare` reuses the existing snapshot unless you pass `--force`. The bake takes a few minutes; the base snapshot is around 1.3 GB. See [CLI commands](cli.md) for all flags.

When you upgrade AgentBox, `create --provider vercel` notices if the new install would bake a different snapshot (the comparison is checksum-based on the baked files — CLI version strings on their own don't count) and offers to rebake inline; with `-y` or non-TTY it instead warns loudly and boots on the existing snapshot. `agentbox vercel login` also nudges you toward `agentbox prepare --provider vercel` on the first successful login.

> **TIP**
>
> Run `prepare` with the access-token trio in env — the bake can outlive a 12h OIDC dev token.

## Create a box

Once you're logged in and prepared, the flow is standard. The workspace is seeded from a host git bundle plus your stash and untracked files (see [teleport-a-project](teleport-a-project.md)). The box runs as user `vscode`, and `/workspace` is checked out on branch `agentbox/<box-name>`.

```bash
agentbox create --provider vercel
```

```bash
# sugar: argv-prefix rewrite equivalent to --provider vercel
agentbox vercel claude
```

`agentbox vercel create|claude|codex|opencode|pi` all map to the same provider. From there, [run an agent](run-an-agent.md) and [access your box](access-your-box.md) as usual.

## Limits

| Limit             |                                                                                  |
| ----------------- | -------------------------------------------------------------------------------- |
| Region            | `iad1` only                                                                      |
| Disk              | 32 GB fixed                                                                      |
| RAM               | 2048 MB per vCPU (coupled)                                                       |
| Exposed ports     | ≤4 (8080 / 6080 / 8788 reserved + ~1 free), fixed at create, non-privileged only |
| Session length    | 45 min (Hobby) / 5 hr (Pro+) — auto-renewed while the agent is working           |
| Nested containers | yes — `docker` baked in + auto-started (DinD)                                    |
| SSH               | none — attach uses the Vercel CLI PTY                                            |

> **SESSION KEEPALIVE**
>
> While the in-box agent is actively working, the host relay automatically renews the box's session
> timeout (keeping it a rolling [`autopause.idleMinutes`](configuration.md) window ahead of now),
> so a long Claude/Codex run isn't killed mid-work. Once the agent goes idle the box is held for
> `box.vercelTimeoutMs` more (45 min by default), then lapses. A lapse is a stop: the filesystem is
> snapshotted, but running processes (dev server, test run) end, which is why it is not the short
> renewal window. The renewal is bounded by your Vercel plan's max
> session (Hobby ~45 min hard cap; Pro+ ~5 hr) — it mainly helps Pro+ plans run past the
> conservative 45-min default.

> **IN-BOX DOCKER**
>
> Vercel boxes ship with a working in-box `docker`: the engine is baked into the prepare snapshot
> and `dockerd` is auto-started on create/resume, so `agentbox.yaml` `image:` services (e.g. a
> `postgres:16` service) work out of the box. Pulled images carry over across pause/resume. See
> [docker-in-docker](docker-in-docker.md).

## Sizing & network policy

On Vercel, `--size` is the **vCPU count** — one of `1`, `2`, `4`, or `8` (RAM is coupled at 2048 MB/vCPU; the default is 2). Set it per box with `--size 4`, or pin it with `box.sizeVercel` / the generic `box.size`. An unsupported value (e.g. `3`, or a foreign spec like a hetzner `cx33`) fails locally before the billable `Sandbox.create` call, naming the rejected value. Session length (`box.vercelTimeoutMs`) and egress lock (`box.vercelNetworkPolicy`) are separate Vercel-only keys — see [configuration](configuration.md) for the full list and precedence. Region is fixed at `iad1`.

```bash
agentbox create -y --provider vercel --size 4
agentbox config set box.sizeVercel 4 --project
agentbox config set box.vercelNetworkPolicy "github.com,*.npmjs.org" --project
```

> **TIP**
>
> `deny-all` plus a tight allowlist gives you egress lockdown without any firewall setup — the box
> reaches only the domains you list.

## Memory and swap

A Vercel box has 2 GB per vCPU and no swap, and a project's boot tasks (an `agentbox.yaml` install + build) can use most of it. So every box gets a `/swapfile` right after create, before those tasks start; a stop shuts the VM down, so `start` re-activates it. `auto` (the default) is min(RAM, 8 GiB), at least 2 GiB, at most a quarter of the free disk.

```bash
agentbox config set box.swap 4G    # a fixed size (or e.g. 2048M)
agentbox config set box.swap off   # no swap
```

It applies to boxes created after the change.

## Pause / resume

Vercel sandboxes are created persistent, keeping the last snapshot. `pause` / `stop` calls `sb.stop()` (auto-snapshot, then shut down); `resume` / `start` calls `Sandbox.get({ resume: true })` and brings back the same `/workspace` on the same branch. So `pause == stop` and `resume == start` — free pause/resume, with no per-hour billing.

```bash
agentbox pause <box>
agentbox start <box>
```

The public `*.vercel.run` URL stays stable across a stop/start — it doesn't rotate. `destroy` deletes the sandbox and purges its own auto-snapshot; it never touches the shared base snapshot or a checkpoint snapshot.

> **NOTE**
>
> Persistence means `pause` is essentially free here — unlike [hetzner](hetzner.md), where a
> stopped VPS still bills ~€4/mo. The canonical guide is
> [checkpoints-and-pausing](checkpoints-and-pausing.md).

## Checkpoints

Cloud checkpoints map to Vercel snapshots. `agentbox checkpoint create` snapshots the box; `agentbox create --checkpoint <name>` boots from it with `/workspace` intact and skips workspace seeding. Pair `checkpoint create` with `box.defaultCheckpointVercel` so repeat creates boot from your project-ready snapshot.

```bash
agentbox checkpoint create --name setup
agentbox create --provider vercel --checkpoint setup
```

> **HEADS UP**
>
> `checkpoint create` stops the source box to capture the snapshot (it auto-resumes on the next
> call), so expect a brief pause on a running box. AgentBox self-heals a stale checkpoint: `create`
> probes liveness, prunes the dangling manifest, and falls back to the base snapshot.

## Specs

| Spec             |                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| Base image       | Amazon Linux 2023                                                                                               |
| Build method     | Baked snapshot — `provision.sh` then `sandbox.snapshot()` (`agentbox prepare --provider vercel`); no Dockerfile |
| Docker-in-Docker | None (Firecracker + seccomp)                                                                                    |
| SSH              | None — attach uses the Vercel CLI PTY                                                                           |
| Arch             | x86_64 (amd64)                                                                                                  |
| Live snapshots   | Yes, but capturing one stops the VM first (persistent boxes auto-snapshot on stop, auto-resume on start)        |
| Preview URL      | Public HTTPS `sandbox.domain(port)` → `https://<box>.vercel.run` (no token); ≤4 ports                           |

## Caveats

- **No live stats** — `agentbox top` / `dashboard` render `—` for cloud boxes, and `list` reports them optimistically as `running`.
- **Privileged ports are rejected** — the WebProxy runs on 8080 (not 80); `agentbox url` resolves the 8080 domain.
- **Push through the relay** — use `agentbox-ctl git push` from a box; the relay holds the credentials. See [sync-and-git](sync-and-git.md).
- **Interactive attach on Node 26 needs the Vercel `sandbox` CLI 4.x or newer.** `agentbox shell|claude|codex|opencode` on a Vercel box opens its terminal through `sbx exec -i`. Older builds (3.x) fail on Node 26 with "Sandbox API request failed … 200 OK", so attach refuses that pairing and only warns on older Node. The message names the `sbx` it found; `agentbox vercel login` offers to update it with the package manager that owns it (`npm install -g sandbox@latest`, or `pnpm add -g sandbox@latest` for a pnpm global install). Starting an agent in the background (`-i`) and `logs` do not use the CLI; they run on AgentBox's own SDK.
- **`--size` on Vercel means vCPUs** — `1`/`2`/`4`/`8` only; other counts (or a size spec meant for another provider) fail fast before create.

## Related

- [core-concepts](core-concepts.md) — what a box, branch, and worktree are.
- [teleport-a-project](teleport-a-project.md) — how `/workspace` is seeded.
- [run-an-agent](run-an-agent.md) · [access-your-box](access-your-box.md) — work in a cloud box.
- [web-apps-and-tunnels](web-apps-and-tunnels.md) — preview URLs, the 8080 WebProxy, `expose:` ports.
- [browser-and-screen](browser-and-screen.md) — `agentbox screen` over noVNC on 6080.
- [checkpoints-and-pausing](checkpoints-and-pausing.md) — pause/resume and checkpoints.
- [sync-and-git](sync-and-git.md) — relay-backed push/pull.
- [services-and-tasks](services-and-tasks.md) — `agentbox.yaml` services and `expose`.
- [cli](cli.md) · [agentbox-yaml](agentbox-yaml.md) · [configuration](configuration.md) · [environment](environment.md) — reference.
