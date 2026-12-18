# Configuration keys

User config keys and how the layers resolve

AgentBox reads layered defaults at the start of every command. The same key shape lives in three files plus a runtime CLI-flag layer, so a preference can be a one-off flag, sticky for one project, or shared with your whole team.

You rarely need to touch config — every key has a built-in default and most surfaces also expose a one-off CLI flag. Config is for making a preference stick.

> **TIP**
>
> Don't memorize keys. `agentbox config list` prints every key with its current value and where it
> came from, and `agentbox config list --include-advanced` adds the advanced ones.

## Config layers

AgentBox merges four layers on top of the built-in defaults. Highest layer that sets a key wins:

```
CLI flag > workspace defaults: > per-project > global > built-in default
```

| Layer       | Where it lives                            | Scope                                |
| ----------- | ----------------------------------------- | ------------------------------------ |
| CLI flag    | the command you type                      | this invocation only, never persists |
| workspace   | the `defaults:` block in `agentbox.yaml`  | committed, shared with the team      |
| per-project | `~/.agentbox/projects/<hash>/config.yaml` | per machine, per user, not committed |
| global      | `~/.agentbox/config.yaml`                 | every project on this machine        |
| built-in    | `BUILT_IN_DEFAULTS` in the CLI            | the fallback for any unset key       |

The per-project `<hash>` is the first 16 hex chars of the SHA-1 of the project's absolute path. The workspace layer is found by walking up from the current directory to the nearest `agentbox.yaml`.

`config set`/`unset`/`edit` only write the `--global` or `--project` files (project is the default). The committed `defaults:` block is hand-edited — see [agentbox.yaml](agentbox-yaml.md) for its full schema. A few keys decide where AgentBox sends your credentials, files or code, so they are read from the **global config only**: `relay.controlPlaneUrl`, `relay.port`, `llm.proxyUrl`, `llm.proxyPort`, `update.registry`, `share.endpoint`, `bench.share`, `bench.endpoint` (plus `hub.signInLinks` and `box.vzMacosXcode`). A cloned repo's `agentbox.yaml` or a project config that sets one is ignored, with one warning naming the key and the file, and `config set` needs `--global` for them. `engine.kind` is read by the engine detection itself, so it applies in every process that touches docker — the CLI, the hub, the relay.

## The config command

Seven subcommands: `get`, `set`, `unset`, `list`, `path`, `edit`, `list-projects`. The default write scope is `--project`. Pass at most one scope flag.

```bash
# Read the effective value of a key (and where it came from)
agentbox config get box.provider

# Set a key (default scope is --project)
agentbox config set box.withPlaywright true

# Set a key globally for all projects
agentbox config set box.provider hetzner --global

# Remove a key from a scope (default --project)
agentbox config unset box.image --project

# List effective config; advanced keys hidden unless you ask
agentbox config list
agentbox config list --include-advanced

# List one layer's raw values
agentbox config list --scope global
agentbox config list --scope workspace

# Print or open a scope's file
agentbox config path --workspace
agentbox config edit --global

# Show directories that have per-project config recorded
agentbox config list-projects
```

`config get --all` shows every layer's value with its source — the fastest way to see why a key resolved the way it did:

```console
$ agentbox config get box.provider --all
box.provider:
  effective: hetzner   (global ~/.agentbox/config.yaml)
  cli:       <unset>
  workspace: <unset>
  project:   <unset>   ~/.agentbox/projects/3f2a…/config.yaml
  global:    hetzner   ~/.agentbox/config.yaml
  default:   docker
```

`<unset>` is the literal token the CLI prints for an absent value. `get`, `set`, `list`, `path`, and `list-projects` all accept `--json`. `set` coerces the value to the key's declared type (bool/int/enum/string) and errors on an invalid enum or non-int. There is no `config set --workspace`; to change the committed `defaults:`, edit `agentbox.yaml` (or run `config edit --workspace`, which just opens that file).

> **WHY**
>
> `agentbox config get <key>` validates the key — an unknown key errors. Use it to sanity-check spelling before `set`.

> **HEADS UP**
>
> `box.snapshot` was renamed to `box.hostSnapshot`. The old name now errors with a migration hint —
> update any config or `agentbox.yaml` still using it. AgentBox is pre-1.0, so there are no
> compatibility aliases.

## box.\* — the box keys

The largest group. A pattern runs through it: a generic key plus per-provider overrides of the form `<key><Provider>` (e.g. `box.sizeHetzner`). The provider-specific form wins over the generic one for that provider. This applies to `box.size*`, `box.image*`, and `box.defaultCheckpoint*`.

### Provider

| Key            | Type                                                                                                                                            | Default  | Meaning                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------- |
| `box.provider` | enum `docker`/`daytona`/`hetzner`/`vercel`/`e2b`/`digitalocean`/`remote-docker`/`vz`/`vz-macos`/`vz-omarchy`, or a `docker:<alias>` engine spec | `docker` | backend new boxes are created on |

This is what plain `agentbox claude` (or `create`, `codex`, `opencode`, `pi`) uses when you don't pass `--provider`. `agentbox install` offers to set it for you at the end of the wizard, so the provider you just logged in to and prepared becomes the one new boxes go to. Set it yourself at any time:

```bash
agentbox config set box.provider hetzner --global    # every project on this machine
agentbox config set box.provider hetzner             # this project only
```

A per-run `--provider docker` (or the `agentbox docker claude` prefix) still overrides it.

It also accepts a **host-qualified engine spec** — `docker:<alias>` — naming a
registered [Remote Docker](remote-docker.md) host rather than a provider:

```bash
agentbox config set box.provider docker:hub --global      # your control box's own engine
agentbox config set box.provider docker:buildbox          # a machine of yours
```

That form is shorthand for **two** keys, and it is stored as two:

```yaml
box:
  provider: remote-docker
  remoteDockerHost: hub
```

