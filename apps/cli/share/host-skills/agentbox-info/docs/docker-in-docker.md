<!-- Generated from apps/web/content/docs/(extend)/docker-in-docker.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Docker-in-Docker

Run containers inside a box — storage drivers, caching, and cloud parity

Every AgentBox box ships its own `dockerd`, so an agent can `docker build`, `docker run`, and bring up Compose stacks without ever seeing your host's Docker daemon. The inner daemon lives in the box's own mount + network namespaces, so anything it spawns is contained — the same isolation guarantee described in [core-concepts](core-concepts.md).

## Running Docker inside a box

Docker-in-Docker is on by default — no flag needed. The box images bake the docker engine plus the **Compose v2** and **buildx** CLI plugins, so `docker compose` and BuildKit `docker build` work out of the box, and an in-box `dockerd` is launched automatically (`agentbox-dockerd-start`). It is relaunched on `agentbox start`, since `dockerd` dies with the container.

`dockerd` is brought up **and awaited ready before the supervisor starts your services**, on both create and restart. That ordering means a `docker run` / `docker compose` declared as a [service](services-and-tasks.md) in `agentbox.yaml` is safe — it never races a not-yet-ready `/var/run/docker.sock`. (`examples/express-ready` ships a `postgres` service that relies on exactly this.)

The in-container `vscode` user is in the `docker` group, so the agent runs `docker` with no `sudo`.

Inner containers can run as any user, including images whose `USER` is non-root (for example `sosedoff/pgweb` or `redis/redisinsight`). On the docker and remote-docker providers, a box created by an older AgentBox release lacks the `SYS_PTRACE` capability this needs, and such images fail with `bind-mount /proc/<pid>/ns/net ...: permission denied`. Recreate the box (or restore a checkpoint into a new one) to pick up the fix; `stop`/`start` keeps the old capabilities.

```bash
agentbox shell mybox -- docker run --rm hello-world
agentbox shell mybox -- bash -lc 'cd /workspace && docker compose up -d'
```

The inner daemon never touches your host Docker daemon. Use [`agentbox shell`](access-your-box.md) to drive it, let an [agent](run-an-agent.md) use it directly, or prefer the supervisor for long-lived processes — see [services-and-tasks](services-and-tasks.md) for Compose vs the supervisor.

> **WHY**
>
> AgentBox never runs the outer container with `--privileged`. It grants only the capabilities DinD
> needs (`SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`, `/dev/fuse`, unconfined seccomp/AppArmor, a private
> cgroup namespace), which is exactly why the same setup works on cloud providers that reject
> privileged containers.

## Storage driver

The storage driver is chosen automatically at runtime, not pinned in the image: the box prefers kernel-native `overlay2` and falls back to `fuse-overlayfs` only when the kernel can't support it. You don't configure anything.

```bash
agentbox shell mybox -- docker info --format '{{.Driver}}'
```

That prints `overlay2` on most hosts, but the result is host-dependent.

> **HEADS UP**
>
> Don't try to force `fuse-overlayfs` — it's broken on recent kernels (notably Docker Desktop's 6.x
> linuxkit kernel), where inner `docker run` fails at `execve()`. AgentBox auto-selects `overlay2`
> whenever the kernel supports it for exactly this reason. The host engine matters here — see
> [local-docker](local-docker.md).

## Shared build cache

By default the data root `/var/lib/docker` is a per-box named volume, `agentbox-docker-<id>`, wiped on `agentbox destroy` — a clean slate per box.

> **HEADS UP**
>
> This volume is **not** captured by [checkpoints](checkpoints-and-pausing.md). A checkpoint is a
> `docker commit` of the writable layer (`/workspace` + system); the inner `dockerd`'s storage lives
> outside it. So a database or cache you run as a **container** starts **empty on every new box**
> created from a checkpoint — even though `/workspace` and any marker files were restored. It *does*
> survive `stop`/`start` (same volume), but not a fresh box. Gate migrate/seed tasks on the actual
> data (query the DB for a sentinel row), not on a filesystem marker — see [services &
> tasks](services-and-tasks.md). To persist the data itself, run the DB as a native process with
> its data dir on the box filesystem, or bind a `/workspace` path in as the container's data volume.

To make pulled image layers and build cache persist across boxes, opt into the shared cache. This swaps to the shared `agentbox-docker-cache` volume, which is preserved on `destroy` and allowlisted in `prune --all`.

```bash
agentbox create --shared-docker-cache   # uses agentbox-docker-cache volume
# or set it as the default for every box
agentbox config set box.dockerCacheShared true --global
```

`box.dockerCacheShared` works in any config layer — see [configuration](configuration.md) for precedence and [CLI commands](cli.md) for all flags.

> **HEADS UP**
>
> The shared cache is mutually exclusive at runtime: only one box can mount `agentbox-docker-cache`
> at a time. It's great for serial workflows but will conflict if you run boxes in
> [parallel](background-and-parallel.md).

## Cloud parity & limits

[Daytona](daytona.md), [Hetzner](hetzner.md), [Vercel](vercel.md), and [E2B](e2b.md) get the same DinD setup as the default docker provider — `dockerd` is auto-launched with no opt-in, the Compose v2 + buildx plugins are baked in, and the data root lives on the sandbox/VPS filesystem (wiped with the box on `destroy`). On Vercel and E2B the docker engine is baked into the prepare snapshot/template and pulled images carry over across pause/resume.

> **EXISTING CLOUD BASES**
>
> The compose + buildx plugins land in the base at bake time. If you prepared a hetzner/vercel/e2b base before they were added, re-run `agentbox prepare --provider <name>` to pick them up (docker-provider boxes get them with the next image pull/build automatically).

| Provider         | DinD                                                                    |
| ---------------- | ----------------------------------------------------------------------- |
| docker (default) | Yes — per-box volume; `--shared-docker-cache` available                 |
| daytona          | Yes — auto-launched; no shared-cache option                             |
| hetzner          | Yes — runs inside the VPS, baked into the prepare snapshot              |
| vercel           | Yes — baked into the prepare snapshot; auto-launched on create/resume   |
| e2b              | Yes — baked into the prepare template; auto-launched on create/resume   |
| vz, vz-omarchy   | Yes — a Linux kernel per box; baked into the base, started with the box |
| vz-macos         | No — a macOS guest gets no nested virtualization                        |

```bash
agentbox shell <cloud-box> -- docker info
```

> **NOTE**
>
> `--shared-docker-cache` is a docker-provider feature only. Every other provider (daytona, hetzner,
> vercel, e2b) still gets a working in-box `docker` — just without the shared-cache volume.
