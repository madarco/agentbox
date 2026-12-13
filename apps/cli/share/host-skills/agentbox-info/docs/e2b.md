<!-- Generated from apps/web/content/docs/(providers)/e2b.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# E2B

Run your agents in a fast E2B cloud sandbox with public preview URLs and free pause/resume

Run your agents in a fast E2B cloud sandbox with a public HTTPS preview URL and free pause/resume — no local Docker needed. Each box is a remote E2B sandbox you drive with the same `agentbox` commands as a local box. It supports [Docker-in-Docker](docker-in-docker.md) (the engine is baked into the base), and it's the only provider that builds its base straight from a Dockerfile. The Hobby tier caps a session at one hour, but reaching that cap pauses the box rather than destroying it — the next command wakes it up where you left off.

Switch per box with `--provider e2b`, or pin it project-wide with `box.provider: e2b` in [`agentbox.yaml`](agentbox-yaml.md). Comparing options? See [local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md), and [vercel](vercel.md).

> **Nightly**
>
> E2B support is available in the **nightly** build of AgentBox.

## Set up

The easiest path is the interactive wizard — it signs you in and bakes the base image in one flow:

```bash
agentbox install        # then select e2b
```

Paste an `E2B_API_KEY` (mint at [e2b.dev/dashboard](https://e2b.dev/dashboard?tab=keys)) when prompted. Credentials persist to `~/.agentbox/secrets.env`; project `.env` files are never harvested. `install` also bakes the base template (a one-time `agentbox prepare --provider e2b` under the hood) with the AgentBox runtime — `agentbox-ctl`, tmux, the browser stack — so every new box boots ready in seconds. Agents are a separate, optional tier on top (see below).

For CI or scripted setup, run the explicit equivalents:

```bash
agentbox e2b login                 # credentials only
agentbox prepare --provider e2b    # bake the base template
```

See [environment](environment.md) for where the `E2B_API_KEY` and `~/.agentbox/secrets.env` live.

### Self-hosted and E2B-compatible hosts

The provider talks to E2B only through the official SDK, so it also runs against a self-hosted E2B deployment or any E2B-compatible service. Set `E2B_DOMAIN` to that host's domain, next to an API key issued by that host:

```bash
# ~/.agentbox/secrets.env, or exported in your shell
E2B_DOMAIN=e2b.example.com
E2B_API_KEY=<api-key-from-that-host>
```

`agentbox e2b login` stores only the key, so add `E2B_DOMAIN` yourself. The SDK then sends both the API calls and the sandbox traffic to that domain, and preview URLs become `https://{port}-{sandboxId}.e2b.example.com`. Setting only `E2B_API_URL` is not enough: it moves the API calls but not the traffic to the sandboxes. Everything else on this page works unchanged, with two requirements on the host:

- It must build templates from a Dockerfile (`Template.build()`), since `agentbox prepare --provider e2b` bakes the base there.
- The size you bake with `--size` must be within the host's limits for one sandbox.

For example, [LumiCage](https://lumicage.com) serves the E2B API with `E2B_DOMAIN=lumicage.dev` and a LumiCage API key; `prepare` (base and `--agents claude`), `create`, preview URLs, pause/resume, checkpoints and `prune` were checked there with AgentBox 0.34.0-nightly.

## Use it

```bash
agentbox e2b claude
```

`agentbox e2b create|claude|codex|opencode|pi` is sugar for the same command with `--provider e2b`.

## Prepare the base template (Dockerfile → `Template.build()`)

> **WHAT MAKES E2B DIFFERENT**
>
> Daytona, Hetzner, and Vercel each bake their base by booting a vanilla image, running provisioning
> steps, then snapshotting. **E2B is the only AgentBox cloud provider that builds the base directly
> from a Dockerfile** via the SDK's `Template.build()`. That means a deterministic, layer-cached,
> code-first build rather than a stateful provisioning run.

`agentbox prepare --provider e2b` drives a TypeScript-described `Template.build()` that includes everything the box needs (agentbox-ctl, the vscode user, tmux, VNC, the browser stack) — but **no agent**. The resulting `templateId:tag` is recorded under the per-provider key `box.imageE2b` and to `~/.agentbox/e2b-prepared.json`; every `create --provider e2b` boots from it.

Add an agent as its own template, built on top of the base:

```bash
agentbox prepare --provider e2b --agents claude
```

E2B is the cheapest provider to do this on: `Template().fromTemplate(base)` derives declaratively with no sandbox boot at all, so a variant takes **well under a minute**. Each agent set gets its own record, so building `--agents codex` later does not invalidate the claude one.

Skipping it is fine: a box whose agent isn't baked installs it on first use (~30–60s), and the result is identical — the bake and the on-demand install run the same recipe.

```bash
agentbox prepare --provider e2b
```

A repeat `prepare` reuses the existing template unless you pass `--force`. The bake takes a couple of minutes the first time; subsequent layer-cached builds are faster. See [CLI commands](cli.md) for all flags.

### Sizing (bake-time)

E2B resources are set **at template-build time** — E2B rejects per-create resources, so `--size` on `create` doesn't resize a box. Bake the size you want with `agentbox prepare --provider e2b --size <cpu-memory>` (GB, e.g. `4-8` = 4 vCPU / 8 GB RAM), or pin it with `box.sizeE2b` / `box.size`:

```bash
agentbox prepare --provider e2b --size 4-8 --force
```

E2B has no disk knob, so a third `-disk` slot (`4-8-20`) is accepted but ignored with a warning. `prepare` folds the size into the skip-fast check, so a re-sized bake rebuilds while an unchanged one is reused. If you later `create --provider e2b --size 2-4` against a template baked at a different size, the box still boots — AgentBox warns loudly and points you at `prepare --provider e2b --size 2-4 --force`.

When you upgrade AgentBox, `create --provider e2b` notices if the new install would bake a different runtime (the comparison is checksum-based on the baked files — CLI version strings on their own don't count) and offers to rebuild the template inline; with `-y` or non-TTY it instead prints a loud warning and boots on the existing template. `agentbox e2b login` also nudges you toward `agentbox prepare --provider e2b` on the first successful login, so the login-only path doesn't silently leave you to trip the "no base template" error on `create`.

## Create a box

Once you're logged in and prepared, the flow is standard. The workspace is seeded from a host git bundle plus your stash and untracked files (see [teleport-a-project](teleport-a-project.md)). The box runs as user `vscode`, and `/workspace` is checked out on branch `agentbox/<box-name>`.

```bash
agentbox create --provider e2b
```

```bash
# sugar: argv-prefix rewrite equivalent to --provider e2b
agentbox e2b claude
```

`agentbox e2b create|claude|codex|opencode|pi` all map to the same provider. From there, [run an agent](run-an-agent.md) and [access your box](access-your-box.md) as usual.

## Limits

| Limit             |                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Region            | SDK-chosen (transparent)                                                                                                                                                                           |
| Disk / RAM / vCPU | Template-level — baked at `Template.build()` time via `prepare --provider e2b --size <cpu-memory>`; per-create `--size` warns if it differs                                                        |
| Exposed ports     | Any port via `sandbox.getHost(port)`; WebProxy runs on 8080                                                                                                                                        |
| Session length    | 1 hour (Hobby) / 24 hours (Pro) — auto-renewed while the agent is working; at the cap the box **pauses and auto-resumes**, it is not killed. The attach helper caps at **55 minutes** for headroom |
| Nested containers | Yes — the docker engine is baked into the prepare template; `dockerd` auto-launches on create/resume                                                                                               |
| SSH               | none — attach is an SDK-streaming PTY bridge over `pty.create`                                                                                                                                     |

> **IN-BOX DOCKER**
>
> E2B supports [Docker-in-Docker](docker-in-docker.md) — the microVM grants the capabilities a
> container runtime needs. The engine is baked into the prepare template and `dockerd` auto-launches
> on every create/resume, so a `postgres:16` `agentbox.yaml` service or ad-hoc `docker run` works
> with no opt-in. Pulled images carry over across pause/resume; the data root is wiped with the box
> on `destroy`.

## Memory and swap

An E2B box has the memory its template was baked with (4 GB by default) and no swap of its own, and a project's boot tasks alone can use all of it: a box running this repo's `install` + `build` tasks ran out of memory and lost its `agentbox-ctl` daemon. So every box gets a `/swapfile` right after create, before those tasks start, and it is re-activated on `start`. `auto` (the default) is min(RAM, 8 GiB), at least 2 GiB, at most a quarter of the free disk.

```bash
agentbox config set box.swap 4G    # a fixed size (or e.g. 2048M)
agentbox config set box.swap off   # no swap
```

It applies to boxes created after the change. A box restored from a checkpoint re-activates the swapfile the checkpoint carries.

## Pause / resume

E2B sandboxes pause via `Sandbox.pause(id)` and auto-resume on the next `Sandbox.connect(id)` op. The provider's `state`/`get` use the non-resuming `Sandbox.getInfo()` so existence checks don't wake (and bill) a paused sandbox. `agentbox list` and `agentbox url` are both resume-free — `previewUrl` constructs the public hostname locally rather than going through `Sandbox.connect`.

```bash
agentbox pause <box>
agentbox start <box>
```

A box that idled into a pause is resumed by the next exec (`agentbox shell`, `cp`, a git op). Unless this process ran a command on the box in the last 30 seconds, exec first checks the box answers with a short probe, reconnecting between up to three tries. A box that never answers fails in about a minute instead of waiting out the 5-minute command timeout, and the message says whether the box is out of memory (it reads `/proc/meminfo`, which works even when no command can start).

The public `*.e2b.app` URL stays stable across a stop/start. `destroy` calls `Sandbox.kill()` and tears the sandbox down.

## Checkpoints

Cloud checkpoints map to E2B snapshots — `Sandbox.createSnapshot(sandboxId, { name })` returns an id-addressed reusable template (same shape as Vercel). `agentbox checkpoint create` captures it; `agentbox create --checkpoint <name>` boots from it with `/workspace` intact and skips workspace seeding. Pair `checkpoint create` with `box.defaultCheckpointE2b` so repeat creates boot from your project-ready snapshot.

```bash
agentbox checkpoint create --name setup
agentbox create --provider e2b --checkpoint setup
```

> **HEADS UP**
>
> `createSnapshot` pauses the source sandbox while capturing; the next op auto-resumes it. AgentBox
> self-heals a stale checkpoint: `create` probes liveness, prunes the dangling manifest, and falls
> back to the base template.

## Maintenance

`agentbox prune --provider e2b` lists every E2B sandbox the configured `E2B_API_KEY` can see, cross-references against this CLI's local `state.json`, and offers to delete sandboxes you no longer track (typically left behind by an interrupted `create`). The orphan set is restricted to sandboxes that carry the agentbox marker tag, so manually-provisioned E2B sandboxes are never touched.

```bash
agentbox prune --provider e2b --dry-run
agentbox prune --provider e2b -y
```

`agentbox doctor --provider e2b` checks the credential file + the prepared base template.

## Specs

| Spec             |                                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Base image       | Debian 12                                                                                                                         |
| Build method     | Dockerfile via the SDK's `Template.build()` (`agentbox prepare --provider e2b`) — the only AgentBox cloud built from a Dockerfile |
| Docker-in-Docker | None (Firecracker + seccomp)                                                                                                      |
| SSH              | None — SDK-streaming PTY bridge over `pty.create`                                                                                 |
| Arch             | x86_64 (amd64)                                                                                                                    |
| Live snapshots   | Free pause/resume (`Sandbox.pause`/`connect`) + id-addressed snapshots (`Sandbox.createSnapshot`)                                 |
| Preview URL      | Public HTTPS `https://{port}-{sandboxId}.e2b.app` (no token)                                                                      |

## Caveats

- **No live stats** — `agentbox top` / `dashboard` render `—` for cloud boxes, and `list` reports them optimistically as `running`.
- **Privileged ports are rejected** — the WebProxy runs on 8080 (not 80); `agentbox url` resolves the 8080 domain.
- **Push through the relay** — use `agentbox-ctl git push` from a box; the relay holds the credentials. See [sync-and-git](sync-and-git.md).
- **E2B-only config keys are ignored by other providers** — `box.imageE2b` / `box.defaultCheckpointE2b` / `box.sizeE2b` only apply to e2b.
- **Template-level resources** — vCPU/RAM are baked at `Template.build()` time via `agentbox prepare --provider e2b --size 4-8`; E2B has no disk knob, and a per-create `--size` that differs from the baked size just warns.
- **Templates are not enumerable** — the E2B SDK has no `Template.list()`, so `prune --provider e2b` covers sandboxes only. Remove built templates from the [E2B dashboard](https://e2b.dev/dashboard?tab=templates) if you need to.

## Related

- [core-concepts](core-concepts.md) — what a box, branch, and worktree are.
- [teleport-a-project](teleport-a-project.md) — how `/workspace` is seeded.
- [run-an-agent](run-an-agent.md) · [access-your-box](access-your-box.md) — work in a cloud box.
- [web-apps-and-tunnels](web-apps-and-tunnels.md) — preview URLs, the 8080 WebProxy, `expose:` ports.
- [checkpoints-and-pausing](checkpoints-and-pausing.md) — pause/resume and checkpoints.
- [sync-and-git](sync-and-git.md) — relay-backed push/pull.
- [services-and-tasks](services-and-tasks.md) — `agentbox.yaml` services and `expose`.
- [cli](cli.md) · [agentbox-yaml](agentbox-yaml.md) · [configuration](configuration.md) · [environment](environment.md) — reference.
