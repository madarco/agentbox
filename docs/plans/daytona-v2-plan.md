# Daytona v2 plan

> Status: Phases 0-5 implemented on `feat/daytona-v2` (2026-12-14). The live e2e run and the v0 cleanup wait on the owner's host. Deferred items: [`daytona-v2-backlog.md`](./daytona-v2-backlog.md).

## Where the implementation differs from this plan

- **Platform marker:** `cloud.sandboxClass: 'linux-v2'` rather than a new `cloud.daytonaPlatform` field. `sandboxClass` already rides the record, the relay registration and hub adoption, so no new plumbing was needed. A record with `container` / `linux-vm` is a v0 box. A handle with **no** class counts as v2, because prune, `recover` and the keepalive build handles from the bare sandbox id.
- **v0 destroy:** `destroy` on a v0 record drops the record (a throwing destroy would leave it stuck: the hub reports a failed destroy and the CLI aborts even with `--force`); every other op refuses with the delete-at-app.daytona.io message.
- **Phases 1 and 2 landed in one commit:** swapping the SDK breaks every v0 call in the package, the bake included, so the bake port went with it to keep the build green.
- **Bake:** one `buildFromContext` of a generated Dockerfile `FROM` the GHCR image (Phase 0 showed that works), not boot + `captureImage`. `prepare-vm.ts` is deleted, not promoted.
- **Bridge token:** re-minted when the preview proxy refuses a poll or an action result (`recoverPreviewUrl` returns `{url, token}`), not ahead of a recorded `relayPreviewExpiresAt`. It costs one refused poll an hour; the proactive form is in the backlog.
- **`box.daytonaClass`:** a "removed key" in `@agentbox/config` (an old config warns that it was removed; `config set` explains; `config unset` is allowed).
- **`agentbox code` / `open`:** the SSH alias block now carries the gateway's `Port` and quotes the `<sandboxId>#<token>` user (found while updating the docs).
- **Bench:** Daytona's default size is `2-4-20`, priced with every GiB of disk (v2 has no free 5 GiB); the lab cell runs in `earth`. The catalog's location list (`earth`, `us`, `us-east`, `us-east-ash-1`, `eu-central`) is from the docs, not measured per org.


## Context
On Daytona v0 our org lost linux-vm access, so boxes run as `container` sandboxes. On those, pause is stop + archive,
which kills dev servers and the agent. PR #746 therefore stopped idle-stopping them, and they bill while idle.
Daytona v2 (app.daytona.com, API api.daytona.com, SDK `@daytona/sdk@2`) runs every Linux sandbox as a Firecracker VM.
A persistent sandbox gets a real pause that keeps memory: measured at 3.9 s to pause, 2.7 s to resume, and processes survived.
The same account, org, API key and billing carry over. Sandboxes, volumes and secrets stay on v0.

**Decisions (owner, 2026-12-14):**
- **Hard cut-over.** The release that ships this drives v2 only. A record of a v0 box is refused with a clear message, and no `daytona.v0` code path is kept.
- **Default region `earth`** (1.0x) for boxes. The base image lives in `us-east`: Phase 0 found an image cannot be stored in `earth`, `us` or `eu` ("too broad for an image"), and a box requested in `earth` boots from a `us-east` image.

## Phase 0 findings (2026-12-14, SDK 2.12.0, our key, `POC_REGION=us-east`)
Run by the coordinator on the owner's host with `packages/sandbox-daytona/scripts/v2-poc.mjs`; every sandbox, image and volume was deleted.

