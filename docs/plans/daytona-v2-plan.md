# Daytona v2 plan

> Status: plan, not started. Phase 0 (live PoC on the owner's host) gates the rest. Written 2026-12-14.

## Context
On Daytona v0 our org lost linux-vm access, so boxes run as `container` sandboxes. On those, pause is stop + archive,
which kills dev servers and the agent. PR #746 therefore stopped idle-stopping them, and they bill while idle.
Daytona v2 (app.daytona.com, API api.daytona.com, SDK `@daytona/sdk@2`) runs every Linux sandbox as a Firecracker VM.
A persistent sandbox gets a real pause that keeps memory: measured at 3.9 s to pause, 2.7 s to resume, and processes survived.
The same account, org, API key and billing carry over. Sandboxes, volumes and secrets stay on v0.

**Decisions (owner, 2026-12-14):**
- **Hard cut-over.** The release that ships this drives v2 only. A record of a v0 box is refused with a clear message, and no `daytona.v0` code path is kept.
- **Default region `earth`** (1.0x). The base is baked there, and boxes are created there.

## Target shape (v2 box)
- **Create:** `daytona.v2.create(imageId, { region, persistent: true, user: 'vscode', name, labels, env, resources: {cpu, memory, disk}, lifecyclePolicy })`.
  - `persistent: true` is required: without it there is no stop, pause or resume.
  - `user: 'vscode'` makes SSH and exec land as vscode, which drops the root→vscode `sudo` wrapper (to confirm in Phase 0).
  - Resources are set at create time. On v0 they were baked into the snapshot, so the size leaves the bake cache key (to confirm in Phase 0).
- **Lifecycle policy:**
  - `timeoutSeconds` = the plan maximum (86400 on Starter), with `onTimeout: 'pause'`. The default lifetime is the project default, otherwise **300 s**, so it must be set explicitly.
  - `idleExpirySeconds` as a backstop, with `onIdleTimeout: 'pause'`.
  - `wakeOnRequest: false`, so a stray poll can't wake a paused box and bill it. Revisit after Phase 0.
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
**One path.** `prepare-vm.ts` becomes the bake, and the container branch of `prepare.ts` is deleted.
- **Tier 1, base image:**
  - Pull the published GHCR `Dockerfile.box` image by fingerprint. `ghcrTagExists`/`computeDockerBaseSha` stay.
  - Otherwise, use `images.buildFromContext` on the staged runtime docker context.
  - Name it `agentbox-vmbase-<sha12>` and reuse it when it is ready.
- **Tier 2, seeded base / agent variants:**
  - Boot tier 1, seed agent static and skills (`seedAgentStaticIntoCloudBox`), install agents for `--agents` variants.
  - Then `captureImage`, name it `agentbox-<base|agents>-<sha12>-<nonce>` (never reuse names), and reap the old one.
- **Workarounds to drop:** v0 workarounds are dropped where Phase 0 shows they are not needed:
  - sudo setuid repair
  - image ENV restore into `/etc/profile.d`
  - root exec
- **DinD:** `Dockerfile.box` ships `/usr/bin/dockerd`, so v2's `auto` start mode would start it as root before our entrypoint.
  - Plan: set `DAYTONA_DOCKER_START=off` in create env and keep `launchDockerd: true` (the shared `agentbox-dockerd-start`, which picks the storage driver), matching vercel/e2b.
  - Switch to Daytona's `auto` only if Phase 0 shows ours fails.
  - The image must ship an empty `/var/lib/docker`.
- **Prepared state:** `~/.agentbox/daytona-prepared.json` goes to schema 3 with `extras.platform: 'v2'`.
  - v0 entries (schema ≤ 2) read as "not prepared", so the next create says to re-bake.
  - `extras.size` leaves the cache key if resources apply at create.
  - `box.imageDaytona` holding a v0 snapshot name fails `images.get` with a re-bake message.
- **Config:**
  - `box.daytonaClass`: removed. Reading it is ignored, with a one-time deprecation warning.
  - `resolveDaytonaClass`, `DAYTONA_VM_REGION` and class-dependent branches (`pauseKeepsProcesses`, `attachRunAs`, `cloudVolumesUsable`, `daytonaIdleStopMs`) are deleted.
  - `box.daytonaVmBaseImage` stays (the GHCR override).
  - `resolveDaytonaRegion` = `box.daytonaRegion || 'earth'`. `--location us|eu` maps to v2 `us` / `eu`.
- **Placement check:** reduced to "the base image is ready and usable from the requested region", plus a clear error for an unknown region. Bakes and boxes default to `earth`; Phase 0 confirms a base baked in `earth` boots wherever the box lands.
- **Cost:** the region multiplier applies (earth 1.0x, ash-1 measured 2.0x), with CPU per core-hour at the old per-vCPU rate, RAM at $0.0162/GiB-h, and persistent disk at $0.000108/GiB-h.

## 4. Attach, exec, bridge, credentials
- **Attach:**
  - `attachArgv` mints an SSH access token (TTL 60 min) and returns `ssh -p 2222 -o StrictHostKeyChecking=accept-new '<id>#<token>'@<host>`.
  - `-tt` PTY works on exec sessions (measured), so `attachExecLacksTty` becomes false. The base64-script + `initialInput` workaround and `attachRunAs` are dropped.
  - Remote forwarding `-R` is not supported (unused today).
- **Exec / files:** stay on the SDK (`process.run`, `fs.*`) as now. Moving exec to an SSH ControlMaster (the hetzner model) is noted as a follow-up, not in scope.
- **Bridge:**
  - `previewUrl(8788)` → `ports.previewLink(8788)` → `{url, token}`. `CloudBoxPoller` keeps sending `x-daytona-preview-token` + Bearer bridge token, so no poller code change is expected.
  - Phase 0 checks whether the preview token expires. If it does, the fallback is a preview-only access token (`operations: []`, `ports: [8788]`, TTL ≤ 86400), re-minted by the relay before expiry (a `recoverPreviewUrl`-style hook).
- **Credential volumes:** removed on v2 (they block pause), which removes `ensureVolume`, `toDaytonaVolumeMount`, the `agentbox-credentials` volume use for Daytona, `agentbox daytona resync`, and the status volume listing. Credentials:
  - are uploaded at create (the path VM boxes already take)
  - are refreshed by the relay fan-out
  - hot-switch accounts through the box-local file (the cloud branch of hot-switch)

## 5. Checkpoints
- **`agentbox checkpoint` = `captureImage`** (filesystem only). The manifest stores the image id, and delete = `images.delete`. Phase 0 checks whether capture needs a stop. If it does, keep today's stop → capture → start; if not, capture live.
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
**Phase 0: live PoC (owner's host; this box has no Daytona credentials).**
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
