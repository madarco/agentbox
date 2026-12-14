# Sync architecture

How AgentBox moves state between the host and a box — across Docker and the cloud
backends (Daytona, E2B, Vercel, Hetzner) — and how provider-specific behaviour is
expressed **without** a per-provider copy of the logic.

This is the steady-state reference: the shape the sync layer has, not the
sequence it was built in.

---

## Thesis: separate the *what* from the *how*

The **what** — "seed the env files", "resync the workspace box-wins", "extract the
claude login" — is provider-neutral logic that lives **once**, as plain functions
in `@agentbox/sandbox-core`.

The **how** — `docker exec` vs an SSH exec vs a Daytona SDK upload — is a
**mechanism object injected into** those functions: a `SyncTransport`, a
`WorkspaceResyncPorts`, a `CloudBackend`.

A provider therefore never re-implements a concern. It supplies a mechanism (or a
capability flag, or a small override), and the shared concern runs on top. This is
composition, not class inheritance — see [The four override mechanisms](#the-four-override-mechanisms).

**Two goals, held together — reuse is only half of it:**
1. **Reuse** — the *what* lives once, so a fix to the workspace resync is a fix for
   every provider.
2. **Co-location / auditability** — you can open *one* file and see *every* sync
   activity a provider performs, and line up *one* activity (e.g. workspace resync)
   across *all* providers as peer methods.

Reuse is served by concerns-as-functions (below); co-location is served by the
[`ProviderSync` facade](#co-location-the-providersync-facade), a per-provider surface
that *names* each op. The two are complementary — the facade methods are thin
delegations to the shared concerns — so neither goal is traded for the other.

---

## The layering

```
┌─ Tier 1: CONTRACTS ─ @agentbox/core / src/sync/ ────────────────────────────┐
│  transport.ts   SyncTransport + TransportCaps + PushOptions                 │
│  workspace.ts   WorkspaceResyncPorts + ResyncWorktree + RepoResyncResult    │
│  reconciler.ts  ConflictPolicy + ConflictVerdict + Reconciler               │
│  types.ts       SyncTopology | SyncDirection | SyncConcern                  │
│  agent-kind.ts  claude/codex/opencode name normalization                    │
│  (also core/src/provider.ts: Provider · cloud-backend.ts: CloudBackend)     │
└─────────────────────────────────────────────────────────────────────────────┘
                 ▲ pure interfaces + data types, no fs/exec
┌─ Tier 2: IMPL + CONCERNS ─ @agentbox/sandbox-core / src/sync/ ──────────────┐
│  registry.ts            AGENT_SYNC_SPECS  (per-tool data: paths/creds/caps) │
│  context.ts             SyncContext  (box name/id, host+box paths, onLog)   │
│  recording-transport.ts RecordingSyncTransport  (the golden-test double)    │
│  concerns/                                                                  │
│    env.ts         pushEnvFiles                                              │
│    files.ts       planCarryEntry            (host→box carry decisions)      │
│    skills.ts      seedAgentsVolume          (~/.agents)                     │
│    credentials.ts extractCredentials + isRealAgentCredential + guards       │
│    dynamic.ts     workflows/memory manifest sync                            │
│    git.ts         classifyUntrackedOverlay + resyncWorkspace                │
└─────────────────────────────────────────────────────────────────────────────┘
                 ▲ functions of (ctx, transport|ports, spec) — provider-neutral
┌─ Tier 3: PROVIDERS + TRANSPORTS ────────────────────────────────────────────┐
│  @agentbox/sandbox-docker                @agentbox/sandbox-cloud            │
│    dockerProvider : Provider             createCloudProvider(backend)       │
│    DockerSyncTransport                     : Provider  (cloud default)      │
│    makeDockerResyncPorts                   CloudSyncTransport               │
│    .sync = dockerSync                      .sync = makeCloudSync(backend)   │
│                                                                             │
│  provider.sync : ProviderSync   the co-located, auditable per-provider      │
│    surface (one file = every sync op; same method names across providers)   │
│                                                                             │
│  cloud backends (each a thin CloudBackend, reuse createCloudProvider):      │
│    sandbox-daytona · sandbox-e2b · sandbox-vercel · sandbox-hetzner         │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Dependency direction (no cycles):** `core` ← `sandbox-core` ← {`sandbox-docker`,
`sandbox-cloud`} ← {`sandbox-daytona`, `sandbox-e2b`, `sandbox-vercel`,
`sandbox-hetzner`}. `sandbox-core` never imports a provider. (`sandbox-cloud` still
imports a few host-stage/helper functions from `sandbox-docker`; that residual
coupling is being closed concern-by-concern as each moves into `sandbox-core`.)

---

## The seams (Tier 1 contracts)

### `Provider` — the top-level box abstraction
`core/src/provider.ts`. The CLI resolves a `Provider` from a box's `provider`
discriminator and calls it; it never talks to a backend directly. Two families:
`dockerProvider` (bespoke) and `createCloudProvider(backend)` (the shared cloud
scaffolding). Sync-relevant members are **optional** and feature-detected:

| Member | Who implements | Notes |
|---|---|---|
| `create(req)` | all | the imperative seed sequence (→ Phase 7 driver) |
| `resyncWorkspace?(box)` | docker (cloud: gap) | session-start workspace resync |
| `syncTransport?(box)` | as concerns migrate | builds the byte-mover for post-create ops |
| `extractAgentCredentials?(box)` | cloud only | box→host login capture on checkpoint |
| `checkpoint?`, `prepare?`, `repairReachability?` | varies | optional capabilities |

### `SyncTransport` — the byte-mover
`core/src/sync/transport.ts`. The single mechanism seam a concern drives for
host↔box moves. Implementations: `DockerSyncTransport` (docker CLI, in two
modes — see below), `CloudSyncTransport` (wraps any `CloudBackend`),
`RecordingSyncTransport` (tests).

**Docker has two modes over one body.** Container mode reaches a RUNNING box with
`docker exec`/`docker cp`. Volume mode runs a throwaway helper with a config
volume bind-mounted **at its box path**, so the box need not exist — which is
what `agentbox download <agent>` needs, and why each agent used to hand-roll its
own `docker run -v` block instead of using the transport at all. Mounting at the
box path is the load-bearing part: a caller passes box-absolute paths and neither
mode rewrites them, so one implementation serves both. Take that path from the
registry (`staticPaths[0].boxDir`), never a literal.

The two differ in exactly two places, both learned by round-tripping a real
volume: volume mode extracts tar as ROOT and chowns after (a helper's volume dirs
are root-owned, so a `--user 1000` extract fails), and host-side tar packs set
`COPYFILE_DISABLE=1` or macOS ships an AppleDouble `._` sidecar per entry into
the box.

```
caps: TransportCaps
exec(cmd, {user,cwd,env,noRetry})         host→box:  applyTarball · pushTree · pushFile
readText(boxPath) → string | null         box→host:  pullTree · pullFile
ensureVolume?(name)   seedVolumeFromHost?(volume, sources)   ← persistent-volume seam
```

`TransportCaps` is how a concern branches on *class of mechanism* without knowing
the provider:

| cap | docker | daytona/vercel/hetzner/e2b (ephemeral) |
|---|---|---|
| `persistentVolumes` | ✅ | ❌ |
| `helperContainer` (throwaway rsync container) | ✅ | ❌ |
| `ephemeralFs` (creds re-pushed every create) | ❌ | ✅ |

Daytona v0 used a credentials volume (`persistentVolumes`); Daytona v2 boxes have
none, since a v2 box with a volume attached cannot pause.

### `WorkspaceResyncPorts` — the resync mechanism
`core/src/sync/workspace.ts`. The resync needs ops the stateless
`SyncTransport.exec` can't express (host-side git probes; a stdin-streaming box
untracked-probe; a buffered tar-apply), so it has its own ports interface. Docker
supplies `makeDockerResyncPorts`; a cloud default (`makeCloudResyncPorts`) is
planned. The orchestration `resyncWorkspace(worktrees, ports)` is provider-neutral.

### `CloudBackend` — the cloud primitive surface
`core/src/cloud-backend.ts`. A thin per-cloud object of `provision`/`exec`/
`uploadFile`/`downloadFile`/`previewUrl`/… that `createCloudProvider` and
`CloudSyncTransport` compose over. Optional methods (`ensureVolume?`,
`refreshPreviewUrl?`, `repairReachability?`, `signedPreviewUrl?`, `snapshot?`,
`attachArgv?`) + capability fields (`webProxyPort?`) are how one cloud differs from
another. A new cloud is a ~one-file backend, not a new provider.

### `AGENT_SYNC_SPECS` — per-tool data
`sandbox-core/src/sync/registry.ts`. The claude/codex/opencode differences as
**data**, not branches: box/host/cloud credential paths, `realShape` (credential
guard), `staticPaths` (incl. opencode's 3-XDG-dir layout), `forwardedEnvKeys`,
`dockerVolume`, `boxRunEnv()`, resume/teleport/activity caps.

---

## Co-location: the `ProviderSync` facade

Reuse (the concerns) is only half the goal. The other half is **auditability by
co-location**: open one file → see *every* sync activity a provider performs; and
line up *one* activity across *all* providers as peer methods. Concerns-as-functions
give reuse but **scatter** the per-provider view across `create.ts` and a dozen files,
and give no single "resync on every provider" surface.

The **`ProviderSync` facade** closes that gap: a single interface listing every sync
operation, implemented once per provider as a co-located object whose methods are
thin delegations to the shared concerns.

```ts
// core/src/sync/provider-sync.ts — the canonical list of sync operations
export interface ProviderSync {
  // workspace (git working tree)
  seedWorkspace(ctx: SyncContext, plan: WorkspaceSeedPlan): Promise<SeedResult>;
  resyncWorkspace(ctx: SyncContext): Promise<ResyncResult>;
  // workspace overlays (gitignore-bypassing host files)
  seedEnvFiles(ctx: SyncContext, patterns: string[]): Promise<CountResult>;
  applyCarry(ctx: SyncContext, entries: ResolvedCarryEntry[]): Promise<CountResult>;
  // agent state (iterates AGENT_SYNC_SPECS internally)
  seedStaticConfig(ctx: SyncContext): Promise<void>;    // claude/codex/opencode static config
  seedSkills(ctx: SyncContext): Promise<SeedResult>;    // ~/.agents
  seedDynamicConfig(ctx: SyncContext): Promise<void>;   // workflows/memory
  seedCredentials(ctx: SyncContext): Promise<void>;     // host→box logins
  extractCredentials(ctx: SyncContext): Promise<string[]>; // box→host login capture
}

// every Provider exposes ONE handle
interface Provider { /* …lifecycle… */ sync: ProviderSync }
```

One file per provider is then the complete, auditable surface:

```ts
// sandbox-docker/src/sync/docker-sync.ts  ← "everything docker syncs" lives HERE
export const dockerSync: ProviderSync = {
  resyncWorkspace:    (ctx) => resyncWorkspace(ctx.worktrees, makeDockerResyncPorts(ctx.container), ctx.onLog),
  seedEnvFiles:       (ctx, pats) => pushEnvFiles(ctx, dockerTransport(ctx), pats),
  seedSkills:         (ctx) => seedAgentsVolume({ transport: dockerTransport(ctx), /*…*/ }),
  extractCredentials: (ctx) => extractCredentials(dockerTransport(ctx)),
  seedCredentials:    (ctx) => syncClaudeCredentials(/* docker's helper-container mechanism */),
  // …every op, one place, ~3 lines each
};

// sandbox-cloud/src/sync/cloud-sync.ts  ← ONE cloud default, per-backend overridable
export function makeCloudSync(backend: CloudBackend, overrides?: Partial<ProviderSync>): ProviderSync {
  const base: ProviderSync = {
    resyncWorkspace: (ctx) => resyncWorkspace(ctx.worktrees, makeCloudResyncPorts(cloudTransport(ctx))),
    /* …the cloud default for every op… */
  };
  return { ...base, ...overrides };   // a specific cloud overrides one method, same name
}
```

This yields all three properties at once:

| Goal | Delivered by |
|---|---|
| **Reuse** | each method is a one-liner over the shared concern — no logic duplicated |
| **Per-provider audit** | `docker-sync.ts` / `cloud-sync.ts` *is* the complete list of that provider's sync activities |
| **Per-concern cross-provider audit** | `dockerSync.resyncWorkspace` vs `cloudSync.resyncWorkspace` — same method, peers under one interface; the interface itself is the canonical op list |

**How it relates to the rest.** The facade sits *on top of* the concerns and
transports — it doesn't replace them. Concerns stay the reusable, golden-tested
bodies; the transport/ports stay the injected mechanism (next section); the facade
is the co-located surface that *names* each op per provider. A genuinely
provider-specific mechanism (docker's helper-container credential sync, its
`mount --bind` worktree replay) is the *body* of a shared-named method — so
`seedCredentials` still appears on every provider and you compare the bodies side by
side, rather than it hiding as an un-named step inside `create()`.

> **Status: target shape, not yet built.** Today only `resyncWorkspace` and
> `extractAgentCredentials` are surfaced as (scattered) `Provider` methods; the rest
> run imperatively inside `create()`. Consolidating them into `ProviderSync` is the
> spine of the facade — it replaces the earlier "bare data pipeline" framing (a
> pipeline can still iterate over the facade).

---

## The four override mechanisms

Within a `ProviderSync` method (or when building `makeCloudSync`), provider-specific
behaviour is expressed in four composable ways — reach for the cheapest that works:

| # | Mechanism | A provider overrides by… | Example |
|---|---|---|---|
| 1 | **Capability data** | a different flag/value — **no code** | `webProxyPort` (vercel 8080 vs 80); `TransportCaps.ephemeralFs` picks marker-gated-volume vs push-every-create credential seed |
| 2 | **Optional interface method** | implementing it; the default scaffolding feature-detects & degrades | `CloudBackend.ensureVolume?` (`typeof … === 'function'`); `CloudBackend.repairReachability?` (Hetzner only); `Provider.extractAgentCredentials?` (cloud only) |
| 3 | **Injected transport / ports** | supplying a different mechanism object | docker `makeDockerResyncPorts` vs a cloud ports impl; one `CloudSyncTransport` serves all four clouds |
| 4 | **Documented carve-out** | a small `if (caps.x)` / `if (name==='vercel')` for a genuine one-off | the `wantsRoot` vercel/e2b carry branch; the Vercel `$(...)` combined-command hang |

**"Cloud default + override one method"** is mechanism #3 done with object spread —
no subclassing:

```ts
// one cloud default, works for every cloud via CloudSyncTransport
export function makeCloudResyncPorts(
  t: SyncTransport,
  overrides?: Partial<WorkspaceResyncPorts>,
): WorkspaceResyncPorts {
  const base: WorkspaceResyncPorts = { /* box ops via t.exec / t.applyTarball; host-git shared */ };
  return { ...base, ...overrides };
}

// a cloud that needs a different probe overrides exactly that one method:
makeCloudResyncPorts(transport, { probeUntrackedTokens: hetznerProbe });
```

### Why composition, not a class hierarchy
- **Testability** — every concern golden-tests against `RecordingSyncTransport` /
  a fake ports by recording the injected calls. A protected-method override on a
  base class isn't recordable that way; you'd lose the parity nets.
- **One concern serves N providers** — `resyncWorkspace` serves docker + (soon)
  four clouds with zero subclasses. Inheritance pushes toward one subclass per
  provider even when most are identical.
- **No fragile base class** — a base change silently alters every subclass;
  `{...base, ...overrides}` keeps each override explicit and local, and caps/spec
  overrides need no code at all.
- **Consistency** — `Provider`, `CloudBackend`, and `SyncTransport` are already
  optional-method + feature-detect interfaces; a class tree would be a fifth,
  divergent pattern.

---

## Concern map

Each concern is a function of `(ctx/plan, transport|ports, spec)`. The
provider-varying part is only the injected mechanism.

| Concern | Neutral logic (`sandbox-core`) | Mechanism | Docker | Cloud |
|---|---|---|---|---|
| **env** | `pushEnvFiles` (host `find`+`tar` pack) | `transport.applyTarball` | DockerSyncTransport | CloudSyncTransport |
| **files (carry)** | `planCarryEntry` (host→box decisions) | per-provider apply (kept byte-identical) | streamTarPipe + `exec --user 0:0` | staged-tar + one combined bash cmd |
| **skills** | `seedAgentsVolume` (`~/.agents`) | `transport.seedVolumeFromHost` | rsync helper container | baked into snapshot (n/a) |
| **credentials** | `extractCredentials`, `isRealAgentCredential`, expiry/backup guards | `transport.readText` (extract) | helper-container sync (separate) | `seedCredentialsOne` + caps |
| **dynamic** | workflows/memory manifest (`buildHostSyncManifest`, `computeSyncDelta`) | exec/upload | `~/.claude` volume rsync | staged tarball |
| **git (resync)** | `classifyUntrackedOverlay`, `resyncWorkspace` | `WorkspaceResyncPorts` | `makeDockerResyncPorts` | `resyncCloudWorkspace` |
| **workspace pull** (`download`, `clone` export) | `buildWorkspaceListScript` (selection) + `rsyncPullToHost` (stage 2) | stage 1 only | `refreshExport` over the `/host-export` bind | `stageBoxWorkspace` (one tar hop over `BoxFilePorts`) |
| **workspace overlay** (`sync`, non-git) | `overlayHostDirIntoBox` (reuses `classifyUntrackedOverlay`) | `WorkspaceOverlayPorts` | `providerBoxFilePorts` | `providerBoxFilePorts` |

### Topology (a third axis)
`SyncTopology = 'docker' | 'cloud' | 'control-plane'`. The **control-plane** path
(`CreateBoxRequest.inBoxClone`) is a cloud box whose git flows via a hosted relay:
it skips host-side workspace seeding and clones in-box at bootstrap. Seed/resync
code branches on the presence of `inBoxClone` and must leave that path untouched.

---

## Deliberate non-unifications

Not everything should collapse to one shape. Where a mechanism is intrinsically
provider-specific **and** has no polymorphic caller, forcing it behind a seam is
speculative risk. Current calls (tracked in the refactor backlog):

- **Docker helper-container credential sync** (`syncClaudeCredentials`/`SYNC_SCRIPT`)
  — a throwaway root container that predates any running box, so there's no
  box-bound `SyncTransport` analog; its `ISOLATE` seed-only gate is a docker-volume
  security property. Stays in `sandbox-docker`.
- **Workspace *seed*** (docker `git worktree add` + `mount --bind` replay) — cloud
  clones in-box instead; there's no shared shape to extract.
- **Box→host per-tool config pull** (`pullClaudeExtras`/…) — each `download-<tool>`
  CLI command is its own entry point; no polymorphic caller yet.

The rule mirrors carry's "keep the apply mechanism byte-identical": unify the
*decision*, leave the *mechanism* where it genuinely differs.

### The git-refs seam (`core/src/sync/git-refs.ts`)

The clearest instance of the rule. The git branch/refspec/remote/upstream
*decisions* were copy-pasted across the three git push-back paths (docker relay
`server.ts`, cloud relay `host-actions.ts`, in-box `ctl`). They're pure string
logic, so they live once in `packages/core/src/sync/git-refs.ts` — in `core`,
not `sandbox-core`, because `@agentbox/ctl` (in-box) depends only on `core`
(same shape as the pure `../replace.ts` engine). Callers read the decisions
(`resolveRemote`, `landRefspec`, `upstreamRef`, `remoteTrackingRef`,
`isScratchBranch`, …) but keep their genuinely divergent *mechanisms*: docker
runs host commands over the shared `.git/`, cloud does the bundle up/download
dance, ctl pushes through a leased-token URL. The canonical `GitRpcParams` wire
type lives here too.

### Download decisions co-located (`core/src/sync/files.ts`)

`DownloadKind`/`parseDownloadKind`/`resolveHostPath` sit in `core/src/sync/`
purely for **co-location** — so all sync decision logic is discoverable in one
place — even though the two download handlers keep intrinsically different
transports (docker re-shells the host CLI; cloud stages one tar). The transport
divergence is NOT unified; only the pure decisions moved. The file header says
so, so the non-unified mechanism isn't later mistaken for an oversight.

### Workspace pull: stage 1 diverges, stage 2 does not

The workspace pull (`agentbox download`, and `clone`'s export) is deliberately
split in half. **Stage 1** — materializing the box's `/workspace` on the host —
is genuinely provider-shaped: docker rsyncs over its `/host-export` bind mount,
everyone else tars the selected files out over `BoxFilePorts`. **Stage 2** — the
host-side `rsync -a --checksum` into the user's working dir and the itemized
change list — is `rsyncPullToHost`, and both run it. That is what makes
`--dry-run`, the change list and the gitignore/exclude selection real on a cloud
box: they live in the half neither provider owns. Writing a second cloud pull
instead is what produced the original bulk-overwrite behaviour, where `--dry-run`
threw and every filter flag was silently ignored.

**The invariant the split rests on: stage 1 must be a superset of the selection.**
A superset is free — `rsync --files-from` ignores files it was not asked for —
while a subset is fatal, because a selected path that stage 1 never materialized
makes rsync exit 23, and one bad path used to take the whole download with it.
The cloud half satisfies this by construction (it tars exactly the selection);
docker's mirror satisfies it by listing first and mirroring second: it skips only
the generated dirs no selected path goes through (`mirrorExcludesForSelection`),
so a tracked `dist/` file or an `--all` pull keeps its dir in the mirror. Two further guards
make a residual mismatch survivable: the selection can only name paths that
exist in the box (`git ls-files --cached` happily prints a deleted file, which
killed the cloud tar the same way), and stage 2 reconciles the list with the
staged copy — skipping and reporting what raced, failing only when *nothing*
selected was staged, which means the staging itself is stale.

### `.agentbox/` never crosses the boundary, in either direction

The second invariant of the workspace layer, and the one that makes
`download --backup` safe to write into a user's project.

Two different directories share the name. The **box's** `/workspace/.agentbox/`
is generated every boot (openclaw's derived box facts, which have to live inside
the workspace because openclaw will not read a system prompt from outside it).
The **host's** `<project>/.agentbox/` is durable and the user's: `bots/<bot>/`
holds each backup's workspace and the agent's state dir, gateway token included.

The pull half was already true — `GIT_MODE_EXCLUDE_DIRS` and
`WORKSPACE_EXCLUDE_DIR_NAMES` both drop it, so a generated file describing THIS
box never lands in the project. The seed half was not, and that was a real leak:
a host backup was copied into every new box created from that project, secret
and all, growing with each backup. Reproduced live before the fix.

Every host→box workspace path now drops it, from the one list the pull reads
(`seedExcludeTarArgs` / `dropHostOnlyPaths`, both derived from
`GIT_MODE_EXCLUDE_DIRS`): the docker and cloud no-git tar seeds, the three
`git ls-files --others` carry-over lists (docker, cloud, custody), and the APFS
snapshot's prune set. `overlayHostDirIntoBox` — the `upload` leg — already
applied `workspaceExcludes()` and needed nothing.

The seed matches at ANY DEPTH while the git-mode pull pathspec stays
root-anchored. That asymmetry is forced and wanted. Forced: neither tar anchors
an exclude (measured on bsdtar 3.5.3; GNU tar defaults to `--no-anchored`), so
`--exclude=./.agentbox` is not the guarantee it looks like. Wanted: a
`packages/foo/.agentbox/` written by a backup taken from a monorepo sub-project
is ours too. The seed therefore refuses slightly more than the pull brings back,
which is the safe direction.

The gitignore entry `download --backup` writes is a second guard, not the
mechanism. The invariant must hold in a project whose `.gitignore` the user has
since edited, which is why the carry-over lists are filtered even though
`--exclude-standard` would usually have done it.

### Generated dirs: one list, untracked only, one switch per direction

`GENERATED_DIR_NAMES` (`sandbox-core/src/sync/concerns/workspace-files.ts`) is
the one list of dirs a workspace move skips on top of gitignore: `node_modules`,
`.next`, `.nuxt`, `.turbo`, `.svelte-kit`, `dist`, `build`, `out`, `target`,
`.venv`, `venv`, `__pycache__`, `.cache`, `.parcel-cache`. The docker host
snapshot's `EXCLUDE_DIRS` is built from it (plus `.agentbox`), so the two cannot
drift. Most are platform-specific, and git in the box never sees the host's
global gitignore, so a project relying on one had a Linux `.venv` pulled over
the Mac's.

It applies to UNTRACKED files only. The git-mode pull lists in two legs,
`ls-files --cached` (only `.agentbox` excluded) and `ls-files --others
--exclude-standard` with `untrackedExcludePathspecs()`, so a committed
`dist/x.js` comes back. The host→box carry-over lists are `--others` lists by
nature, and tracked files arrive through git. With no git (exclude-list mode, the
no-git tar seeds) every file is untracked and the list applies to all of them.

Matching is by directory at any depth: the pathspecs are `d/*` and `*/d/*`, the
`find` prune and rsync use `d/`, and `isExcludedPath` reads a trailing `/` as
"directory segment only", so `distribution/`, `my_build.py` and a file named
`scripts/build` survive. The no-git tar seed is the one exception: neither tar
can exclude a directory only (bsdtar reads `build/` as file-or-dir, GNU tar
ignores the trailing slash; both measured), so a FILE named exactly like a
generated dir is dropped there too.

One switch per direction turns the list off. Pull: `download --all` /
`clone --all` (`all` on `stageBoxWorkspace`, `pullToHost`, `exportBoxWorkspace`);
`--all` in exclude-list mode lifts the `media/` default as well. Push:
`box.carryAll`, read at the seed (`resolveCarryAll`) so every create entrypoint,
`upload` and the resync agree without threading a flag; `upload --all` overrides
it for a non-git push. Neither switch ever moves `.git`, `.agentbox`, an agent's
state dir or a live database: those are identity and torn reads, not junk.

`BoxFilePorts` (`sandbox-core/src/sync/concerns/box-files.ts`) is the seam that
makes that possible without a new provider method: whole-tree file movement needs
only `exec` + `uploadPath` + `downloadPath`, which every provider already
implements.

---

## Testing model

- **`RecordingSyncTransport`** (`sandbox-core/src/sync/recording-transport.ts`) — a
  fake `SyncTransport` that records the ordered calls a concern emits. A concern's
  whole observable effect *is* that call sequence, so a refactor that changes what
  we emit fails the golden snapshot. `withVolumes:false` models an ephemeral cloud.
- **Fake ports** — same idea for `WorkspaceResyncPorts` (see
  `sandbox-core/test/git-resync.test.ts`): script the host/box results, assert the
  port-call sequence + the returned result.
- **Double-parity for moves** — when a pure function moves from a provider into a
  concern, the same test cases run on both sides (the provider keeps a re-export
  shim). See the credential guards and `classifyUntrackedOverlay`.
- **Drift guards** — `registry.test.ts` asserts the registry's per-tool data
  matches the known docker/cloud layout, so `AGENT_SYNC_SPECS` can't silently
  diverge from the constants it's the source of truth for.
- **Real-box smoke** — unit tests prove *emitted ops*, not real git/credential
  semantics on a live box. Behaviour-moving changes still owe the
  `{local,vercel,hetzner}×{claude,codex}` matrix before push (per the tracker gate).

---

## How-to

### Add a new cloud provider
1. Implement a `CloudBackend` (`core/src/cloud-backend.ts`): the required primitives
   (`provision`/`exec`/`uploadFile`/`downloadFile`/`previewUrl`/lifecycle) + only
   the optional methods your platform supports.
2. `createCloudProvider(yourBackend)` gives you a full `Provider` — seed, ctl
   launch, state, URL resolution, resync — for free.
3. Set capability fields for the one-offs (`webProxyPort`, whether you expose
   `ensureVolume`). `CloudSyncTransport` derives `TransportCaps` from your backend
   automatically. No concern code to write.

### Override one operation for one provider
- **A value differs** → set a capability field (mechanism #1).
- **An optional feature is (un)available** → implement/omit the optional method;
  the scaffolding feature-detects (mechanism #2).
- **The mechanism differs** → pass an override into the default factory:
  `makeCloudResyncPorts(t, { probeUntrackedTokens })` (mechanism #3).
- **A true one-off** → a small documented `if (caps.x)` in the concern (mechanism
  #4); prefer promoting it to a cap if a second provider ever needs it.

### Add a new concern
1. Write the neutral logic as a function of `(ctx, transport|ports, spec)` in
   `sandbox-core/src/sync/concerns/`.
2. Golden-test it against `RecordingSyncTransport`.
3. Have each provider inject its transport; add a `TransportCaps` flag only if the
   concern must branch on a class-of-mechanism difference.

---

## Status

**Built:** contracts + concerns for env, carry, skills, credentials
(guards+extract), dynamic, and git-resync; the `WorkspaceResyncPorts` seam with the
docker implementation.

**Pending:** the [`ProviderSync` facade](#co-location-the-providersync-facade) — the
co-located per-provider surface — is the not-yet-built spine of **Phase 7**. It
consolidates the sync ops now scattered across `create.ts` + a dozen files into one
`ProviderSync` object per provider, each method a thin delegation to a concern. Also
pending on the same phase: the cloud live-box resync (`makeCloudResyncPorts`, closes
the "Phase 2" gap) and the cloud static/credential seed collapse.