| Check | Result | Consequence for the plan |
|---|---|---|
| Load the SDK | `@daytona/sdk/v2` exports no `Daytona` class; use the root `new Daytona({apiKey}).v2` | backend imports the root module and keeps the `.v2` client |
| Key permissions | sandboxes, volumes, registries, secrets, limits, images (read/write/delete); **no snapshots**, no billing | memory snapshots unusable (fine, not used); multipliers not readable |
| Image home region | `images.pull` / builds refuse `earth`, `us`, `eu` (too broad); `us-east` stores in `us-east-ash-1` | bakes go to `us-east` (`DAYTONA_IMAGE_REGION`), boxes default to `earth` |
| GHCR pull of the box image | 31 s, ready, `availableIn: [us-east-ash-1]` | tier 1 = `images.pull` |
| Create, persistent, `user: 'vscode'` | 36 s (first boot of a fresh image); 9 s for a captured image | create timeout stays generous (900 s) |
| Guest | Ubuntu 24.04.3 (our image), kernel 6.18.57, nproc 32, 4.9 GB RAM for `memory: 4`, 251 G overlay root | `resources` apply at create; size leaves the bake key |
| Exec identity | `vscode`, uid 1000, HOME /home/vscode, cwd `/workspace` (WORKDIR), **sudo setuid kept** (`-rwsr-xr-x`, `sudo -n` ok), image ENV present | drop the `sudo` exec wrapper, the setuid repair and the ENV restore |
| `process.run` | stdout and stderr split, `cwd`/`env` honoured, exit code 3 returned | exec maps stdout/stderr properly now |
| DinD, `DAYTONA_DOCKER_START=off` | status `disabled`, `/var/lib/docker` empty; `agentbox-dockerd-start` brings up overlay2 in 4 s; `hello-world` and a uid-1000 container run as vscode | keep `off` + our launcher |
| DinD, `auto` | dockerd up but the socket is not accessible to vscode (`permission denied`) | confirms `off` |
| SSH access token | one-shot exec and `-tt` PTY work as vscode (`TERM=linux`); host/port from `get()`; **no revoke method** (`createAccessToken` only) | attach without the script workaround; rely on the token TTL |
| `previewLink(8788)` | 200 with `x-daytona-preview-token`, 401 without; **token `expiresAt` = mint + 1 h**; URL stable across pause/resume, **token changes on resume** | the relay must re-mint the bridge token before it expires and after resume |
| Polling 300 s every 250 ms | 811/811 200; `lastActivitySource: proxy.preview`, idle timer pushed forward | host-driven idle pause stays (the poll keeps Daytona's idle timer alive) |
| Signed preview link | 200 without headers | browser URLs unchanged in shape |
| Default lifetime | **300 s**, `onTimeout: pause` when no policy is sent | always send `lifecyclePolicy` |
| Lifetime re-anchor | `updateLifecyclePolicy({timeoutSeconds: 86400})` moves `timeoutAt` to now + 24 h; 172800 → `BadRequest: exceeds the organization's plan maximum (86400)` | keepalive re-anchors to 24 h while the agent works; clamp to 86400 |
| Pause / resume | 2.4 s / 2.7 s; background process, `/dev/shm` and the http server survive; preview hit while paused → 409, SSH → fails, box stays paused (`wakeOnRequest: false`) | idle pause keeps everything |
| Stop / start | start 1.7 s; disk kept, `/dev/shm` gone | `stop` = disk only |
| `captureImage` live | works without a stop, 54 s to ready, stored in the box's city (`us-east-iad-2`) | checkpoints capture live; no stop/start |
| Boot captured image smaller | 1 cpu / 2 GiB / 10 GiB boots; disk marker present; sudo ok | checkpoints boot at any size |
| Region `eu` | `ConflictError: region 'eu' is unavailable` | `eu` is not offered to the org; `--location eu` fails with a clear message |
| Memory snapshot | `ForbiddenError: missing write:snapshots / read:snapshots` | not used (as planned) |
| Disk volume | `FeatureNotEnabledError: disk_volumes` | no volumes (as planned) |
| Managed bucket volume | a write in one box is visible in another within 15 s | possible future credential store; not used (blocks nothing today) |
| `buildFromContext` of `Dockerfile.box` | 135 s, ready | fallback when GHCR lacks the tag |
| `buildFromContext` `FROM <GHCR ref>` + one `RUN` | 44 s, ready | **seed and agent layers are built, not booted**: tier 2 is a generated Dockerfile, no boot + capture |
| Region multipliers (REST) | 401 | bench keeps a hard-coded multiplier table |
| Errors | v2 classes carry `code` (`NOT_FOUND`, `BAD_REQUEST`) and `statusCode`; names seen: `NotFoundError`, `ConflictError`, `ForbiddenError`, `BadRequestError`, `FeatureNotEnabledError` | retry/classify by `statusCode` / `code` |

## Target shape (v2 box)
- **Create:** `daytona.v2.create(imageId, { region, persistent: true, user: 'vscode', name, labels, env, resources: {cpu, memory, disk}, lifecyclePolicy })`.
  - `persistent: true` is required: without it there is no stop, pause or resume.
  - `user: 'vscode'` makes SSH and exec land as vscode, which drops the root→vscode `sudo` wrapper (confirmed in Phase 0).
  - Resources are set at create time. On v0 they were baked into the snapshot, so the size leaves the bake cache key (confirmed in Phase 0).
- **Lifecycle policy:**
  - `timeoutSeconds` = 86400 (the plan maximum; 172800 is refused), with `onTimeout: 'pause'`. The default lifetime is **300 s** (measured), so it is always set.
  - `idleExpirySeconds` as a backstop, with `onIdleTimeout: 'pause'`.
  - `wakeOnRequest: true` (changed after review: the idle backstop can pause a box under a working agent while the hub is away, and the hub's next poll must resume it; the host stops a box's poller before it pauses it, so a box the host paused stays paused).
- **Pause / resume** = `sandbox.pause()` / `resume()`, which keep memory. **Stop / start** keep the disk only.
  - `pauseKeepsProcesses: true` for every v2 box.
  - Host-driven idle pause comes back for all Daytona boxes: `box.daytonaTimeoutMs`, default 25 min.
  - The PR #746 container branch is deleted.
- **No credential volumes.** A Linux sandbox with a volume attached **cannot pause**, and disk volumes are a private copy merged back later.
  - Credentials are uploaded at create time, as the existing VM path already does (`cloudVolumesUsable` = false).
  - The relay's credential fan-out keeps them fresh.
- **Record:** `cloud.daytonaPlatform: 'v2'` on every new box.
  - A Daytona record without the field is a v0 box. Every op on it is refused with: "created on Daytona v0, which agentbox no longer drives; delete it at app.daytona.io, then remove the local record with `agentbox destroy <name> --force`." Implement the force/local-only path if `destroy` lacks one.
  - `sandboxClass` is no longer written.

## 1. v0 → v2 call map (every call the backend makes today)
| v0 call (file) | Use | v2 form / what we do |
|---|---|---|
| `new Daytona({target})`, per-region client cache (backend.ts:204) | client | one `new Daytona()`, use `.v2`; region per call. Drop the client `Map` |
| env `DAYTONA_API_URL`, `DAYTONA_TARGET` (env-loader.ts) | config | dropped: SDK 2 targets Daytona Cloud only. Warn once if set; `DAYTONA_TARGET` → `box.daytonaRegion` |
| `DAYTONA_JWT_TOKEN` + `DAYTONA_ORGANIZATION_ID` login (credentials.ts) | auth | keep only if Phase 0 shows v2 accepts it, else API-key-only login |
| `client.list()` async iterator: probe (credentials.ts:199), list (backend.ts:696) | auth probe, list | `v2.list({limit:1})` for the probe; `v2.search({labels:{'agentbox.name':…}})` or paged `v2.list({cursor})` for list (search is eventually consistent; list is not filtered) |
| `client.get(id)` | handle | `v2.get(id)` (ID only, no name) |
| `SandboxState.*` map (backend.ts:241) | state | v2 states: queued/creating/starting/started → running; stopping/stopped → stopped; pausing/paused → paused; destroying/destroyed/error/unknown → missing |
| `client.create({snapshot \| image, resources, envVars, volumes, labels, autoStopInterval})` | create | `v2.create(imageId, {region, persistent, user, resources, env, labels, name, lifecyclePolicy})`, no volumes |
| `Image.fromDockerfile` on create (backend.ts:302) | create without a base | removed: create requires a baked image |
| `client.snapshot.get(name)` (stale-pin, image resolve, base-exists) | base lookup | `v2.images.get(id)` (by ID; name lookup via `images.list({name})`) |
| `client.volume.get(name,true)` + poll (ensureVolume) | credentials volume | none: removed (see 4) |
| `sb.start()` / `sb.stop()` | start, stop | `sb.start({timeoutSeconds})` / `sb.stop({timeoutSeconds})` |
| `sb.pause()` (VM), `sb.stop()+sb.archive()` (container) | pause | `sb.pause()` only; archive has no v2 equivalent |
| `sb.start()` on resume | resume | `sb.resume()` |
| `sb.refreshActivity()` (renewTimeout) | keepalive | `sb.resetIdleTimer()` + `sb.updateLifecyclePolicy({timeoutSeconds})` to re-anchor the lifetime while an agent works |
| `sb.stop(60); sb.delete(60)` | destroy | `v2.delete(id, {timeoutSeconds: 60})`; handle `RequestTimeoutError` (v2 delete always waits) |
| `sb.process.executeCommand(cmd,cwd,env)` | exec | `sb.process.run(cmd, {cwd, env, executionTimeoutSeconds})` (a string, not an array); stdout and stderr now come back separately; check `reason` |
| `buildDaytonaExec` sudo wrapper | exec as vscode | dropped if `user:'vscode'` holds; root work via `sudo -n` |
| `sb.fs.uploadFile(local, remote)` + `chown` | upload | `sb.fs.uploadFile(local, remote)` (absolute paths only); `chown` only if the user ≠ vscode |
| `sb.fs.downloadFile(remote, local)` | download | same; create the local parent dir first |
| `sb.fs.listFiles(dir)` | listFiles | `sb.fs.list(dir)` → `.items` |
| `sb.getPreviewLink(port)` → `{url, token}` | bridge + service URLs | `sb.ports.previewLink(port)` (exposes the port if needed) |
| `sb.getSignedPreviewUrl(port, ttl)` | browser URLs | `sb.ports.signedPreviewLink(port, {expiresInSeconds})`, max 7 days |
| `sb.createSshAccess(60)`, `ssh <token>@ssh.app.daytona.io` | attach | `sb.createAccessToken({operations:['ssh'], ports:[], ttlSeconds})`, then `ssh -p 2222 '<id>#<token>'@<sshGatewayHost>` (host from a fresh `v2.get`) |
| `sb.revokeSshAccess(token)` | attach cleanup | none listed: rely on a short TTL unless Phase 0 finds a token revoke |
| `sb.stop(); sb._experimental_createSnapshot(name); wait; sb.start()` | checkpoint | `sb.captureImage({name})` + `v2.images.get(id, {wait:'ready'})` (see 5) |
| `client.snapshot.get/delete` (deleteSnapshot, reap, cleanup) | checkpoint/base removal | `v2.images.delete(imageId)` |
| `snapshot.regionIds` (placement) | placement check | image region (Phase 0); with `earth` this is "image ready" |
| `Image.fromDockerfile().dockerfileCommands()` + `snapshot.create` (prepare.ts) | container bake | removed: one bake path (see 3) |
| `snapshot.create({image: ghcrRef, sandboxClass: LINUX_VM, regionId})` (prepare-vm.ts:512) | VM base tier 1 | `v2.images.pull(ghcrRef, {name, region})`; fall back to `v2.images.buildFromContext(ctxDir, {dockerfile, name, region})` when the GHCR tag is missing (local Dockerfile change) |
| `client.create({snapshot})` + `stop` + `_experimental_createSnapshot` (prepare-vm tier 2 / variants) | seed + variant bake | `v2.create(imageId, …)` → seed/install → `captureImage({name})` → wait ready → delete |
| `client.snapshot.list()`, `client.volume.list()` (status.ts) | prepare --status, doctor | `v2.images.list()`; volume listing removed |
| error classes (retry.ts) | retry | root v2 error classes; also retry `OVERLOADED` / `RATE_LIMITED` with `retry_after_seconds`; never retry `LIMIT_EXCEEDED` |

## 2. Lifecycle semantics on v2
- **create:** see Target shape. The bridge preview link and SSH host are resolved after create.
- **pause:** a memory snapshot of the VM. Processes, dev servers, tmux and the agent survive. Host-driven after `box.daytonaTimeoutMs` idle, as on hetzner/e2b today. The poller is stopped first.
- **resume:** `resume()`. The preview URL is stable across stop/start (docs), but `reEnsureCloudBox` still re-mints links (cheap, safe).
- **stop:** clean shutdown, disk kept, processes lost. Used only on explicit `agentbox stop`.
- **idle stop:** none on our side. An idle box is paused, which keeps memory. Daytona's own `onIdleTimeout: 'pause'` is the backstop if the hub is down. The poller's authenticated preview traffic counts as activity, as it did on v0.
- **lifetime cap:** Starter caps a session at 24 h, Team at 48 h. `timeoutSeconds` counts from each start/resume, and an update re-anchors it "from now".
  - The keepalive re-anchors it while the agent works. Phase 0 checks whether the plan cap still forces a pause.
  - If it does, the box pauses at the cap and resumes on the next use, with memory kept.
- **destroy:** `v2.delete`.

## 3. Bake (`agentbox prepare --provider daytona`)
**One path, one build** (changed by Phase 0: a `FROM <GHCR ref>` build works, so nothing is booted).
- **Generated Dockerfile** in a staged context:
  - first line `FROM ghcr.io/madarco/agentbox/box:sha-<dockerSha16>` when that tag is published (`ghcrTagExists`, `computeDockerBaseSha`, `box.daytonaVmBaseImage` override), otherwise the full `Dockerfile.box` with its docker context (local Dockerfile change, ~135 s);
  - then the seed commands (`buildDaytonaSeedCommands`: agent static tarballs, skills, the Daytona `CLAUDE.md`) and, for `--agents` variants, `buildDaytonaAgentCommands`, with the seed files copied into the context.
- **Build:** `v2.images.buildFromContext(ctxDir, { dockerfile, name: agentbox-<base|agents>-<sha12>-<nonce>, region: DAYTONA_IMAGE_REGION })`, then `images.get(id, {wait: 'ready'})`. Names are never reused; the replaced image is reaped.
- **Deleted:** `prepare-vm.ts` (VM boot + cold snapshot, setuid repair, ENV restore), `Image.fromDockerfile`, `snapshot.create`.
- **DinD:** `DAYTONA_DOCKER_START=off` in the create env, our `agentbox-dockerd-start` via `launchDockerd: true` (Phase 0: `auto` leaves the socket unusable for vscode).
- **Prepared state:** `~/.agentbox/daytona-prepared.json` goes to schema 3; `imageRef` holds the v2 image id. A schema ≤ 2 file reads as "not prepared" (re-bake). Size leaves the cache key (resources apply at create).
- **Config:**
  - `box.daytonaClass` removed (ignored if present).
  - `resolveDaytonaRegion` = `box.daytonaRegion || 'earth'` for boxes. `DAYTONA_IMAGE_REGION = 'us-east'` for bakes, unless `box.daytonaRegion` names a city-level region, which is then used for both.
  - `box.daytonaVmBaseImage` stays as the GHCR override.
- **Placement check:** "the base image is ready" plus a clear message for a region Daytona reports unavailable (Phase 0: `eu`).
- **Cost:** region multiplier (earth 1.0x, ash-1 measured 2.0x) times CPU per core-hour at the old per-vCPU rate, RAM $0.0162/GiB-h, persistent disk $0.000108/GiB-h. The multipliers API is 401 for our key, so the bench keeps a table.

## 4. Attach, exec, bridge, credentials
- **Attach:**
  - `attachArgv` mints an SSH access token (TTL 60 min) and returns `ssh -p 2222 -o StrictHostKeyChecking=accept-new '<id>#<token>'@<host>`.
  - `-tt` PTY works on exec sessions (measured), so `attachExecLacksTty` becomes false. The base64-script + `initialInput` workaround and `attachRunAs` are dropped.
  - Remote forwarding `-R` is not supported (unused today).
- **Exec / files:** stay on the SDK (`process.run`, `fs.*`) as now. Moving exec to an SSH ControlMaster (the hetzner model) is noted as a follow-up, not in scope.
- **Bridge** (Phase 0: the preview token expires one hour after minting and changes on resume):
  - `previewUrl(8788)` → `ports.previewLink(8788)` → `{url, token}`. `CloudBoxPoller` keeps sending `x-daytona-preview-token` + Bearer bridge token, so no poller code change is expected.
  - The relay re-mints it: the poller asks the provider for a fresh `{url, token}` when a poll gets 401 and before `expiresAt`, and `reEnsureCloudBox` re-mints after resume (a `recoverPreviewUrl`-style hook; the record keeps `relayPreviewExpiresAt`).
- **Credential volumes:** removed on v2 (they block pause), which removes `ensureVolume`, `toDaytonaVolumeMount`, the `agentbox-credentials` volume use for Daytona, `agentbox daytona resync`, and the status volume listing. Credentials:
  - are uploaded at create (the path VM boxes already take)
  - are refreshed by the relay fan-out
  - hot-switch accounts through the box-local file (the cloud branch of hot-switch)

## 5. Checkpoints
- **`agentbox checkpoint` = `captureImage`** (filesystem only), live (Phase 0: no stop needed, ~54 s). The manifest stores the image id, and delete = `images.delete`.
- **Why not the memory snapshot:**
  - A restored box would resume the old box's ctl/relay with the old box id, bridge token and env.
  - It keeps the source's resources (no resize).
  - It is project- and region-scoped, and it needs `read:snapshots`, which our key lacks (403).
  - Memory snapshots are recorded as a future "fork a running box" feature (`sb.fork` / `createFromSnapshot`).
- **`box.defaultCheckpointDaytona`:** keeps meaning "create new boxes from this image". Existing v0 checkpoint manifests are invalid and are reported as such by `checkpoint ls`.

## 6. Existing v0 boxes and bases (hard cut-over)
- No `daytona.v0` code.
- Before release: destroy lab-116/lab-117 on v0 (owner's host), and delete v0 `agentbox-*` snapshots and the `agentbox-credentials` volume (the v2 images copied from them are unused; delete those too).
- **At runtime:**
  - A record without `daytonaPlatform: 'v2'` is refused with the delete-and-forget message.
  - Prepared state v0 → re-bake.
  - v0 checkpoint manifests are shown as stale.
- CHANGELOG calls it a breaking change for Daytona users.

## 7. Docs, skill, bench, Node
- **Node:** SDK 2 needs Node ≥ 22.15. Bump `engines` in the root, `apps/cli` and `apps/hub` `package.json` files, plus `MIN_NODE` in `apps/cli/bin/node-check.js` and `doctor-checks.ts`.
  - Check the Node version that the hetzner control-box image and the box image install.
- **Docs:** `docs/cloud-providers.md` gets a rewritten Daytona section: no class table, v2 lifecycle, the idle-stop table row (daytona: host-driven pause, 25 min, keeps processes), and the region/pricing notes. Also update:
  - `docs/cloud-create-flow.md`, `docs/architecture.md`, CLAUDE.md (the Daytona bullet: no credential volumes, VM, SSH gateway)
  - public `apps/web/content/docs/(providers)/daytona.mdx`, `configuration.mdx` (drop `box.daytonaClass`, region default), `checkpoints-and-pausing.mdx`, `docker-in-docker.mdx`
  - the matching `agentbox-info` skill pages (`daytona.md`, `configuration.md`, `checkpoints-and-pausing.md`, `docker-in-docker.md`, `cli.md` for `daytona resync` removal), then `node scripts/check-plugin-skill-sync.mjs --fix`
  - copy through `/agentbox-copywriting`
- **Bench:**
  - Keep the Daytona lab cell, with `location: 'earth'` (or unset) in `bench-lab-matrix.ts`.
  - In `packages/usage-view/src/bench-prices.ts`, the price is `(cores × core-rate + GiB × 0.0162 + diskGiB × 0.000108) × multiplier`, where the core rate and whether `resources.cpu` counts cores or vCPUs come from Phase 0.
  - Update the bench-catalog size limits (64 cores / 128 GiB on Starter) and locations (`earth`, `us`, `eu`).
- **Tray / plugin / hub payload:** grep for `sandboxClass` / `daytonaClass` use in the hub Box payload, the tray and the status plugin, and drop it.

## 8. Phases (one session each)
**Phase 0: live PoC (owner's host; this box has no Daytona credentials). Done 2026-12-14, see Phase 0 findings.**
- **Setup:** a throwaway script `packages/sandbox-daytona/scripts/v2-poc.mjs` that is not shipped. It writes a findings table into the plan doc.
- **Measures:**
  1. Can `images.pull` of our GHCR `Dockerfile.box` image be used with `user:'vscode'` to boot? Check that SSH and exec land as vscode, that `sudo -n` works (setuid kept?), and that the image ENV is present.
  2. DinD: with `DAYTONA_DOCKER_START=off`, does `agentbox-dockerd-start` bring dockerd up and run `docker run hello-world` plus a non-root container? Also try `auto` and the `/var/lib/docker` state.
  3. Does `buildFromContext` work with our context, and how long does it take? Does `captureImage` work live or only after a stop, and how long does it take? Does a captured image boot with different `resources`?
  4. Preview: `ports.previewLink(8788)` polled from the hub every 250 ms for an hour. Does the token expire? Does the polling keep `resetIdleTimer`/idle from firing? Is the URL stable across pause/resume?
  5. Is pause refused with a volume attached (confirm the doc claim)? Is a bucket volume visible live across two sandboxes? This records why volumes are dropped.
  6. Memory snapshot: `createSnapshot` → `createFromSnapshot` restore. Find the permission needed for `read:snapshots` and fix the key's permissions in the dashboard. This is for the record only, not used.
  7. Lifecycle: does a 300 s default lifetime apply when it is unset? Does `updateLifecyclePolicy({timeoutSeconds})` re-anchor past 24 h on Starter? Does `wakeOnRequest:false` keep a paused box paused under SSH and preview hits?
  8. Region: does `region:'earth'` bill 1.0x (read the multiplier / usage)? Where does it land? Can an image baked in `earth` boot in `eu`?
  9. Billing unit of `resources.cpu` (cores vs vCPU). The default disk, and whether `disk` is settable at create.
  10. Does the JWT + org-id login work against v2? The v2 error class names, and the shapes of `OVERLOADED` / `LIMIT_EXCEEDED`.
  11. Is there an access-token revoke call?

**Phase 1: SDK 2 + core backend.**
- `@daytona/sdk@^2` and the Node 22.15 bump.
- `backend.ts`: client, create, start/stop/pause/resume/destroy, state/list, exec/files, retry errors, plus `daytonaPlatform` and the v0 refusal.
- Unit tests updated (`exec-user`, `idle-stop`, `retry`, `provider`).

**Phase 2: bake.**
- The single v2 bake path, prepared state v3, and the config cleanup (`daytonaClass`, region `earth`).
- Placement check, `status.ts`/doctor, and the `base-exists` test.

**Phase 3: attach, bridge, keepalive, credentials.**
- SSH-gateway attach, the preview/bridge token (plus the re-mint if needed), and keepalive re-anchor/`resetIdleTimer`.
- Removal of volumes and `daytona resync`, with credentials at create.

**Phase 4: checkpoints.**
- `captureImage` create/delete, `box.defaultCheckpointDaytona`, and the stale v0 manifest handling.

**Phase 5: docs, bench, cut-over.**
- Docs, skill pages, bench prices and cells, and CHANGELOG.
- Run the e2e Daytona scenarios (`pnpm e2e` provider daytona).
- Destroy the v0 leftovers on the owner's host.

## Critical files
`packages/sandbox-daytona/src/{backend,prepare,prepare-vm,placement-check,prepared-state,credentials,env-loader,status,retry,snapshot-wait,base-exists,checkpoint,cli}.ts`, `packages/config/src/{daytona,types,location}.ts`, `packages/sandbox-cloud/src/{cloud-provider.ts,sync/agent-credentials.ts}`, `packages/relay/src/{cloud-keepalive,cloud-poller}.ts`, `packages/usage-view/src/{bench-prices,bench-catalog}.ts`, `apps/hub/app/(benchmarks)/lib/bench-lab-matrix.ts`, `apps/cli/bin/node-check.js`, `apps/cli/src/lib/doctor-checks.ts`, the `package.json` engines fields.

## Verification (per phase)
- `pnpm --filter @agentbox/sandbox-daytona test` (vitest `--maxWorkers=1`), `pnpm lint`, typecheck, one build at a time.
- Live, on the owner's host:
  - `agentbox prepare --provider daytona`, then `agentbox create --provider daytona -y -n v2smoke &` with `tail -f ~/.agentbox/logs/create.log`
  - `agentbox claude` attach, and run a dev server + `docker run` inside
  - `agentbox pause` / `resume`: the dev server is still up
  - idle 25 min → paused
  - `checkpoint create` → create from it
  - `destroy`
  - hub bridge actions (git push) through the poller
- Release: the `pnpm e2e` Daytona scenarios.