So `agentbox config get box.provider` answers `remote-docker`, with the engine in
[`box.remoteDockerHost`](#box). Both spellings work in a hand-written config file —
`provider: docker:hub` is split on read — and each key layers on its own, so a
project can point at a different engine without repeating the provider.

Setting up a [control box](deployed-hub.md) does the first one for you when your
default was still plain `docker`, so a plain create keeps running when your laptop sleeps.

See [local Docker](local-docker.md), [Remote Docker](remote-docker.md), [Hetzner](hetzner.md), [Daytona](daytona.md), [Vercel](vercel.md), and [core concepts](core-concepts.md).

### Resource limits (Docker)

| Key             | Type              | Default         | Meaning                                                              |
| --------------- | ----------------- | --------------- | -------------------------------------------------------------------- |
| `box.memory`    | int (MiB)         | `0` (unlimited) | hard memory ceiling; use `--memory` on create for byte/k/m/g strings |
| `box.cpus`      | int               | `0` (unlimited) | whole-core cap; use `--cpus` for fractional like `1.5`               |
| `box.pidsLimit` | int               | `0` (unlimited) | max PID count                                                        |
| `box.disk`      | string (advanced) | empty           | best-effort writable-layer size; no-op on overlay2 / macOS engines   |

### VM size (cloud)

| Key                                                                                                                                                                                 | Type              | Default            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box.size`                                                                                                                                                                          | string            | empty              | generic cloud size, provider-interpreted: hetzner = server type (`cx33`), digitalocean = Droplet size slug (`s-4vcpu-8gb`), daytona = `cpu-memory-disk` cores/GB/GB (`4-8-40`, applied at create), vercel = vCPU count (`1`/`2`/`4`/`8`), e2b = `cpu-memory` GB (`4-8`, baked at `prepare` time), vz = `cpus`x`memory GB`[x`disk GB`] (`4x8`, `8x16x128`), vz-macos and vz-omarchy = `cpus`x`memory GB` (`4x8`); docker ignores it                                                                      |
| `box.sizeDaytona` / `box.sizeHetzner` / `box.sizeDigitalocean` / `box.sizeVercel` / `box.sizeE2b` / `box.sizeRemoteDocker` / `box.sizeVz` / `box.sizeVzMacos` / `box.sizeVzOmarchy` | string (advanced) | empty              | per-provider override of `box.size`. **E2B fixes resources when the base image is baked**, so a size that disagrees with the bake is ignored at create time — `agentbox config set` and `-i` submits say so, and `agentbox prepare --provider e2b --size <spec> --force` re-bakes. Daytona applies the size per box at create                                                                                                                                                                          |
| `box.sizeDocker`                                                                                                                                                                    | string (advanced) | empty              | reserved — docker uses `box.memory` / `box.cpus` / `box.disk`                                                                                                                                                                                                                                                                                                                                                                                                               |
| `box.daytonaRegion` | string | empty | Daytona region new boxes are created in (`earth`, `us`, `us-east`, `us-east-ash-1`, …). Empty is `earth`, the cheapest price multiplier, where Daytona places the box in a city that holds its image. The base image is baked in this region when it names a single area such as `us-east`, else in `us-east` (Daytona refuses `earth`, `us` and `eu` as an image region). Daytona-only |
| `box.daytonaTimeoutMs` | int | unset | how long a box's agent may sit idle before the box is paused; `0` never. Unset: 25 min (the pause keeps memory, so running processes survive). Read at create on the machine that creates the box and stored on it, so a change reaches new boxes only. The host enforces this (and holds the box open while the agent is working): Daytona's own timer counts the relay's polling as activity, so it only fires as a backstop when the relay isn't running. See [Daytona → idle boxes](daytona.md#idle-boxes). Daytona-only |
| `box.daytonaVmBaseImage` | string (advanced) | empty | registry image the Daytona base image is built FROM. Empty uses the box image AgentBox publishes for your build context (and builds the whole `Dockerfile.box` on Daytona when that is not published). Set it to build from a private mirror or your own image. Must be amd64 with an explicit tag. Daytona-only |
| `box.hetznerLocation`                                                                                                                                                               | string            | `nbg1`             | Hetzner datacenter new boxes are created in (`nbg1`, `fsn1`, `hel1`, `ash`, `hil`, `sin`); fails over within its zone when out of capacity; override (and pin) per box with `--location`. Hetzner-only                                                                                                                                                                                                                                                                      |
| `box.vzMacosXcode`                                                                                                                                                                  | string            | empty              | an Xcode on your Mac (e.g. `/Applications/Xcode.app`) that new vz-macos boxes mount read-only and select, so `xcodebuild` works in them; your Mac's licence acceptance is carried over and no Apple ID is used in the box. **Global config only**. See [Xcode](vz.md#xcode). vz-macos-only                                                                                                                                                                               |
| `box.vzMacosClean`                                                                                                                                                                  | bool              | `false`            | new vz-macos boxes look like a Mac nobody has set up, to test a first install: no Node on the PATH and no AgentBox instructions for Claude Code; `sudo` stays passwordless. Global config only.                                                                                                                                                                                                                                                                             |
| `box.digitaloceanRegion`                                                                                                                                                            | string            | `nyc3`             | DigitalOcean region new boxes are created in (`nyc3`, `sfo3`, `ams3`, `fra1`, …); override per box with `--location`. DigitalOcean-only                                                                                                                                                                                                                                                                                                                                     |
| `box.remoteDockerHost`                                                                                                                                                              | string            | empty              | default SSH destination whose Docker engine runs new boxes — an `~/.ssh/config` alias or `[user@]host[:port]`. Also where `box.provider: docker:<alias>` stores its host. Override per box with `agentbox docker:<host> …` or `--remote-host`. See [Remote Docker](remote-docker.md). remote-docker-only                                                                                                                                                                 |
| `box.digitaloceanProject`                                                                                                                                                           | string            | empty              | the [DigitalOcean Project](digitalocean.md#projects) new boxes are placed in — a project name or its UUID. Empty leaves them in the account's default project. Pick it at `agentbox digitalocean login`, or set it per repo in `agentbox.yaml`. DigitalOcean-only                                                                                                                                                                                                        |
| `box.inbound`                                                                                                                                                                       | string            | `locked`           | inbound-access policy for the VPS per-box firewall. `locked` = SSH from your host egress IP only; `open` = SSH from anywhere (`0.0.0.0/0`, key-only — reach a box from a phone with the laptop off); a CIDR list (e.g. `203.0.113.5/32`) = host egress plus those. Override per box with `--inbound` or after create with `agentbox inbound <box>`. Hetzner/DigitalOcean-only. See [remote access](access-your-box.md#use-a-box-with-your-laptop-offline)                |
| `box.swap`                                                                                                                                                                          | string            | `auto`             | swap for VPS boxes (control boxes from `hub deploy` always get `auto`). `auto` = a `/swapfile` of min(RAM, 8 GiB), at least 2 GiB and at most a quarter of the free disk, made at boot; `off` = none; or a size like `4G` / `2048M`. Applies to boxes created after you change it. Hetzner, DigitalOcean, E2B and Vercel (not Daytona: a container cannot use swap). See [Hetzner: memory and swap](hetzner.md#memory-and-swap)                                          |

### Box image

| Key                                                                                                                                                                                             | Type                          | Default                        | Meaning                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `box.image`                                                                                                                                                                                     | string (advanced)             | `agentbox/box:dev`             | generic image ref; the default is a sentinel cloud backends read as "boot from the prepared base snapshot"                                                                                                                                                                                                                                                               |
| `box.imageDocker` / `box.imageDaytona` / `box.imageHetzner` / `box.imageDigitalocean` / `box.imageVercel` / `box.imageRemoteDocker` / `box.imageVz` / `box.imageVzMacos` / `box.imageVzOmarchy` | string (advanced)             | empty                          | per-provider override; the cloud ones are written by `agentbox prepare --provider <name>`. `box.imageVercel` and `box.imageE2b` are written but never read — those two resolve from their prepared state, so setting them has no effect. Leave `box.imageRemoteDocker` empty — that provider derives a fingerprint-tagged ref and ensures it on the remote engine itself |
| `box.imageRegistry`                                                                                                                                                                             | string (advanced, docker, vz) | `ghcr.io/madarco/agentbox/box` | registry to pull the prebuilt base from before building locally; empty = always build                                                                                                                                                                                                                                                                                    |

> **HEADS UP**
>
> Setting the generic `box.image` to a provider-native snapshot id breaks creates on other providers. Prefer the per-provider `box.image<Provider>` keys (which is what `prepare` writes). If a stale `box.image` blocks creates, clear it with `agentbox config unset box.image --project`.

### Default checkpoint per project

| Key                                                                                                                                   | Type              | Default | Meaning                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `box.defaultCheckpoint`                                                                                                               | string            | empty   | checkpoint new boxes start from when `--snapshot` isn't given; set via `agentbox checkpoint set-default` |
| `box.defaultCheckpointDocker` / `…Daytona` / `…Hetzner` / `…Digitalocean` / `…Vercel` / `…E2b` / `…RemoteDocker` / `…Vz` / `…VzMacos` | string (advanced) | empty   | per-provider overrides; set via `checkpoint set-default --provider <name>`                               |

See [checkpoints and pausing](checkpoints-and-pausing.md).

### Create-time toggles

| Key                              | Type | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | ---- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box.hostSnapshot`               | bool | prompt   | use a frozen APFS clone of the host workspace as overlay lower (renamed from `box.snapshot`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `box.withEnv`                    | bool | `false`  | copy host env/config files (`.env*`, `secrets.toml`, `agentbox.yaml`, …) into `/workspace`, bypassing gitignore                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `box.carryAll`                   | bool | `false`  | carry the host's untracked [generated dirs](sync-and-git.md#generated-dirs) (`node_modules`, `dist`, `build`, `.venv`, `__pycache__`, ... at any depth) into a box on create, `upload` and resync; off because the box rebuilds them, often for another platform. Tracked files always arrive through git (the pull side is `download --all`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `box.withPlaywright`             | bool | `false`  | install `@playwright/cli@latest` in the box at create                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `box.vnc`                        | bool | `true`   | run the per-box Xvnc + noVNC stack                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `box.persistent`                 | bool | `false`  | make the box **persistent** (always-on): never auto-paused, never idle-lapsed on a cloud provider, skipped by `agentbox prune`, confirmed before `destroy` even with `-y`, and started again by the relay after a host reboot. `--persistent` / `--no-persistent` at create. Refused on e2b and vercel, whose platform session cap the host can extend but not remove. See [persistent boxes](checkpoints-and-pausing.md#persistent-boxes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `box.autoApproveSafeHostActions` | bool | `true`   | auto-approve the **safe** subset of host actions without a prompt: opening a PR, PR/review comments, merging a PR, re-running CI, checkpoints, calls to a granted [host tool](host-tools.md), a file copy that stays inside the box project folder (non-secret), and opening a link from the box in your own browser (rate-limited to 2 per 30s and 10 per 10min per box — over that it asks, and an identical link repeated within 30s is dropped; see [browser & screen](browser-and-screen.md)). A box's workspace download (`agentbox-ctl download`) always asks, because it overwrites files in your project with the box's copies (nothing is backed up; `.git` is never touched). Uncontained/secret transfers, `gh pr checkout` and the destructive `gh` ops still prompt. `git push` is **not** governed by this key: an ordinary push to any branch runs silently and only a destructive push (a deletion, a force-push outside the box's own `agentbox/*` branch, `--mirror`/`--prune`, a redirected remote, an unrecognised flag) asks. Set `false` to prompt for every other host action. Each bypass is logged as a relay event. See [sync & git](sync-and-git.md) |
| `box.openLinksIn`                | enum | `host`   | where a link the box opens goes when nobody picks: `host` (your machine), `box` (the box's own desktop browser) or `ask` (a card with both). `box` and `ask` apply only to a box with a desktop (VNC on, vz-macos, vz-omarchy). See [browser & screen](browser-and-screen.md#here-or-in-the-box)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `box.autoApproveHostActions`     | bool | `false`  | auto-approve **all** host-action confirms (the superset: destructive git pushes, cp, gh PR checkout and the destructive gh ops, checkpoint) for this box without a prompt; for unattended orchestration of trusted boxes. Each bypass is logged as a relay event. See [orchestration](background-and-parallel.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `box.resyncOnStart`              | bool | `true`   | on starting a session, merge the host's current branch + overlay changes (box wins on conflict, warns the agent)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `box.bundleDepth`                | int  | adaptive | cap git-bundle history shipped to cloud sandboxes; `0` = full history; ignored for docker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `box.dockerCacheShared`          | bool | `false`  | share the in-box docker image cache across boxes; only one box can run at a time when set                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `box.credentialSync`             | bool | `true`   | automatically sync refreshed agent credentials from boxes to the host backup and out to all other running boxes (Claude's OAuth refresh rotates the refresh token, killing every other copy). `--no-credential-sync` at create disables the in-box watcher for that box. See [run an agent](run-an-agent.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

See [teleport a project](teleport-a-project.md), [environment](environment.md), [browser and screen](browser-and-screen.md), [sync and git](sync-and-git.md), and [Docker in Docker](docker-in-docker.md).

### Config-volume isolation

| Key                                                                                                        | Type | Default | Meaning                                                            |
| ---------------------------------------------------------------------------------------------------------- | ---- | ------- | ------------------------------------------------------------------ |
| `box.isolateClaudeConfig` / `box.isolateCodexConfig` / `box.isolateOpencodeConfig` / `box.isolatePiConfig` / `box.isolateAntigravityConfig` | bool | `false` | give the box its own agent config volume instead of the shared one |

### Vercel only

| Key                       | Type   | Default             | Meaning                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `box.vercelTimeoutMs`     | int    | `2700000` (45 min)  | max session length before auto-snapshot; persistent mode auto-resumes                                                                                                                                                                                                                                                         |
| `box.vercelNetworkPolicy` | string | empty (`allow-all`) | egress lock: `allow-all`, `deny-all`, or a comma-separated domain allowlist (`github.com,*.npmjs.org`)                                                                                                                                                                                                                        |
| `box.e2bTimeoutMs`        | int    | `2700000` (45 min)  | session window a `--provider e2b` box is created with and re-armed with on resume; the host keepalive holds it open while the agent works, and pauses the box once the agent has been idle that long. Boxes pause rather than die at the window — and at E2B's own cap (~1 h Hobby, 24 h Pro) — keeping filesystem and memory |

See [Vercel](vercel.md).

## checkpoint.\*

| Key                    | Type           | Default | Meaning                                                                                            |
| ---------------------- | -------------- | ------- | -------------------------------------------------------------------------------------------------- |
| `checkpoint.maxLayers` | int (advanced) | `3`     | max stacked checkpoint layers before a new checkpoint is materialized flattened instead of layered |

See [checkpoints and pausing](checkpoints-and-pausing.md).

## Agent sessions — claude / codex / opencode / pi

| Key                                 | Type   | Default    | Meaning                                                                    |
| ----------------------------------- | ------ | ---------- | -------------------------------------------------------------------------- |
| `claude.sessionName`                | string | `claude`   | tmux session name for the claude agent                                     |
| `codex.sessionName`                 | string | `codex`    | tmux session name for the codex agent                                      |
| `opencode.sessionName`              | string | `opencode` | tmux session name for the opencode agent                                   |
| `pi.sessionName`                    | string | `pi`       | tmux session name for the pi agent                                         |
| `claude.dangerouslySkipPermissions` | bool   | `true`     | launch claude with `--dangerously-skip-permissions` (auto-accept tool use) |
| `codex.dangerouslySkipPermissions`  | bool   | `true`     | launch codex with `--dangerously-bypass-approvals-and-sandbox`             |
| `antigravity.dangerouslySkipPermissions` | bool | `true` | launch agy with `--dangerously-skip-permissions`                     |

These keys are generated per agent, so every agent AgentBox ships gets the same
set — `<agent>.sessionName` always, and `<agent>.dangerouslySkipPermissions` only
where that agent actually has such a launch flag (OpenCode and Pi have none —
Pi ships with no permission prompts at all).

### Agent settings

An agent can also declare **settings of its own**, and those become config keys
in the same block. Claude declares two, Pi declares `pi.version`, Antigravity `antigravity.version` and `antigravity.remoteControl`:

| Key                                                          | Type                               | Default   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------ | ---------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude.install`                                             | enum `native`/`npm`                | `native`  | how Claude Code is installed into a box: `native` runs Anthropic's installer, `npm` installs `@anthropic-ai/claude-code`. A fallback for cloud egress IPs the native installer's CDN 403s. Bake-time — changing it re-derives the agent layer (the agentless base is unaffected). Override per-bake with `prepare --agent-setting claude.install=npm`                                                                                                                                                                                                                                                                                                                                                                                          |
| `claude.tui`                                                 | enum `default`/`fullscreen`/`auto` | `default` | terminal renderer Claude Code uses **inside a box**. Claude's `fullscreen` renderer repaints differentially and leaves stale characters in the blank areas of the screen over a network transport — visible while scrolling, cleared only by resizing the terminal. Boxes pin the classic renderer; set `fullscreen` to opt back in, or `auto` to let Claude decide. Rides the agent's next launch                                                                                                                                                                                                                                                                                                                                             |
| `claude.account` / `codex.account` / `opencode.account` / `pi.account` / `antigravity.account` | string                             | `default` | the [named LLM account](run-an-agent.md#choosing-the-account-a-box-runs-on) new boxes of that agent run on. Global or per-project config only — a repo's `agentbox.yaml` cannot set it. `--account` overrides it; recorded on the box at create                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `pi.version`                                                 | string                             | `latest`  | which Pi release is installed into a box: an exact version (`0.70.2`) or npm dist-tag (`latest`); ranges such as `^0.70` are refused. Pin it so boxes stop drifting to whatever was newest at bake time. Bake-time — changing it re-derives the agent layer (or re-bakes a cloud provider's agent snapshot); a runtime install into an existing box reads it too. Anything else is refused before npm runs; unset means `latest`                                                                                                                                                                                                                                                                                                               |
| `antigravity.version` | string | `latest` | which agy release is installed into a box: `latest` or an exact version (`1.6.0`). Google's update server serves only its newest build, so a pin cannot install an older one: the install fails naming the version Google serves instead of drifting. Bake-time, like `pi.version` |
| `antigravity.remoteControl` | bool | `false` | launch agy with `--remote-control`, so the box's session can be taken over from antigravity.google.com. `--remote-control` on `agentbox antigravity` turns it on for that box, restarts included (recorded on the box); `--no-remote-control` on `start`/`attach` turns it off for one launch. Rides the launch: takes effect on the agent's next start ([Remote Control](run-an-agent.md#antigravity)) |
| `openclaw.modelAuth` / `pi.modelAuth` / `opencode.modelAuth` | list of `none`/`codex`             | `none`    | which host model-provider logins a new box of that agent is seeded with, comma-separated (`none` only on its own). `codex` copies your Codex (ChatGPT) OAuth login into the box and the agent imports it as its own OpenAI profile. `--model-auth` overrides per create. Only OpenClaw asks at create time — a service agent has no TUI to sign in through; for `pi` and `opencode` the flag or this key is the only way in. Note a seeded box cannot refresh a borrowed login itself — `agentbox credentials propagate --agent codex` is what renews it. `agentbox create` has no key of its own — an agentless box has no agent to default from, so its `--model-auth` is explicit or nothing. See [OpenClaw](openclaw.md#model-provider) |

These are deliberately **not** generic keys. Which installer Claude Code uses and
which of its two renderers it picks are facts about Claude, not about agents in
general — so the names stay Claude's. What is generic is the mechanism: an agent
declares its settings, AgentBox generates the keys, and the values reach that
agent's own install recipe and launch. An agent installed with
[`agentbox agent add`](run-an-agent.md) gets real config keys the same way, with no
change to AgentBox — run `agentbox config list` to see what an agent declares.

> **Renamed**
>
> These were `box.claudeInstall` and `box.claudeTui`. The old spellings are refused with a message
> naming the new one; move them into a `claude:` block in your config.

> **WHY**
>
> The permission-skip defaults are on precisely because each box is a throwaway sandbox the agent
> can't escape — that's the whole point of AgentBox. Turn them off per-box with
> `--no-dangerously-skip-permissions` if you want approval prompts. See [core
> concepts](core-concepts.md) and [run an agent](run-an-agent.md).

## Your own box instructions

Every box has a system prompt: `/etc/claude-code/CLAUDE.md`, which Claude Code
reads as managed instructions. It holds facts about the box (it is a sandbox,
`/workspace` is its own branch, `git push` goes through your computer). You can
add your own rules for every agent (Claude Code, Codex, OpenCode, Pi, OpenClaw, Antigravity),
in every box you own, on every provider:

```console
$ agentbox instructions edit          # opens $EDITOR
$ agentbox instructions set rules.md  # or `-` for stdin
$ agentbox instructions show
$ agentbox instructions clear
```

The web hub has the same field under **Settings > General > Boxes**. Plain text
(Markdown), at most 16 KiB.

What a box gets:

- **Claude Code**: your text is appended to `/etc/claude-code/CLAUDE.md`, after the
  provider's facts, under `## Your own instructions`. The facts are never replaced.
- **Codex**: the same text as `developer_instructions` in the box's own
  `/etc/codex/config.toml`. If your own `~/.codex/config.toml` sets
  `developer_instructions`, yours wins and the box text is not seen.
- **OpenClaw**: the same text, in the box facts it reads on every start.
- **OpenCode**: the same text, in a file of the box (`/etc/agentbox/box-instructions.md`)
  listed in `instructions` of the box's own `~/.config/opencode/opencode.json`.
  Your own `instructions` still apply; the box file is added to them.
- **Pi**: the same text, added after Pi's own system prompt (and your
  `APPEND_SYSTEM.md`) by an AgentBox extension in `~/.pi/agent/extensions/`.
- **Antigravity**: the same text, in a file of the box
  (`/etc/agentbox/antigravity-box-instructions.md`) that an AgentBox block in
  `~/.gemini/AGENTS.md` includes. Your own `AGENTS.md` text stays.

An agent added to a box that already runs gets it with
`agentbox instructions apply <box>`. If a new box cannot receive its owner's text,
the create still succeeds and shows a warning; if it holds text from the checkpoint
it was made from and that cannot be removed, the create fails.

When it applies:

- **At create**, on every provider, with no image rebuild or re-bake. A box made
  from a checkpoint gets its owner's text, never the one it was captured with.
- **At a [reassign](teams.md)**: the box takes its new owner's text, or loses the
  old one when the new owner has none. A box that is not running stops the reassign.
- **On demand**, for a box that already runs: `agentbox instructions apply <box>`.
  Starting or resuming a box does not change it: an edit reaches an existing box
  only through `apply`.

Where it is kept: on the hub that builds your boxes, next to your git identity
(`~/.agentbox/hub/users/<id>/box-instructions.md` on a hub with people,
`~/.agentbox/hub/box-instructions.md` on a hub without). On a hub with several
people each person edits only their own, and a box only ever gets its owner's.
With a [control box](deployed-hub.md) configured, `agentbox instructions` edits
the copy there; `--local` edits this computer's hub, which builds your local
docker boxes.

## attach

| Key                  | Type                               | Default | Meaning                                                                                                                                                       |
| -------------------- | ---------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attach.openIn`      | enum `split`/`window`/`tab`/`same` | `split` | where `agentbox claude\|codex\|opencode\|pi` opens the attached session under tmux, cmux, Herdr, or iTerm2                                                    |
| `attach.cmuxStatus`  | bool                               | `true`  | when attached inside cmux, reflect the box agent's activity on its cmux workspace (colour + description)                                                      |
| `attach.herdrStatus` | bool                               | `true`  | when attached inside Herdr, report the box agent's activity to its Herdr pane (so it looks like a normal agent) and highlight AgentBox's own approval prompts |

`split` uses a tmux split-window / cmux new-split / Herdr `pane.split` / iTerm2 vertical split (same workspace). `tab` opens a new tmux window / a new cmux surface (a tab in the current pane, same workspace) / a new Herdr tab / a new iTerm2 tab. `window` opens a new tmux window / a separate cmux workspace / a new Herdr workspace / a new iTerm2 window. Outside tmux/cmux/Herdr/iTerm2 every value behaves like `same`. **Under Herdr the default is a new tab** (rather than a split) — set `attach.openIn` (or pass `--attach-in`) explicitly to override. See [access your box](access-your-box.md).

`attach.cmuxStatus` surfaces a box's agent state in the [cmux](https://cmux.com) sidebar. While you're attached inside a cmux surface, AgentBox reflects the agent's live activity on the box's cmux workspace via its colour and description — blue/"working" while the agent runs, amber/"needs input" when it asks a question or is waiting, and the tint clears when idle. The workspace's original colour and description are restored when you detach. When you open several boxes from one project as tabs in the same workspace (`--attach-in tab`), AgentBox also **flags the individual tab** whose agent needs input via a cmux notification (tab badge + reorder + a desktop notification), so you can tell which box is waiting; the flag clears when you focus that tab. (cmux only renders its status _pills_ for workspaces running an agent it recognizes; a box runs the agent inside the container, so AgentBox drives the always-visible workspace colour/description and the per-tab highlight instead.) No effect outside cmux; set to `false` to disable.

`attach.herdrStatus` makes a box look like a _normal_ agent inside [Herdr](https://herdr.dev). While you're attached inside a Herdr pane, AgentBox reports the box agent's live activity to that pane (working / blocked / idle), so Herdr applies its native agent treatment — **including its own needs-input handling**. The one thing Herdr can't see is AgentBox's own host-relay **approval prompts** (git push, PR, checkpoint, …), so those get an explicit Herdr notification. No effect outside Herdr; set to `false` to disable. See [Herdr integration](integrations-herdr.md).

## manager

How a hub-run [manager](cli.md) session is carried and what ends it.

| Key                         | Type                               | Default  | Meaning                                                                  |
| --------------------------- | ---------------------------------- | -------- | ------------------------------------------------------------------------ |
| `manager.carrier`           | enum `auto`/`pty`/`tmux`           | `auto`   | which terminal carrier a `manager start` runs the session on             |
| `manager.lifetime`          | enum `leased`/`persistent`         | `leased` | whether a session is reaped when the client that leased it goes away     |
| `manager.leaseGraceSeconds` | int                                | `60`     | how long a leased session keeps running after its last holder disappears |
| `manager.scrollbackBytes`   | int                                | `524288` | recent output kept so a client attaching later gets a painted screen     |
| `manager.windowSize`        | enum `latest`/`smallest`/`largest` | `latest` | whose terminal size the session takes when several clients are attached  |
| `manager.submitDelayMs`     | int                                | `400`    | the pause between typing a message into a session and pressing Enter     |
| `manager.detachKey`         | string                             | `C-]`    | the chord that leaves `manager attach` without stopping the session      |

`manager.carrier: auto` runs the session on an AgentBox **pty host** — one process per session,
holding the agent's terminal with nothing in between — so scrollback, mouse, selection and a
modified Enter belong to the terminal you attach with. Where the optional terminal prebuild is
missing it falls back to a tmux session; `pty` refuses instead of falling back, and `tmux` keeps the
old carrier (whose keys and clipboard are limited by tmux options that can only be set for a whole
server, which is why the pty host exists).

`manager.lifetime` decides what a client leaving means. Under `leased`, a session a client holds a
lease on — the macOS tray does — is stopped once that client has stayed away for
`manager.leaseGraceSeconds`: quitting the app ends the terminals it opened, while an app restart or
update inside the window keeps them. A session nothing ever leased (one you started from a terminal)
is never reaped, and `agentbox manager pin <id>` exempts a single session. `persistent` exempts all
of them: only an explicit stop ends a session.

`manager.detachKey` takes a `C-<key>` spelling, or `none` to forward every byte and leave closing
the terminal as the only way out. Everything except the chord reaches the agent untouched.

## code / shell

| Key                  | Type                          | Default  | Meaning                                                                           |
| -------------------- | ----------------------------- | -------- | --------------------------------------------------------------------------------- |
| `code.ide`           | enum `vscode`/`cursor`/`auto` | `auto`   | which IDE `agentbox code` launches; `auto` prefers `code`, falls back to `cursor` |
| `code.wait`          | bool                          | `true`   | block on `agentbox-ctl wait-ready` before opening the IDE                         |
| `code.timeoutMs`     | int                           | `120000` | wait-ready timeout                                                                |
| `code.autoTerminals` | bool                          | `true`   | generate `/workspace/.vscode/tasks.json` so the IDE auto-opens log panels         |
| `shell.user`         | string                        | `vscode` | default in-container user for `agentbox shell`                                    |
| `shell.login`        | bool                          | `true`   | pass `-l` to bash (load login profile)                                            |
| `shell.tmux`         | bool                          | `true`   | run inside a detachable tmux session (Ctrl+a d to detach)                         |

See [access your box](access-your-box.md).

## ssh

| Key              | Type | Default | Meaning                                                                                             |
| ---------------- | ---- | ------- | --------------------------------------------------------------------------------------------------- |
| `ssh.autoConfig` | bool | `true`  | auto-maintain `~/.agentbox/ssh/config` (Include'd from `~/.ssh/config`) for SSH-capable cloud boxes |

For providers that reach a box over plain SSH with a persistent per-box key
(**Hetzner**, and DigitalOcean once wired), AgentBox writes one `Host <box-name>`
entry per box into its own `~/.agentbox/ssh/config` file and adds a single
`Include ~/.agentbox/ssh/config` line to the top of your `~/.ssh/config` — so
`ssh <box-name>` (and VS Code Remote-SSH, Codex, Claude desktop) just works
without touching the rest of your config. The file is regenerated from box state
on **create** and on **start/resume** (a cloud box's public IP can change across
stop/start), and a box's entry is dropped on `destroy`. Set `ssh.autoConfig` to
`false` if you manage `~/.ssh/config` yourself; the explicit
`agentbox shell <box> --ssh-config`, `agentbox code`, and `agentbox open`
commands still write the entry on demand. Docker boxes (no SSH) and Daytona
(60-minute token auth, no persistent key) are never auto-added.

The same file also gets a `Host agentbox-hub` entry for a deployed
[control box](deployed-hub.md), pointing at its VPS and the per-deploy key
under `~/.agentbox/control-plane/ssh/<stamp>/` — so `ssh agentbox-hub` reaches
the machine running your hub. A box you happen to name `agentbox-hub` wins the
alias.

## browser

| Key               | Type                                     | Default         | Meaning                                                                               |
| ----------------- | ---------------------------------------- | --------------- | ------------------------------------------------------------------------------------- |
| `browser.default` | enum `agent-browser`/`playwright`/`both` | `agent-browser` | default browser stack in the box; `playwright` or `both` implies `box.withPlaywright` |

See [browser and screen](browser-and-screen.md).

## tools

Policy for the [host-tool proxy](host-tools.md). The _list_ of granted tools is not config — it is written by `agentbox tools add` and by approved in-box requests, and lives in a host-only grant file. These two keys are the policy around it.

| Key                     | Type | Default | Meaning                                                                                                           |
| ----------------------- | ---- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `tools.gh.enabled`      | bool | `true`  | keep the built-in `gh` grant active, so the in-box `gh` routes GitHub calls through the host's authenticated `gh` |
| `tools.request.enabled` | bool | `true`  | let a box ask for a new host CLI (`agentbox-ctl tool request <bin>`), which raises an approval prompt on the host |

```bash
agentbox tools add terraform                     # grant a tool
agentbox config set tools.gh.enabled false       # revoke the built-in gh grant
agentbox config set --project tools.request.enabled false   # boxes may not ask
```

Whether a granted tool prompts on every call is controlled by `box.autoApproveSafeHostActions` (default `true` — granted tools run quietly, and every call is still audited).

`agentbox doctor` reports one row per granted tool in a `tools:` group, probing whether the host binary actually resolves.

## skills

The hub's [skills library](skills.md#your-skills-library-on-the-hub).

| Key                    | Type | Default            | Meaning                                                                                                                                             |
| ---------------------- | ---- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `skills.maxSkillBytes` | int  | `52428800` (50 MB) | largest skill (total bytes of its files) `agentbox skills` and the automatic first seed upload; a bigger one is skipped                             |
| `skills.notice`        | bool | `true`             | after `create` (without `--attach`), a queued `-i` run and `queue list`, print one line naming the skills not in sync with the hub, once per change |

The hub's own limit is its custody blob cap (`AGENTBOX_CUSTODY_MAX_BLOB_BYTES`, 100 MiB).

## share

Public [usage shares](hub.md#sharing-your-usage-on-agent-boxsh).

| Key              | Type   | Default                          | Meaning                                                                                                                                                                  |
| ---------------- | ------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `share.endpoint` | string | `https://agent-box.sh/api/share` | where the hub posts a usage share. Point it at a preview deployment's `/api/share` to test. https only (http for `localhost`). Read from the hub machine's global config |

Each share remembers the endpoint it was posted to, so deleting it reaches that site even after `share.endpoint` changes.

## queue & autopause

`queue.*` schedules background `-i` jobs; `autopause.*` pauses idle boxes.

| Key                         | Type                               | Default   | Meaning                                                                                                                                           |
| --------------------------- | ---------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue.enabled`             | bool                               | `true`    | run `agentbox claude\|codex\|opencode\|pi -i <prompt>` jobs through the host-wide FIFO queue                                                      |
| `queue.maxConcurrent`       | int                                | `5`       | max simultaneously-running boxes before `-i` jobs queue; override with `--max-running <n>`                                                        |
| `queue.maxWorking`          | int                                | `0` (off) | max agents actively working at once before `-i` jobs queue; override with `--max-working <n>`                                                     |
| `queue.idleGraceSeconds`    | int                                | `15`      | debounce before an agent frees its working slot; only used when `maxWorking > 0`                                                                  |
| `queue.openIn`              | enum `none`/`split`/`window`/`tab` | `none`    | when a background `-i` job's box becomes ready, open an attached terminal onto it (a tmux/cmux/Herdr split, window, or tab); `none` opens nothing |
| `autopause.enabled`         | bool                               | `true`    | let the relay periodically pause idle boxes when more than `maxRunningBoxes` run                                                                  |
| `autopause.maxRunningBoxes` | int                                | `5`       | target ceiling of running boxes before idle ones get paused                                                                                       |
| `autopause.idleMinutes`     | int                                | `5`       | minutes a box must be continuously idle before it's eligible for auto-pause                                                                       |

A box created with `--persistent` (or under `box.persistent`) is exempt from all three: autopause never pauses it, and it is not counted against `maxRunningBoxes`. See [persistent boxes](checkpoints-and-pausing.md#persistent-boxes).

```bash
agentbox config set queue.maxConcurrent 3 --global
agentbox config set autopause.idleMinutes 10 --global
agentbox config set queue.openIn split --global
```

By default a background `-i` run just queues and prints its job line. Set `queue.openIn` to `split`, `window`, or `tab` and the host relay opens an attached terminal onto the box the moment its worker finishes creating it — no need to find the box and `attach` by hand. It only fires when the submitting shell is inside tmux, cmux, Herdr, or iTerm2. Under cmux, `split` splits the pane you submitted from (falling back to the parent workspace, then a new workspace), `tab` adds a tab in the parent workspace, and `window` opens a separate workspace; under Herdr, `split` splits the pane you submitted from, `tab` adds a tab in the parent workspace, and `window` opens a separate workspace; iTerm2 opens relative to the frontmost window. Unlike `attach.openIn` there is no `same` mode (the box is created asynchronously, so it is always a fresh terminal).

> **cmux: allow socket control**
>
> The box is opened by the relay's queue **worker**, a detached host process — not a cmux-initiated
> one. cmux's default `socketControlMode: cmuxOnly` only trusts processes cmux itself started, so it
> blocks the worker and nothing opens. To use `queue.openIn` under cmux, set `socketControlMode` to
> `automation` (or `password`) in `~/.config/cmux/cmux.json` and run `cmux reload-config`. tmux and
> iTerm2 need no such change.

Auto-pause only ever targets a box whose live agent has settled to **idle** for `idleMinutes`. A box where **any** agent (Claude, Codex, or OpenCode) is working, compacting, or waiting on you is never auto-paused. If a box does get paused while you still need it, `agentbox drive …`, `agentbox shell`, and `agentbox unpause` all resume it on demand (drive auto-unpauses before it reaches the session).

See [background and parallel](background-and-parallel.md) and [checkpoints and pausing](checkpoints-and-pausing.md).

## cloud / engine / portless / relay / vnc / maintenance

The remaining infrastructure knobs — mostly advanced.

| Key                                    | Type                                            | Default                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloud.useCurrentBranch`               | bool                                            | `false`                      | on daytona/hetzner, start boxes on the host's current branch instead of forking `agentbox/<box-name>`; overridden by `--use-branch` / `--from-branch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `cloud.viaHub`                         | bool                                            | `true`                       | when a control box is configured (`relay.controlPlaneUrl`), build **cloud** boxes on it by default (so they keep running with the laptop off) instead of on this machine; overridden per-command by `--via-hub` / `--local`. Docker and remote-docker always build locally. Cloud **base bakes** (`agentbox prepare`) follow the same routing, and this machine's hub UI mirrors the control box's provider state. See [deployed hub](deployed-hub.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `engine.kind`                          | enum `orbstack`/`docker-desktop`/`other`/`auto` | `auto`                       | override docker-engine auto-detection (which otherwise reads `docker info` once per process — restart the hub/relay after switching engines)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `portless.enabled`                     | bool                                            | prompt                       | map each box web app to `https://<box-name>.localhost` via the Portless proxy (Docker on macOS Docker Desktop, plus the Hetzner, DigitalOcean and remote Docker loopback URLs; `agentbox install` asks right after its system check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `portless.stateDir`                    | string (advanced)                               | empty                        | host Portless state dir whose `ca.pem` is copied into Docker boxes for trust (nothing in the dir is mounted)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `relay.port`                           | int (advanced)                                  | `8787`                       | TCP port the host daemon binds. Governs the lean relay **and** the hub — the hub is the same relay plus the Web UI in one process, and the two are mutually exclusive on the port, so they always move together. Machine-wide (`~/.agentbox/relay.pid` and `relay.log` are single), so it is read from the global config only: set it `--global` and run `agentbox relay restart` (plus `agentbox hub restart` if a hub is running). Docker boxes get it baked in at create time via `host.docker.internal:<port>`, and container env is immutable — so boxes created before the change keep dialling the OLD port and their host actions (git push, `cp`, checkpoint) fail with `relay returned 502`. Recreate those boxes; `agentbox doctor` names any that are stranded. Cloud boxes are unaffected (the host polls them). `8788` is refused — every box binds that internally for its own in-box relay. |
| `relay.controlPlaneUrl`                | string                                          | empty                        | URL of a deployed control plane; cloud boxes point at it for git-token leasing, permission state, and the registry/events so they keep working with the laptop off. Set via `agentbox hub set-url`. Global config only: a repo's `agentbox.yaml` cannot pick your hub. The hub keys `hub setup` writes are sent only to the hub they were issued for, so pointing this at another hub needs `agentbox hub login` there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hub.active`                           | string                                          | empty                        | the hub that commands and the menu-bar app use, by name (`local` or a name from `agentbox hub ls`). Set with `agentbox hub use <name>`. Global config only. Comes after `--hub` and `hub.default`, before the control box. See [several hubs](deployed-hub.md#several-hubs) |
| `hub.default`                          | string                                          | empty                        | the hub for this project (`agentbox hub use <name> --project`) or, in the global config, for every project; comes before `hub.active`. Read from your project and global config only, never from a repo's `agentbox.yaml`. An unknown name is skipped with a warning |
| `hub.gitAuth`                          | enum `gh`/`app`                                 | `gh`                         | which git credential a deployed [control box](deployed-hub.md) uses: `gh` (the hub holds a GitHub token taken from your own `gh` login and does the git work itself, so boxes never receive a credential and nothing needs installing on GitHub) or `app` (the hub holds a GitHub App key and leases a 1-hour, single-repo token to each box — tighter, but the repo owner must install the App). Deploy intent: it selects what `agentbox hub setup` / `hub deploy` provisions and which push mode a cloud box gets; it can't reconfigure a hub that's already running                                                                                                                                                                                                                                                                                                                                  |
| `git.pushMode`                         | enum `auto`/`relay`/`lease`/`direct`            | `auto`                       | how a **cloud** box's `git push` reaches GitHub (docker always uses `relay`): `relay` (the host relay pushes with your host credentials — they never enter the box), `lease` (the relay/plane leases a short-lived GitHub-App token and the box pushes directly, so it works with the laptop off), `direct` (the box holds a **copy** of your git credentials and pushes on its own — set via `--with-credentials`), or `auto` (lease when `relay.controlPlaneUrl` is set, else relay). `direct` is **refused when a control box is configured** — use leasing (the `auto` default) instead, which does the same job without copying the credential into the box and its snapshots                                                                                                                                                                                                                          |
| `git.identity.name`                    | string                                          | (unset)                      | a hub's default committer name for the boxes it builds with no PC behind them (a web-UI or tray create); a CLI create sends the project's own `user.name`/`user.email`, which wins. Global config on the hub; set it on the hub's **Settings → General** page. The first PC to `hub login` fills it when empty. Ignored unless `git.identity.email` is set too. See [who the box commits as](deployed-hub.md#who-the-box-commits-as)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `git.identity.email`                   | string                                          | (unset)                      | pairs with `git.identity.name`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `accounts.onLimit`                     | enum `ask`/`switch`                             | `ask`                        | what the hub does when a running box's account hits its plan limit: `ask` raises an approval offering the next account of the same agent that is not at its limit; `switch` moves the box there on its own. Global config, read by the hub. See [switching a box to another account](run-an-agent.md#switching-a-box-to-another-account)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `llm.proxy`                            | enum `off`/`forward`                            | `off`                        | route new boxes' LLM traffic through the hub's egress proxy (set it globally to turn the hub's listener on): `forward` sends each agent's model hosts (inference, OAuth refresh, account calls) through an HTTP CONNECT proxy on the hub, so they leave from the hub's IP; telemetry and tool traffic still go direct. Recorded on the box at create; `--llm-proxy` overrides it. Fails closed. See [route LLM traffic through the hub](run-an-agent.md#route-llm-traffic-through-the-hub)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `llm.proxyPort`                        | int (advanced)                                  | `8790`                       | port of the hub's CONNECT proxy; docker boxes reach it at `host.docker.internal:<port>`. Global config only, read when the relay or hub starts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `llm.proxyUrl`                         | string                                          | empty                        | `host:port` a **cloud** (or remote-docker) box dials to reach the hub's proxy. Required for `forward` on those providers: a cloud box can't reach a laptop relay on its own, and a Cloudflare tunnel carries no raw TCP. Global config only; setting it also turns the listener on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `hub.signInLinks`                      | bool                                            | `false`                      | a testing aid: let the hub's owner mint one-time sign-in links for any member (`agentbox hub sign-in-link <email>`), so an automated tester signs in as each person without a password. A link works once (10 minutes by default) and only for an existing member; two-step sign-in still applies. Minting needs the API key with the admin token, never a session or device token, and a change of the setting or a hub restart ends every unused link: anyone holding that credential can become any member, so leave it off on a hub real people use. Read by the hub from the GLOBAL config of its own machine only (a project config or `agentbox.yaml` cannot set it; `config set` needs `--global`); for a control box use `agentbox hub update --sign-in-links`. See [Sign-in links for testing](deployed-hub.md#sign-in-links-for-testing)                                                      |
| `relay.custodyMaxBodyBytes`            | int (advanced)                                  | `33554432` (32 MiB)          | per-request body cap for the custody **JSON** API — the simple base64-in-JSON surface used for small values (credentials, `.env`, SSH keys). Large payloads use the streaming blob API instead (see below). Applies only to custody, so every other route keeps the 1 MiB cap. A control box enforces its own via `AGENTBOX_CUSTODY_MAX_BODY_BYTES`, so raise **both**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `relay.custodyMaxBlobBytes`            | int (advanced)                                  | `104857600` (100 MiB)        | per-request cap for the streaming custody **blob** API, which carries payloads too large to buffer as base64 — chiefly a project's `carry:` material. Defaults to the same value as `box.cpMaxBytes` so an entry the carry prompt accepted can actually be stored on a control box; if the two disagree, AgentBox would offer to copy a file the transport then refuses. Enforced mid-upload. A control box enforces its own via `AGENTBOX_CUSTODY_MAX_BLOB_BYTES`, so raise **both**                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `relay.hostReachTimeoutMs`             | int (advanced)                                  | `60000` (60s)                | how long a **control box** waits for your machine to pick up a copy between a box and your files before treating it as offline — and how long a silence must last before a machine that already took one is presumed gone. Your machine long-polls the hub while its relay runs, so this is a missed-heartbeat window, not a per-copy timeout: once the copy reaches your machine it can wait on your approval indefinitely. Only meaningful with `relay.controlPlaneUrl` set; lower it to fall back to the hub's cache sooner on a flaky link, raise it if your machine sleeps often                                                                                                                                                                                                                                                                                                                       |
| `vnc.containerPort`                    | int (advanced)                                  | `6080`                       | container-side noVNC port                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `maintenance.pruneProjectConfigs`      | bool                                            | `true`                       | periodically delete `~/.agentbox/projects/<hash>/` dirs whose source folder is gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `maintenance.pruneProjectConfigsEvery` | int                                             | `50`                         | run the orphan sweep every N successful `agentbox create`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `update.check`                         | bool                                            | `true`                       | daily background check for a newer published CLI (npm) and menu-bar app (release checksum), plus the "newer version available" nudge; at most one network probe per 24h — `false` disables both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `update.channel`                       | enum                                            | `auto`                       | release channel `self-update` and `install app` follow: `auto` follows the installed build, `nightly` opts into [pre-release builds](nightly.md), `stable` opts back out. Nightly installs the newest build of _either_ channel, so a stable release supersedes the nightlies before it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `update.registry`                      | string                                          | `https://registry.npmjs.org` | npm registry [provider-plugin](build-a-provider.md) updates are resolved against, for `agentbox self-update` and `agentbox plugin update`. Point it at a mirror or a private registry when your plugins are not on the public one. Global config only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

See [web apps and tunnels](web-apps-and-tunnels.md), [local Docker](local-docker.md), [sync and git](sync-and-git.md), and [browser and screen](browser-and-screen.md).

## history — session history

The hub keeps the agent transcripts of your boxes: every claude, codex, pi, opencode, antigravity and openclaw session a box runs is shipped to the hub as it happens, attributed to its box, and kept after the box is destroyed. That covers boxes on every provider. For openclaw, every conversation of the box's default agent (`main`) is captured. Opt-in, the claude sessions you run directly on your PCs are shipped too (`history.hostSessions`). Boxes built before this support capture claude only until their image is rebuilt (docker) or their provider re-baked (`agentbox prepare --provider <name>`), because codex, pi, opencode and antigravity report their session ids through hooks baked into the box.

A box's last turns reach the hub before it stops, pauses (by hand, from the hub, or by docker autopause) or is destroyed: the hub flushes what the box still holds first, waiting at most 30 seconds (90 for a destroy) so a dead box never holds the action up. A cloud box that is already paused or stopped is not woken for it.

Box claude sessions also come back to your PC where claude looks for them (`history.materialize`): the hub writes each one into `~/.claude/projects/<project folder key>/<session id>.jsonl` for the project the box was made from, so `claude --resume` in that project lists your box sessions next to your own. It writes the redacted copy it stores, rewrites it when the session changes, and writes it again when it is missing, including after claude's own `cleanupPeriodDays` cleanup removed it (once a day and after each new turn). A file claude wrote on your PC is never overwritten: a session id that is already there, or a copy claude appended to after you resumed it, is left alone. The hub needs to know the project's folder on its own machine (the box was created from it, it is a registered project, or the checkouts registry names it). Codex, opencode and pi sessions are not written back yet. A deployed control box writes none, its home belongs to no user, and the lab benchmark's sessions are written nowhere.

| Key                       | Type | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ---- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `history.capture`         | bool | `true`  | ship this project's box transcripts and agent memory to the hub. Set `false` in a project's config (`agentbox config set history.capture false` inside the project) to keep its sessions out of the hub: the relay drops them at the host boundary                                                                                                                                                                          |
| `history.retentionDays`   | int  | `90`    | days the hub keeps a session's transcript after its last activity. Read by the hub on its own machine (on a control box, set it there); an hourly sweep deletes older transcripts. Token usage and each session's active hours are kept (`agentbox usage`)                                                                                                                                                                  |
| `history.materialize`     | bool | `true`  | write box claude sessions from the hub into this PC's `~/.claude/projects/<project folder key>/`, so `claude --resume` finds them. Global, or per project; `false` stops new writes (files already written stay)                                                                                                                                                                                                            |
| `history.hostSessions`    | bool | `false` | ship the agent sessions run on this PC, outside any box. Global: the opt-in toggle, for every project folder agentbox knows here. Per project: `true` allows and `false` denies that project whatever the global value. Goes to the configured hub (a control box, with this PC's device token) or the local one. Set it with `agentbox sessions host on\|off\|allow\|deny`                                                 |
| `history.contributeUsage` | bool | `true`  | with a remote control box configured (`relay.controlPlaneUrl`), send this PC's usage metrics to it so its Usage page and `agentbox usage` count this PC's local boxes and sessions. Only metrics leave the PC (active intervals, tokens per day, push, commit, line and PR counts per day, box running time, keyed by ids, agent and provider), never transcripts, box names, projects or branches. `false` keeps them here |

Known secret values (the hub token, your provider keys in `secrets.env`, agent logins, box relay tokens) and well-known token formats are masked before a transcript leaves your machine. Redaction keeps the byte length, so a masked value shows up as `[REDACTED:<kind>]****`.

## perf — box resource history

Every box's in-box daemon samples its own resources about every 15 seconds: CPU busy, steal and iowait, the box's own CPU use, cgroup throttling, CPU/IO/memory pressure, workspace disk reads and writes, load and memory. With each sample it records whether the box was still running its boot tasks or was idle, and whether the agent was working. The hub folds the samples into one bucket per box per minute and serves them at [`GET /api/v1/boxes/{id}/perf`](api.md#boxes). Once the box is idle, the daemon also times a fixed single-thread kernel at low priority (sha256 over 256 MiB), which gives the box a work score comparable across machines. Samples carry numbers only.

| Key                  | Type | Default | Meaning                                                                                                                                                                                                                                        |
| -------------------- | ---- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `perf.retentionDays` | int  | `7`     | days the hub keeps each box's per-minute buckets, and the per-turn agent throughput and API errors behind `GET /api/v1/perf/turns`. Read by the hub on its own machine (on a control box, set it there); an hourly sweep deletes older minutes |

## bench — anonymous sandbox benchmark

Opt-in: the hub sends nothing until you turn it on. When on, once a day it posts the previous complete UTC days to the public [sandbox benchmark](https://agent-box.sh/bench). See [Benchmark](benchmark.md) for exactly what a submission contains.

| Key              | Type   | Default                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bench.share`    | enum   | `off`                            | `on` sends this hub's daily aggregates (boot time per step, create failures by category, agent tokens/s, time to first token, model API errors, resource pressure), keyed by provider, size, location, agent, model and a CPU work-score bucket. No box, project, repo, branch, session, host or user names, ids or paths. Read from the hub machine's global config on every hourly tick, so no restart is needed |
| `bench.endpoint` | string | `https://agent-box.sh/api/bench` | where the hub posts. For testing only: point it at a local or preview site's `/api/bench`. https only (http for `localhost`). Read from the hub machine's global config                                                                                                                                                                                                                                            |

```console
$ agentbox config set --global bench.share on
$ curl -s -H "Authorization: Bearer $(cat ~/.agentbox/hub/token)" http://127.0.0.1:8787/api/v1/perf/share/preview
```

The preview returns the exact JSON the next run would post; [`DELETE /api/v1/perf/share`](api.md#history) deletes everything this hub sent.

## Where the files live

```console
$ agentbox config path --global
/Users/you/.agentbox/config.yaml
$ agentbox config path --project
/Users/you/.agentbox/projects/3f2a8c1d9e0b4a76/config.yaml
$ agentbox config list-projects
3f2a8c1d9e0b4a76  /Users/you/Projects/myapp
```

- Global: `~/.agentbox/config.yaml`
- Per-project user: `~/.agentbox/projects/<sha1-16-of-abs-path>/config.yaml`
- Workspace (committed): the `defaults:` block in `agentbox.yaml`

For the `defaults:` block and the full `agentbox.yaml` schema, see [agentbox.yaml](agentbox-yaml.md); for secrets and env files, see [environment](environment.md). The served JSON schema lives at `/schema/user-config.schema.json`.
