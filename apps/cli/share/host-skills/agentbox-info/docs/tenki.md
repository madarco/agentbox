<!-- Generated from apps/web/content/docs/(providers)/(community)/tenki.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Tenki

Run your agents in Tenki Firecracker microVMs — a community AgentBox provider plugin with in-box Docker, public preview URLs, and free pause/resume

Run your agents in a [Tenki](https://tenki.cloud) sandbox — a Firecracker microVM with its own
kernel — using the same `agentbox` commands as a local box. **tenki is a community provider** — a
[plugin](build-a-provider.md) published as its own package
(`@tenkicloud/agentbox-provider`), not bundled into the CLI. You get in-box Docker, a public
HTTPS preview URL per port, free pause/resume, and id-addressed checkpoints, with no local Docker
needed.

Switch per box with `--provider tenki`, or pin it project-wide with `box.provider: tenki` in
[`agentbox.yaml`](agentbox-yaml.md). Comparing options? See the built-ins
[local-docker](local-docker.md), [hetzner](hetzner.md), [daytona](daytona.md),
[vercel](vercel.md), and [e2b](e2b.md).

> **Community provider**
>
> Maintained outside the AgentBox core, at
> [`LuxorLabs/tenki-agentbox-provider`](https://github.com/LuxorLabs/tenki-agentbox-provider)
> ([npm](https://www.npmjs.com/package/@tenkicloud/agentbox-provider)). Built only on
> [`@madarco/agentbox-provider-sdk`](https://www.npmjs.com/package/@madarco/agentbox-provider-sdk)
> and the official [`@tenkicloud/sandbox`](https://www.npmjs.com/package/@tenkicloud/sandbox) SDK.
> Report bugs at the [issue tracker](https://github.com/LuxorLabs/tenki-agentbox-provider/issues).

> **Needs AgentBox 0.29.2 or earlier for now**
>
> The published `@tenkicloud/agentbox-provider` targets **provider SDK v2**, and AgentBox 0.30.0
> accepts only v4 — `agentbox plugin add` refuses it, and a copy registered before you upgraded is
> marked `!` by [`agentbox plugin list`](cli.md). Until an SDK v4 build is published, stay on
> AgentBox 0.29.2 to use tenki. Once one is, `agentbox self-update` picks it up on its own (or run
> `agentbox plugin update`). Track it at the [issue
> tracker](https://github.com/LuxorLabs/tenki-agentbox-provider/issues).

## Install

Install the plugin, then register it so `--provider tenki` resolves:

```bash
npm i -g @tenkicloud/agentbox-provider
agentbox plugin add @tenkicloud/agentbox-provider
agentbox plugin list            # → tenki … (SDK v4)
```

A plugin runs in-process with full host and credential access, so `plugin add` is the trust
boundary — see [build-a-provider](build-a-provider.md).

## Credentials

Create a workspace auth token in your [Tenki dashboard](https://tenki.cloud) and expose it as
`TENKI_AUTH_TOKEN`. On a terminal the first `create` prompts for it and saves it for you:

```bash
export TENKI_AUTH_TOKEN=tk_...   # or add TENKI_AUTH_TOKEN=… to ~/.agentbox/secrets.env
agentbox doctor                  # shows the `tenki:` group
```

`TENKI_API_TOKEN` is accepted as an alias. Credentials persist to `~/.agentbox/secrets.env`;
project `.env` files are never harvested. See [environment](environment.md).

## Base image

Like every AgentBox cloud provider, a box needs the AgentBox runtime (`agentbox-ctl`, node, the
agents) present in the image. Tenki boots from a snapshot, so the plugin bakes one:

```bash
agentbox prepare --provider tenki
```

`prepare` boots a throwaway builder sandbox from Tenki's base image, installs the runtime, tmux,
Docker and the coding agents, snapshots it, and pins the snapshot id to
`~/.agentbox/tenki-prepared.json`. Every `create` then boots from that snapshot, so new boxes are
ready in seconds. A repeat `prepare` reuses the pinned snapshot unless you pass `--force`, and
re-bakes by itself if the snapshot has been deleted from the workspace.

`prepare` also bakes your host's **static** agent configuration into the image — settings, MCP
servers, plugin registries — so boxes start with your own setup. Credentials are deliberately not
baked; AgentBox seeds them per box at create time.

## Use it

```bash
agentbox create --provider tenki
agentbox tenki claude            # sugar for `claude --provider tenki`
```

The workspace is seeded from a host git clone plus your stash and untracked files (see
[teleport-a-project](teleport-a-project.md)), checked out on branch `agentbox/<box-name>`. From
there, [run an agent](run-an-agent.md) and [access your box](access-your-box.md) as usual.

## Pause / resume

Tenki pause/resume is free and native, the same model as e2b and vercel. The host keepalive pushes
the session deadline forward while the agent is working, so a long session is not reaped at the
create-time limit.

```bash
agentbox pause <box>
agentbox start <box>
```

## Checkpoints

Cloud checkpoints map to id-addressed Tenki snapshots (same shape as vercel and e2b). Boot from one
with `--snapshot`, which restores `/workspace` intact and skips workspace seeding:

```bash
agentbox checkpoint create --name setup
agentbox create --provider tenki --snapshot setup
```

Pair that with `box.defaultCheckpoint` so repeat creates boot from your project-ready snapshot.

## Specs

| Spec             |                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------- |
| Box              | One Firecracker microVM per box, with its own kernel                                  |
| Base image       | Snapshot baked by `agentbox prepare --provider tenki`                                 |
| Comms            | TypeScript SDK — ConnectRPC control plane + per-session data plane (`run`, file I/O)  |
| Docker-in-Docker | Enabled — overlay2 on cgroup v2, `docker build` and `docker run` work as the box user |
| SSH              | None for exec/files; interactive attach bridges host OpenSSH over the session channel |
| Live snapshots   | Free pause/resume, plus id-addressed snapshots for checkpoints                        |
| Preview URL      | Public HTTPS per exposed port; the WebProxy runs on 8080                              |

## Configuration

AgentBox does not add per-provider config keys for plugin providers, so tenki reads the generic
keys plus its own environment variables:

| Setting            | Where                         | Notes                                                      |
| ------------------ | ----------------------------- | ---------------------------------------------------------- |
| VM size            | `--size` / `box.size`         | `cpu-memory[-disk]` in GB, e.g. `4-8-20`                   |
| Default checkpoint | `box.defaultCheckpoint`       | Generic key; there is no per-provider variant              |
| Base image         | `AGENTBOX_TENKI_BASE_IMAGE`   | Tenki base image `prepare` layers onto (default `sandbox`) |
| Workspace          | `AGENTBOX_TENKI_WORKSPACE_ID` | Defaults to the token's own scope                          |
| Session lifetime   | `AGENTBOX_TENKI_TIMEOUT_MS`   | Seeds the host keepalive loop (default 45 min)             |

## Caveats

- **No live stats** — `agentbox top` / `dashboard` render `—` for cloud boxes, and `list` reports
  them optimistically from the last known state.
- **`prune` does not cover tenki** — `agentbox prune --provider <name>` accepts built-in cloud
  providers only, so orphan sessions left by an interrupted `create` have to be cleaned up from the
  Tenki dashboard.
- **Privileged ports** — the WebProxy runs on 8080 (not 80), matching the other microVM providers;
  `agentbox url` resolves the 8080 preview.
- **Push through the relay** — use `agentbox-ctl git push` from a box; the relay holds the
  credentials. See [sync-and-git](sync-and-git.md).

## Related

- [core-concepts](core-concepts.md) — what a box, branch, and worktree are.
- [teleport-a-project](teleport-a-project.md) — how `/workspace` is seeded.
- [run-an-agent](run-an-agent.md) · [access-your-box](access-your-box.md) — work in a cloud box.
- [web-apps-and-tunnels](web-apps-and-tunnels.md) — preview URLs, the 8080 WebProxy, `expose:` ports.
- [checkpoints-and-pausing](checkpoints-and-pausing.md) — pause/resume and checkpoints.
- [build-a-provider](build-a-provider.md) — how community provider plugins work.
