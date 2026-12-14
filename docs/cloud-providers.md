# Cloud providers

> _Status: v1 ships with Daytona + Hetzner + Vercel + E2B + DigitalOcean. The provider abstraction is generic — adding another cloud is ~150 lines (see §6)._

AgentBox runs on six backends today, behind a single `Provider` interface
(`packages/core/src/provider.ts`):

| Provider | Where the box lives | When to use it |
| --- | --- | --- |
| `docker` (default) | Local Docker container | Fast, free, owns the host. Good default. |
| `daytona` | Daytona Cloud sandbox | When the workload outgrows the laptop, when teammates need to attach, when you want a snapshot-ready remote env. |
| `hetzner` | Hetzner Cloud VPS (1:1 per box) | When you want bare-VPS control (root, full kernel, your own region), pure OpenSSH (no third-party agent in the box), and a Cloud Firewall locked to your egress IP. ~€4/mo per running box. |
| `vercel` | Vercel Sandbox (Firecracker microVM) | When you want a fast snapshot-based remote env with public HTTPS preview URLs and persistent pause/resume. In-box `docker` (DinD) is baked in and auto-started; region `iad1` only. See §3b. |
| `e2b` | E2B Sandbox (Firecracker microVM) | When you want a Firecracker microVM with public HTTPS preview URLs and **the base image built straight from a Dockerfile** (`Template.build()`) — the only cloud provider that bakes from a Dockerfile rather than a one-time snapshot. In-box docker (DinD) supported, no SSH; 1-hour platform session cap on Hobby. See §3c. |
| `digitalocean` | DigitalOcean Droplet (1:1 per box) | Same VPS-over-OpenSSH shape as Hetzner — bare-Droplet control (root, full kernel, your own region), pure OpenSSH, and a Cloud Firewall locked to your egress IP. Auth is a single Personal Access Token; the firewall attaches at boot via a per-box tag (with explicit allow-all egress, since DO blocks outbound otherwise); checkpoints are droplet snapshots. ~$24/mo per running `s-2vcpu-4gb` box. See §3d. |

Switch backends per box: `agentbox create --provider daytona` (or `--provider
hetzner` / `--provider vercel` / `--provider e2b` / `--provider digitalocean`),
or pin project-wide via `box.provider: <name>` in `agentbox.yaml`. The rest of
the CLI surface (`shell`, `claude`, `url`, `cp`, `checkpoint`, …) routes on
`box.provider` and Just Works for all six.

### §3d. DigitalOcean specifics

DigitalOcean is a near-exact clone of the Hetzner backend (1 Droplet per box,
OpenSSH ControlMaster for all I/O, snapshot-based checkpoints, a one-time base
snapshot baked by `agentbox prepare --provider digitalocean` since DO can't
build images from a Dockerfile). Three things differ from Hetzner:

- **Auth** is a single Personal Access Token (`DIGITALOCEAN_TOKEN`), pasted via
  `agentbox digitalocean login` from `https://cloud.digitalocean.com/account/api/tokens`.
- **Firewall attach is tag-based.** Hetzner attaches the firewall at
  server-create; DO can't, so the per-box firewall is created *first* with a
  unique tag and the droplet is created with that same tag — DO auto-applies it
  at boot, leaving no unprotected window.
- **Swap** is identical to Hetzner's (same cloud-init fragment); see §3.5.1.
- **Egress must be explicitly allowed.** A DO firewall with only inbound rules
  blocks *all* outbound traffic, so the per-box firewall ships allow-all
  outbound rules (tcp/udp/icmp → `0.0.0.0/0` + `::/0`) alongside the SSH-only
  inbound rule locked to the host egress IP.
- **Host egress is IPv4-only (both VPS providers).** The shared detector
  (`detectEgressIp`/`detectEgressCidr` in `@agentbox/sandbox-core`) probes over
  `family: 4` and accepts only an IPv4 answer, because the host dials the VPS's
  public IPv4. It used to accept an IPv6 answer and the callers appended `/32`,
  which Hetzner rejects (422 `rules[].source_ips`). No IPv4 → fail loud. Each
  call site passes its own `overrideHint` (the `*_EGRESS_HINT` constants in each
  provider's `egress-ip.ts`): `create` names `AGENTBOX_<PROVIDER>_FIREWALL_SOURCE`
  / `--inbound open`, `firewall sync` names its `--source`, `inbound` and the
  connect-failure repair point at those two, and prepare / control-plane deploy
  name nothing because they have no override.
- **The SSH allowlist is per device, additive (both VPS providers).** A box
  firewall holds one entry per machine — key, egress CIDRs (the IPv4 `/32`
  plus the IPv6 `/64` when the host has one; `detectEgressIpv6` is
  best-effort and never fails a command), and a `seen` time — on top of the
  static policy part (`open` / whitelist CIDRs). Create writes the creating
  machine's entry; `repairReachability`, `firewall sync` and `inbound`
  replace **only the caller's own entry** and carry every other one over, so
  attaching from a second PC no longer locks the first one out (it used to be
  "last PC wins"). The list is capped at `DEVICE_ALLOWLIST_CAP` (10): past it
  the oldest `seen` goes first. An entry written by the control box
  (`AGENTBOX_HUB_WORKER=on`) is flagged `hub`, and the newest `hub` entry is
  never evicted (an older one is the same control box under a previous key
  and ages out normally); a hub create
  also writes the admin PC CIDR as an `admin` entry. The entries live on the
  provider so another PC reads them: Hetzner as one tcp/22 rule per device
  with `description: agentbox-device key=<k> host=<label> seen=<epoch>[ hub][ pinned]`;
  DigitalOcean (rules have no description, and a firewall takes at most 5
  tags) as one tcp/22 rule with the union plus **droplet** tags
  `abdev:<disc>:<key>:<label>:<seen>:<flags h|p|n>:<hex cidrs>`, where `<disc>` is a
  hash of the box tag so the account-global tag is unique to that box and safe
  to delete on replace / destroy. The rule is the truth and the tags only
  say who owns what: an entry keeps only the CIDRs the rule really holds (a
  tag can outlive its address after a failed `updateFirewall` or a racing
  PC), and a rule address no tag owns that isn't policy becomes `legacy`,
  never a permanent static source. A long entry is split across several tags
  with the same key; a CIDR no tag can carry stays in the rule as static, so
  no write ever drops an address silently. A box written before this has its
  non-policy addresses read as one `legacy` entry (`seen: 0`, first to be
  evicted). **World-open CIDRs (`0.0.0.0/0`, `::/0`) are never a machine**:
  whatever wrote them (the old `firewall sync --source 0.0.0.0/0` opt-in), a
  decode moves them to the static part, so an automatic repair still skips
  such a firewall, and `inbound` (which rebuilds the static part from the
  policy and drops every source no real machine owns, `legacy` included)
  really locks it. `firewall sync --source` refuses a world-open CIDR; use
  `agentbox inbound <box> open`. **Pinned entries:** a source set by hand
  (`AGENTBOX_<PROVIDER>_FIREWALL_SOURCE` at create, `firewall sync --source`)
  marks the entry `pinned` (a split-tunnel VPN, say); automatic repairs (the
  watcher and the connect-failure repair) leave it alone, and only `firewall
  sync` without `--source` re-detects and unpins it. **`hub` is sticky:** a
  non-hub writer on the same key (the CLI on a `hub expose` Mac) keeps it, and
  only the control box finding it missing counts as a change. CIDRs compare by value (`cidrKey`), so an
  API echoing `2001:db8:1::/64` matches the `2001:db8:1:0::/64` we wrote, and
  a probe that found no IPv6 is not a change (only the IPv4 set, a new IPv6
  prefix, or the `hub` flag trigger a rewrite). The update is read → write →
  re-read (up to 3 tries): neither API has a conditional write, so two PCs
  repairing one box at once could drop each other's entry, and the re-read
  catches that. The machine key is `getMachineId()` from `@agentbox/config`
  (`~/.agentbox/machine-id`, the identity every multi-PC record uses) without
  its hyphens, 32 hex chars to fit a DO tag field; the hostname is only a
  label. `localMachineKey()` in `@agentbox/sandbox-core`
  (`device-allowlist.ts`) is the one place it is derived. Entries written
  under an earlier key (the pre-release `~/.agentbox/device-key` id) are not
  migrated: the machine writes a fresh entry and the old one ages out through
  the cap.
- **Establish sites self-heal on both providers.** `ensureFirewallReach`
  (`apps/cli/src/lib/firewall-repair.ts`) runs a `true` over SSH wrapped in
  `withFirewallRepair` before the real work in `shell` (one-shot and
  interactive), the cloud attach, and `cp`. A machine that isn't allowed yet,
  or whose IP changed, is added and the operation retried. It is a no-op for
  providers without a per-box firewall (the attach used to check
  `hetzner` only). `logs` goes through the hub, and cloud `status` reads
  persisted status, so neither opens a connection. `recover` runs the repair
  up front and always prints the outcome (`detail` is set even when nothing
  changed: already allowed, pinned or open), so a second PC sees its entry
  added even when the relay's watcher got there first. When SSH is still
  blocked, the error (`firewallBlockedHint`, Hetzner and DigitalOcean) names
  the case: *this machine is not allowed yet* (box from another PC; fix:
  `firewall sync` or `recover`), *pinned to a hand-set source* (fix:
  `firewall sync` without `--source`; `recover` won't touch it), or *your IP
  changed*.
- **The relay watches the egress IP** (`packages/relay/src/egress-watch.ts`,
  started by `startRelayDaemon`). On start and every 5 minutes it reads
  `state.json`; with no running, non-`open` hetzner/digitalocean box it stops
  there — no probe, no provider call. Otherwise it probes the egress and
  calls the backend's `repairReachability` for each box whose firewall was
  not yet verified at this IPv4 egress (`~/.agentbox/egress-ip.json` keeps,
  per running box, the egress it was last verified at). A box whose repair
  failed, or that was paused through the change, stays unverified and is
  repaired on a later tick. The watcher's probe is memoized for 15s so the
  per-box repairs reuse it. This also
  heals the box→host direction (a box `git push` over the host's
  ControlMaster), which no CLI wrapper reaches.

Defaults: size `s-2vcpu-4gb`, region `nyc3`, stock image `ubuntu-24-04-x64`.
Override per box with `box.sizeDigitalocean` / `AGENTBOX_DIGITALOCEAN_REGION`.
**DO Project**: `box.digitaloceanProject` (name or UUID; picked at `digitalocean login`) places boxes
in a specific DigitalOcean Project. DO has no project field on droplet-create, so the backend resolves
the name in the create preflight (fail-fast on a typo, before anything bills) and then assigns via
`POST /projects/{id}/resources` **best-effort** after the droplet exists — a failed assign warns and
keeps the box rather than tearing a working box down. Unset = the account's default project.

## 1. The provider abstraction

The orchestration code uses `Provider` (`packages/core/src/provider.ts`):

```ts
interface Provider {
  readonly name: ProviderName;          // 'docker' | 'daytona' | future
  create(req: CreateBoxRequest): Promise<CreatedBox>;
  start/reconnect/pause/resume/stop/destroy(box): Promise<…>;
  inspect/probeState(box): Promise<…>;
  exec(box, argv, opts): Promise<ExecResult>;
  resolveUrl(box, opts): Promise<string>;
  buildAttach?(box, kind, opts): Promise<AttachSpec>;
  uploadPath?(box, src, dst): Promise<…>;
  downloadPath?(box, src, dst): Promise<…>;
  downloadDirContents?(box, src, dst): Promise<…>;
  checkpoint?: ProviderCheckpoint;
  stats?(box): Promise<BoxResourceStats>;
}
```

For cloud backends the `Provider` is composed from a thin `CloudBackend`
SDK shim (`packages/core/src/cloud-backend.ts`) by
`createCloudProvider(backend)` (`packages/sandbox-cloud/src/cloud-provider.ts`).
The cloud provider owns workspace seeding, ctl-daemon launch, agent
credential sync, in-box dockerd launch, VNC daemon launch, signed preview URLs,
snapshot manifests, and (eventually) per-service preview URLs. The `CloudBackend`
just implements the SDK primitives (`provision`, `exec`, `uploadFile`,
`previewUrl`, `attachArgv`, optionally `createSnapshot` / `list` / …).

`reconnect(box)` is the **no-power-cycle** sibling of `start`, used by
`agentbox recover` to re-attach this host to a box that's already running (host
reboot, relay restart, fresh CLI process). The cloud provider `probeState`s the
sandbox: when it's `running` it calls `reEnsureCloudBox` directly (re-resolve
preview URLs, re-open the Hetzner tunnel + forwards, re-register host portless
aliases + the relay poller, relaunch the in-box ctl/dockerd/vnc daemons) and
skips `backend.start`; only a `paused`/`stopped` sandbox falls back to the
power-cycling `resume`/`start`. `reEnsureCloudBox` also finishes with a
best-effort `reconcileAgentCredentials` (gated by `box.credentialSync`): a
woken box carries pause-time agent credentials, and if another box rotated the
claude refresh token meanwhile that copy is dead — claude is compared both
directions via `claudeAiOauth.expiresAt` (push host-newer / capture box-newer),
codex/opencode are host-wins push-if-different. Note the SDK's *implicit*
auto-resume (an `exec` against a paused vercel/e2b sandbox) bypasses this hook
until the next explicit resume/start/reconnect. Docker's `reconnect` is the
idempotent `startBox` (a `docker start` on a live container is a no-op). `recover --provider <cloud>
--adopt` additionally rebuilds a missing `BoxRecord` from `backend.list()` (the
`agentbox.name` tag), minting fresh relay/bridge tokens that reach the in-box
agent when `reconnect` relaunches the ctl daemon (it writes
`/run/agentbox/relay.env`). Hetzner adoption needs the box's per-host SSH key
(`~/.agentbox/boxes/<sandboxId>/ssh/id_ed25519`); a box created elsewhere can't
be controlled and `recover` says so.

This split is why "add a new cloud" is small: only the SDK shim differs.

### 1.0.2 Service agents need nothing per provider

A `caps.surface: 'service'` agent (openclaw) reaches every provider from its
registry row alone, and this is worth stating because it is the thing that would
otherwise have grown a per-provider tail:

- **The binary** comes from the spec's `install` recipe, run either at derived-layer
  bake time or by `ensureAgentInstalled` into a live box. It is deliberately NOT
  added to any provider's `install-box.sh`, and NOT baked into any base — openclaw
  is ~893 MB installed, and a base variant would shift the build-context
  fingerprint and stale every provider's snapshot.
- **The supervisor units** ride the `agents.list` RPC, not a file a provider writes.
  That was the explicit Phase-2 choice: a pushed file would make its shape a
  contract every provider (community ones included) implements.
- **The credentials mount** is derived from `spec.credential.cloudMountPath` /
  `cloudSubpath` in `agentSpecs()` (`packages/sandbox-cloud/src/sync/agent-credentials.ts`),
  which walks `AGENT_SYNC_SPECS` — there is no hand-listed per-agent table left to
  update. (openclaw has no host-side credential at all; its slot names a path
  nothing writes, so every credential mechanism is a clean no-op and ctl's fanout
  watcher never fires. Its gateway token is per-box and must never leave the box.)
- **Host→box static staging** is `stageAllAgentStatic`, likewise registry-driven,
  and absent-tolerant: almost no host has a `~/.openclaw`, and staging one
  produces `tarballPath: null` rather than failing a bake
  (`packages/sandbox-cloud/test/agent-static-all.test.ts`).
  A model endpoint on host loopback (`http://127.0.0.1:<port>` in codex/claude/
  opencode/pi config) is staged unchanged and reported as a `providerWarning` per
  endpoint, because a cloud box has no route back to the host. Local docker rewrites
  it to `host.docker.internal` instead; see "Host-loopback model endpoints" in
  [`architecture.md`](./architecture.md).
- **The run-env** (`boxRunEnv`) is merged by `agentRunEnv` at provision time on the
  clouds, and returned by the agent's docker module on docker. Those are two
  different code paths for one declaration, which is exactly where they drift —
  see CLAW-006 in [`test-plan.md`](./test-plan.md).

What is left per provider is the ordinary always-on question. **hetzner**,
**digitalocean** and **remote-docker** are the intended cloud homes for a gateway;
**e2b** and **vercel** carry hard microVM session caps that `cloud-keepalive.ts`
can extend but never remove, so they are the wrong shape for a daemon.

### 1.0.1 `AGENTBOX_BOX_HOST` on cloud boxes

The `{{AGENTBOX_BOX_HOST}}` placeholder (used by `agentbox-ctl render` and carry
`replaceEnvs`) is normally derived as `<box-name>.localhost` — correct for the
portless providers (docker via `host.docker.internal`, hetzner via the in-VPS
mirror). On the **public-URL clouds** (Vercel/Daytona/E2B) `<name>.localhost` is
unreachable, so the cloud create/start flow resolves the box's web preview URL
*before* launching the in-box `agentbox-ctl` daemon and passes the **bare host**
(e.g. `<sub>.vercel.run`) to `launchCloudCtlDaemon` as `AGENTBOX_BOX_HOST`
(`deriveCloudBoxHost` in `cloud-provider.ts`: loopback preview → `<name>.localhost`;
public preview → `new URL(url).host`). It's both exported into the daemon's env
(so every supervisor task/service child — e.g. a first-boot `render` task — sees
it) and persisted to `/etc/agentbox/box.env` (so `agentbox shell` login shells and
manual `agentbox-ctl render` resolve it too). The placeholder engine prefers this
explicit value over the derived fallback, so `https://{{AGENTBOX_BOX_HOST}}`
matches what `agentbox url` returns.

The relay/bridge **tokens** are deliberately kept out of the world-readable
`box.env`. The per-box relay URL + token go to a `0600 /run/agentbox/relay.env`
(tmpfs, never snapshotted) written by the in-box ctl daemon, which `agentbox-ctl`
reads on demand (`resolveRelayEnv`); the bridge token stays in the daemon's
process env only. This is what lets the in-box agent and the host-driven
`agentbox git push` reach the relay on cloud boxes, which (unlike docker) have no
global env to inherit the token from. See [`host-relay.md`](./architecture.md#host-relay-agentboxrelay).

### 1.1 Per-provider base-image pins

Each provider's `agentbox prepare --provider X` writes the resulting
identifier into a per-provider config key — `box.imageDocker` /
`box.imageDaytona` / `box.imageHetzner` / `box.imageVercel` /
`box.imageE2b` — never the generic `box.image`. Reads resolve
per-provider first, then fall back to `box.image`, then to the built-in
`agentbox/box:dev` sentinel.

> **Vercel and E2B write the key but never read it.** Both resolve what to boot
> from their own `~/.agentbox/<provider>-prepared.json` — the agentless base or
> the per-agent variant — and ignore `req.image` entirely. Their snapshots and
> templates are opaque ids with no other addressing, so prepared state is the
> only source of truth. Setting `box.imageVercel` / `box.imageE2b` by hand has
> no effect; `prepare --status` deliberately shows no "pinned" marker for them.

This prevents the cross-provider footgun
where running `prepare --provider vercel` would pin a `snap_…` id into
the generic key and then break subsequent `create --provider hetzner`
calls (Hetzner doesn't know that id). `--image <ref>` on `create` is
resolved at the call site and wins over both the per-provider and
generic keys. As a one-shot migration, any `prepare` that finds a stale
non-default `box.image` in project config unsets it and logs a warning.

### 1.2 Create-time base-freshness check

`prepare` stamps a SHA over the baked-runtime files
(`base.contextSha256` in `~/.agentbox/<provider>-prepared.json`). Every
`create` / `claude` recomputes that SHA from the current install
(`evaluateBaseFreshness`) and compares. A mismatch surfaces in the
existing setup wizard:

- **TTY** → merged confirm offers to rebuild via
  `runPrepare(force: true)` before the create.
- **`-y` / non-TTY** → loud warn (`▲`), then proceed on the existing
  base; the user is told to run
  `agentbox prepare --provider X --force`. No auto-bake in scripted runs.
- **Docker** → silent: `ensureImage` self-heals inline on its own
  mismatch.

Staleness is decided **purely** by content checksum — a CLI patch that
doesn't change any baked file produces an identical SHA, so the base
stays `fresh`. See `docs/cloud-create-flow.md` → "Stale base detection
at create" for the full state machine.

### 1.2.1 Agent settings at bake time (`claude.install`)

An agent declares its own settings (`AgentSyncSpec.settings`), config
generates a `<agent>.<key>` key from each, and `prepare` carries them as
one opaque `agentSettings` map. See [`agents.md`](./agents.md) → "Agent
settings" for the mechanism.

Claude's `install` is the one that matters here. Every provider installs
Claude Code with Anthropic's **native installer**
(`curl claude.ai/install.sh`) by default. Its CDN intermittently 403s
cloud-datacenter egress IPs; the install retries 3× then aborts (exit 71)
rather than shipping a Claude-less image. `claude.install=npm` (or
`agentbox prepare --agent-setting claude.install=npm`) is the opt-in
escape hatch: the recipe runs `npm install -g @anthropic-ai/claude-code`
and symlinks it into `/home/vscode/.local/bin/claude` — the path the
attach command, PATH shim, and host-side `installMethod=native` coercion
all hardcode — so the box stays indistinguishable from a native install.

**It does not touch the base.** The base is agentless, so no agent
setting can change what it contains; there is one image per build context
on every provider, and CI publishes one tag. The setting folds into the
DERIVED agent artifact's `variantFingerprint` instead, and reaches the
recipe two ways: `install.alternatesFrom` selects the alternate, and every
resolved value is exported as `AGENTBOX_AGENT_SETTING_<KEY>` into the
agent's own recipe and `postInstall` — which is how an agent nobody wrote
provider code for gets a setting through a bake.

### 1.2.2 Where a cloud base is baked, and who ends up holding it

A cloud base is a provider-side snapshot **any** machine with the API key
can boot, so it should be baked once and shared — not baked per machine.
Two mechanisms do that, and both key off the same `base.contextSha256`:

- **Routing** (`control-plane/route-prepare.ts`). With a control box
  configured and `cloud.viaHub` on, `agentbox prepare --provider <cloud>`
  drives **its** bake (`POST /api/v1/providers/:id/prepare`, log streamed
  over the job SSE), then pulls the record back from custody. That is the
  same machine `create` builds on, so a local bake would produce a
  snapshot nothing boots. `--local` / `--via-hub` force either side;
  `--name` / `--location` / `--size` keep it local, since the hub's
  `parseProviderPrepare` doesn't carry them.

  The bake-side predicate is `isHubBakeableProvider`, **not**
  `isHubRoutableProvider` — they answer different questions, and both
  turn on the same runtime fact for **remote-docker**: whether the
  control box has that alias in its OWN registry (`GET /api/v1/hosts`,
  via `controlBoxKnowsHost`). It SSHes there as itself, so your local
  alias list says nothing about whether it can — which is what
  `agentbox remote-docker share <alias>` exists to change. Once shared,
  BOTH its bakes and its creates go to the control box; until then both
  stay on this machine, with a reason printed. Only plain `docker` is
  never hub-bakeable or hub-routable: it bind-mounts a checkout that
  exists only here.

  **Known gap:** the alias registry is per machine and nothing propagates
  it — every writer (`upsertHostAlias`, from `docker add` / `host-setup`
  / the hub's `addRemoteDockerHost`) is local. So a host added on the PC
  keeps baking on the PC until it is registered on the control box too.
  Left manual on purpose: copying the alias across would flip
  `hubKnowsHost` to true without the control box's key being authorized
  on that host, routing a bake that then fails in place of a local one
  that worked. The hub's `POST /api/v1/hosts` already `probeRemoteEngine`s
  before saving, so a *probe-gated* propagation is the shape to build if
  this is ever automated — never a file copy.
- **Sync** (`control-plane/prepared-custody.ts` + `sandbox-cloud/prepared-sync.ts`).
  `syncBakesWithControlBox` (hub setup / deploy / update) and the
  `self-update` post-update refresh reconcile **both** directions: push
  the local record when it matches this CLI's build context, otherwise
  pull the box's. Adoption is a plain fingerprint match — the agentless
  base folds no agent setting, so both machines compute the same hash for
  the same context whatever their `claude.install` is, exactly as the
  hub's own `hydratePreparedFromCustody` does. (This used to have to try
  both install modes.) Adopting also mirrors the
  `box.image<Provider>` pin — daytona resolves its base from that key,
  not from prepared-state, so a record-only adoption would be inert.

The PC's hub UI follows the same principle: with a control box configured
it **mirrors** that box's provider rows (`lib/remote-hub.ts` +
`app/(system)/lib/provider-origin.ts`) instead of reporting local bakes nothing
will boot. An unreachable box renders as `unknown`, never as local state
under a control-box label.

### 1.3 Login → prepare nudge

Each cloud's `agentbox <provider> login` only persists credentials.
Without a baked base, the next `create` trips the "no base
template/snapshot" error. To avoid that, each provider's `login` checks
for a baked base on success and, when none is recorded, prints a
one-line nudge: *"Base &lt;template|snapshot&gt; not built yet — run
`agentbox prepare --provider X` (or `agentbox install`) to bake it."*
The `agentbox install` wizard already calls `runPrepare` directly, so
users who go through `install` skip both the error and the nudge.

## 2. The Daytona shape

### 2.0 Sandbox class: `container` (default) vs `linux-vm`

Daytona has two sandbox **classes**, and they are not interchangeable — the class
is a property of the *snapshot*, and a snapshot of one class cannot create a
sandbox of the other. `box.daytonaClass` picks it; changing it forces a re-bake.

|                                | `container` (default)                | `linux-vm`                                                |
| ------------------------------ | ------------------------------------ | --------------------------------------------------------- |
| Availability                   | every account                        | **authorized orgs only** (dedicated region)               |
| `agentbox pause` / `unpause`   | archive (cold storage, filesystem only) | **real VM freeze** — CPU *and memory*; running processes and tmux sessions survive |
| Archive                        | yes — this is what pause maps to     | not supported (rejected)                                  |
| Checkpoints                    | cold snapshot                        | cold snapshot (~2 s capture)                              |
| Base bake                      | ~7 min (Dockerfile build)            | ~1 min (boots a prebuilt registry image)                  |
| Region                         | any (`us`, `eu`, …)                  | **`us-east-1` only**                                      |
| Volume mounts                  | supported                            | **silently ignored** (see 2.2)                            |

**Why `container` is the default.** `us-east-1` is a *dedicated* region Daytona
enables per organization, by invitation — creating an org or adding credit does
not grant it, and the shared `us`/`eu` regions have no VM runners at all. An
account without one cannot bake a VM base, so a `linux-vm` default was a default
most users could not use, failing mid-bake with a bare `DaytonaNotFoundError`
(see `isRegionNotFound` / `vmRegionUnavailableMessage`). Container also builds
from the Dockerfile, so it needs no published box image — the one thing the VM
path cannot do without. `resolveDaytonaClass` therefore treats anything that
isn't an explicit `linux-vm` as `container`, so a typo degrades to the class that
always works.

**The region lock is the linux-vm tradeoff.** Only `us-east-1` has linux-vm
runners; asking for a VM anywhere else fails at create with *"No runners are
configured in region '<r>' for sandbox class 'linux-vm'"*. So `box.daytonaRegion`
defaults to empty and is *derived* from the class — `container` ⇒ the account
default, `linux-vm` ⇒ `us-east-1` — rather than to a constant that would
contradict the class.

Only two calls are region-sensitive: `snapshot.create` (takes `regionId`) and
`Daytona.create` (takes its region from the **client target**, not a param — the
`regionId` create param is ignored). `get`/`exec`/`list`/lifecycle are
region-agnostic, so the backend keeps a small per-target client cache rather than
threading a region through every call.

#### Why the VM base is baked from a registry image

Daytona builds a VM snapshot **only from a prebuilt registry image**, never from a
Dockerfile — handing `snapshot.create` a declarative `Image` with
`sandboxClass: LINUX_VM` fails with `build snapshot: rpc error: code =
Unauthenticated`. So `prepare --provider daytona` can't use the declarative
builder for VMs. Instead it boots the box image CI already publishes to GHCR
(`ghcr.io/madarco/agentbox/box:sha-<docker-context-sha>`, public + amd64), then
seeds and cold-snapshots it — the same "boot, provision in place, snapshot" shape
Hetzner and Vercel use.

Consequences:

- **An agent setting never costs you the VM path.** The published base is
  agentless, so there is one image per build context and `claude.install: npm`
  boots the same tag as `native`. It briefly cost a two-image CI matrix (two
  byte-identical images under two tags, from a Dockerfile ARG no `RUN` read), and
  before that a silent fallback to a container because npm mode had no published
  image at all.
- **Monorepo contributors can't bake a VM by default.** A local `pnpm build`
  regenerates `packages/ctl/dist/bin.cjs`, which shifts the build-context sha off
  the one CI published, so no tag matches. Prepare falls back to a container.
  Set **`box.daytonaVmBaseImage`** to bake from an explicit image instead (this is
  also the knob for a private registry mirror).

#### `sudo` is repaired at bake time

Converting the container image into a VM rootfs **strips setuid bits**: `sudo`
lands as mode 0755 and cannot escalate (only `mount`/`umount`/`su` keep theirs).
That would break the seed (`/etc/claude-code/CLAUDE.md` needs root) and the
passwordless sudo the in-box agent is told it has. `create({ user: 'root' })` is
not a way out — the sandbox then fails to start.

The bake repairs it through the docker socket, which the image already grants
(`dockerd` runs at boot; `vscode` is in the `docker` group, which is
root-equivalent by construction):

```
docker run --rm --privileged -v /:/host alpine \
  sh -c 'chown root:root /host/usr/bin/sudo && chmod 4755 /host/usr/bin/sudo'
```

The fix persists into the snapshot, so every box booted from that base has working
sudo from the start.

#### A `linux-vm` execs as `root`, so AgentBox drops it to `vscode`

Same root cause as the stripped setuid bits and the vanished `ENV`: a VM keeps the
rootfs and loses the image *metadata*, and `USER vscode` is metadata. A `container`
honours it and execs as the box user; a `linux-vm` execs as **root** with
`HOME=/root`, while every credential and config file is seeded into `/home/vscode`.
Left alone, the agent starts in root's empty home and sits at an interactive login
prompt on a box that otherwise reports healthy.

The SDK offers no lever — `executeCommand(command, cwd, env, timeout)` has no user,
`createSshAccess` has no user, and the create-time `user` field is not honoured here
(a VM box reports `user: "daytona"` while actually running as root). So AgentBox
wraps, the way vercel does:

- **`exec`** defaults to `vscode` and wraps in `sudo -n -u vscode -H bash -lc …`
  (`buildDaytonaExec`). `cwd`/`env` move *inside* the wrap — the SDK's own arguments
  apply to the outer root shell and would never reach the dropped user.
- **attach** declares `attachRunAs`, and `buildAttach` wraps the whole inner command
  the same way — the tmux *server* included, so the session, its panes and the in-box
  ctl client share one identity. A root tmux server owning a `vscode` agent could not
  reach the ctl socket (0660, in a user-owned dir).
- **`{ user: 'root' }` opts out**, which the bake depends on: `sudo` is not setuid
  until the repair above runs and refuses to run at all before then, even for root,
  so the dockerd wait and the repair itself must stay unwrapped.
- The **container class is untouched** — it already lands on the box user.

Because the ownership of `/home/vscode` is baked into the snapshot, picking this up
needs `agentbox prepare --provider daytona --force`, and existing `linux-vm` boxes
should be destroyed and recreated.

#### Snapshot names are never reused

Recreating a snapshot under a **recently deleted name** yields one that reports
`active` but cannot boot (*"Sandbox failed to start: internal error"*) — Daytona's
delete is async and racing it corrupts the new snapshot. So every capture takes a
fresh name (a nonce suffix), the bake reaps the snapshot it replaces *after* the
new one is recorded, and a base that fails to boot is treated as poisoned and
rebuilt once under a never-used name.

#### Idle handling

`box.daytonaTimeoutMs` is passed as Daytona's `autoStopInterval`. Unset (the
default), the backend picks it from the class it actually boots
(`daytonaIdleStopMs`): **25 min for `linux-vm`**, whose pause freezes memory, and
**0 (never) for `container`**, whose pause is a stop plus archive that ends every
process (dev server, test run, the agent's tmux session). An explicit value
applies to both classes. Unlike vercel/e2b — where the timeout is an absolute session
TTL — Daytona's is an **inactivity window**, reset by *any* request to the
sandbox.

**That window never elapses for a box AgentBox is tracking.** The host relay's
`CloudBoxPoller` long-polls each cloud box's preview URL continuously (it's how
host↔box comms work), and that traffic is itself the activity Daytona measures.
So Daytona's timer restarts on every poll, and an idle box would run — and bill
— forever. Measured against live Daytona with `autoStopInterval: 3`
(2026-07-13):

| sandbox | traffic | result |
| --- | --- | --- |
| control | none | stopped at **3.0 min** |
| test | one request / 15 s | **still running at 7.0 min** (28 requests) |
| the same test box, after the requests stopped | none | stopped **3 min later** |

The third row is the control that names the cause: a node server kept running in
the box the whole time, so it's the **requests** that reset the clock, not
activity inside the sandbox.

So the **host enforces the timeout itself**. `packages/relay/src/cloud-keepalive.ts`
pauses a box whose agent has been idle for its own window, `cloud.idleStopMs`
(written at create from the effective timeout; `resolveIdleStopMs`,
`shouldIdlePause`) — the box's configured window, deliberately not the 5-min
keepalive/autopause renewal window, or we'd pause five times sooner than the key
advertises. `CloudBackend.timeoutModel` (`'inactivity'` for daytona,
`'absolute'` elsewhere) is what selects this path: **vercel and e2b are
unaffected**, since their deadlines can't be deferred by anything the box
receives, so an idle box still lapses on its own.

Two consequences worth knowing:

- The window is measured against the **agent's** idle state, not raw requests.
  A box with no agent at all (a plain `agentbox shell` box) is never
  auto-paused — we have no evidence it's unused, and an attached human is
  precisely who we must not pull the floor out from under.
- Daytona's `autoStopInterval` is still set, and still useful: it's the backstop
  for when the relay *isn't* running (laptop asleep, `agentbox relay stop`) —
  exactly when the host can't do it and no polling is resetting the clock.

Pausing (rather than stopping) is deliberate: a `linux-vm` box is frozen with
its memory, so running processes and tmux sessions survive, and every attach
path resumes a paused box automatically. A `container` box has no such pause,
which is why it gets no idle stop unless the user sets one:
`CloudBackend.pauseKeepsProcesses` says which boxes lose their processes, and a
record written before `idleStopMs` existed is idle-stopped only when its pause
keeps them, so older container boxes (recorded with the old 25-min window) are
left running too. The window is read once, at create, on the machine that
creates the box (the control box for a web, tray or manager create), and stored
on the record: changing the config later reaches new boxes only.

#### Idle stop per provider

| Provider | Idle stop by AgentBox | After | Key | Keeps memory and processes |
| --- | --- | --- | --- | --- |
| docker | `docker pause`, only past `autopause.maxRunningBoxes` running | `autopause.idleMinutes` (5 min) | `autopause.*` | yes (cgroup freeze) |
| daytona `linux-vm` | pause (host-driven) | 25 min | `box.daytonaTimeoutMs` | yes (VM freeze) |
| daytona `container` | none unless the key is set | never by default | `box.daytonaTimeoutMs` | no (stop + archive) |
| e2b | pause: session deadline lapses (`onTimeout: 'pause'`), and the host pauses past the box window | idle + `autopause.idleMinutes`; host at `box.e2bTimeoutMs` | `box.e2bTimeoutMs`, `autopause.idleMinutes` | yes (E2B pause snapshots memory) |
| vercel | session lapses (a stop with an auto-snapshot) | idle + `box.vercelTimeoutMs` (45 min), plan cap still applies | `box.vercelTimeoutMs` | no (filesystem only) |
| hetzner, digitalocean | none (no session timeout, a stopped VPS still bills) | - | - | - (pause is a poweroff) |
| remote-docker | none (the local autopause loop drives only local containers) | - | - | - |
| vz, vz-macos, vz-omarchy | none | - | - | - (pause freezes, stop saves memory) |

The two "no" rows are the ones that need care: daytona `container` gets no idle
stop by default, and vercel holds an idle box for its own session window rather
than the 5-min renewal step, so a dev server is not killed minutes after the
agent goes quiet.

### 2.0.1 Sizing

Default sandbox shape is **2 vCPU / 4 GB RAM / 8 GB disk**. Size is
`cpu-mem-disk` GB (e.g. `4-8-20`), from `--size` / `box.sizeDaytona` /
`box.size` (precedence: `--size` > `box.sizeDaytona` > `box.size` >
built-in). **Caveat:** Daytona rejects `resources` on the snapshot-resume
path, so size is fixed at **bake time**: `agentbox prepare --provider
daytona --size <spec>` bakes it into the snapshot (the snapshot name gets a
`-<cpu>-<mem>-<disk>` suffix so re-sized bakes don't collide, and the size
is recorded in `daytona-prepared.json` `extras.size` so a changed size
re-bakes — NOT folded into `contextSha256`, so live freshness checks are
unchanged). A `create --size` that differs from the baked snapshot's size
still boots but logs a loud warning pointing at `prepare … --size … --force`.
On the rare from-image create path the size is applied directly. Invalid
specs (anything other than positive integers separated by `-`) throw at
prepare time with the `4-8-20` example.

Both bake paths (`linux-vm` and `container`) always send explicit
`resources`. This matters: a snapshot created with none takes Daytona's
**1 vCPU / 1 GiB / 3 GiB** server-side default, and since `resources` is
rejected on create-from-snapshot, every box booted from it is stuck there
for the snapshot's whole life — under the box image itself, so a real
project's install step dies to an OOM kill with no other signal.

The ceiling is the Daytona **plan's** per-sandbox limit, not ours: the free
tier caps disk at 10 GB, and a larger ask is refused outright at bake time
(`Disk request 20GB exceeds maximum allowed per sandbox (10GB)`). AgentBox
restates that as the size it asked for plus the cap Daytona reported, so
`4-8-10` is the practical maximum until support raises the limit. A 10 GB
disk is the binding constraint for a large monorepo — the box image, an
in-box `pnpm install` and any DinD images all share it.

### 2.1 Workspace seeding

`seedCloudWorkspace` (`packages/sandbox-cloud/src/workspace-seed.ts`) ships
the host workspace into the sandbox:

1. `git clone --no-checkout [--depth=N] file://<hostRepo>` on the host for
   the root repo and every nested git repo (1.4). Default cap: last 200
   commits, redo at 100 if the resulting tar exceeds 20 MB. Override via
   `box.bundleDepth` / `--bundle-depth <n>` (0 = full history) (1.3).
   The clone names the host's LOCAL branches `origin/*`; each is then
   repointed at the host's own `refs/remotes/origin/<b>` (fetched at the same
   depth when the clone lacks it) or dropped when the host has none, so a
   new box does not report the host's unpushed commits as on the remote;
   `origin/HEAD` then names the host's `origin/HEAD`, its branch brought in
   the same way (`alignCloneOriginRefs`).
2. `git stash create` + `git ls-files --others` on the host capture the
   user's uncommitted changes; the stash SHA is fetched into the shallow
   clone under `refs/remotes/origin/agentbox-carryover/stash`, untracked
   files in a side-channel tar (1.5).
3. `backend.uploadFile` ships `workspace.tar.gz` (the tarred `.git/` from
   the shallow clone) + optional untracked tar.
4. In-sandbox: `rm -rf /workspace && tar -xzf workspace.tar.gz` extracts
   `.git/` into `/workspace`, then `git remote set-url origin <real>`,
   `git checkout -B agentbox/<box-name>` (materializes the working tree
   from HEAD), `git stash apply` carry-over, untar untracked.

### 2.2 Agent state split: snapshot bake + credentials volume

> **`linux-vm` caveat — volume mounts are silently ignored.** A VM sandbox
> *accepts* `create({ volumes: [...] })`, echoes the mount back in its DTO, and
> then the path simply does not exist in the guest. So the shared
> `agentbox-credentials` volume described below **does not work on VM boxes**.
> They take the per-create upload path instead — the same one Hetzner uses (it has
> no shared-volume primitive either): `ensureAgentVolumesForCloud` is told the
> volume is unusable and returns no mounts, and credentials are uploaded into
> `~/.agentbox-creds/<agent>/` at create time. The practical difference: a
> credential refresh no longer propagates to already-running boxes by rewriting one
> volume — each box gets its own copy at create. Container boxes are unaffected.

Agent state lives in two distinct places:

**Static config** (plugins, skills, marketplaces, settings, `_claude.json`,
codex `config.toml` + `prompts/`, opencode `config/`) is baked into the base
snapshot at `agentbox prepare --provider daytona` time — see `prepareDaytona` in
`packages/sandbox-daytona/src/prepare.ts`. **How** it's baked depends on the class:

- **container** — layered with Daytona's declarative builder:
  `Image.fromDockerfile(Dockerfile.box)` + `.dockerfileCommands(...)`, then
  `daytona.snapshot.create({ name, image })`. Build + register in one server-side
  operation.
- **linux-vm** — the declarative builder is unavailable (§2.0), so the seed runs
  against a *live* sandbox instead: boot the GHCR base, upload the staged
  tarballs, extract them, cold-snapshot the result. The upload+extract step is
  provider-neutral (`seedAgentStaticIntoCloudBox` in `@agentbox/sandbox-cloud`,
  built on just `uploadFile` + `exec`), so Hetzner can adopt it in place of its
  inline ssh/scp copy.

Either way the resulting snapshot
already contains `/home/vscode/.claude/`, `/home/vscode/.codex/`, and
`/home/vscode/.local/share/opencode/` populated from the host's filtered
config. Subsequent boxes boot from this snapshot — no per-create extract.

**Renewable credentials** (`.credentials.json` for claude, `auth.json` for
codex/opencode) live on a single per-org Daytona volume,
`agentbox-credentials`, mounted three times via `subpath` at
`/home/vscode/.agentbox-creds/{claude,codex,opencode}/`. The Dockerfile bakes
three symlinks (`~/.claude/.credentials.json` → the cred volume path, etc.)
so the agents find their tokens through the mount. `agentbox daytona resync
[--agent ...]` re-uploads after a host re-auth; the snapshot stays untouched.

Why split: Daytona's volumes are S3-backed FUSE mounts. Many-small-file
writes serialize on per-file S3 round-trips, so extracting a 22 MB
`~/.claude` (~2.5k files) into the volume took 10+ minutes empirically. The
snapshot is regular ext4 — bulk writes complete in seconds. The credentials
payload is tiny (handful of KB) so the FUSE penalty is irrelevant there.

Key wrinkles around Daytona's FUSE-mounted volumes (still relevant for the
credentials extract path):

- `chmod` / `chown` / `utime` all EPERM. The credentials extract uses
  `tar -xzf` into a local-fs staging dir followed by `cp -r` into the mount
  (plain `cp`, no `-p`, doesn't call chmod/utime).
- `rename(2)` returns ENOSYS. We use `cp -f` + `rm -f` instead.
- `symlink(2)` returns EPERM. Host-side staging uses `rsync -L` to
  dereference symlinks before tar.
- macOS `bsdtar` emits `._<name>` AppleDouble sidecars unless
  `COPYFILE_DISABLE=1` is set on the tar exec. We set it everywhere.

**Migration note**: the legacy per-agent volumes (`agentbox-claude-config`,
`agentbox-codex-config`, `agentbox-opencode-config`) are abandoned. Delete
them via the Daytona dashboard if you want to reclaim the space. Anyone who
published a snapshot before the static-bake change must re-run
`agentbox prepare --provider daytona` to capture the baked content. Run
`agentbox prepare` (no args) to print the current inventory of base images,
snapshots, and shared volumes across both providers — including the legacy
per-agent volumes (`agentbox-{claude,codex,opencode}-config`) the daytona
path no longer uses, as a visible reminder to clean them up.

### 2.3 Comms: the bridge relay

Cloud boxes ship the same `@agentbox/relay` binary as docker, but in
**box mode**. Inside the sandbox the relay binds `0.0.0.0:8788`
(`DEFAULT_BOX_RELAY_PORT`; override `AGENTBOX_BOX_RELAY_PORT`); the host
relay stays on `:8787` outside the box. Daytona mints a signed preview URL
pointing at the in-box port, which the host's
`CloudBoxPoller` (`packages/relay/src/cloud-poller.ts`) long-polls. The
poller drains events + parked host actions through `/bridge/poll`, runs
`executeCloudAction` for each (`packages/relay/src/host-actions.ts`),
and POSTs results back to `/bridge/action-result`. Per-box bearer tokens
(`relayToken` for the in-box agent, `bridgeToken` for the host poller)
keep the two channels isolated.

Host actions implemented today (every other method gets a clear "not
supported" error so the in-box RPC unblocks):

- `git.push` / `git.fetch` — bundle pull-back through the host's main
  repo (lets the host's SSH keys do the real push without ever sending
  them into the sandbox). On a control box there is no checkout, so the push
  goes through an empty scratch repo. The box clone is shallow, so the box
  bundles its branch against its view of the remote (falling back to its
  shallow boundary) and the host fetches the bundle's prerequisites from the
  registered origin at depth 1 before taking the bundle
  (`packages/relay/src/push-bundle.ts`).
  `git.fetch` goes the other way: the host fetches the remote (a scratch
  repo maps the remote's branches into `refs/remotes/<remote>/*` too), then
  the box's `refs/remotes/<remote>/*` are made to mirror the host's: updated,
  created and pruned to the host's view (a box ref the host's fetch refspec
  cannot produce, e.g. on a single-branch host, is never pruned); the box's
  `refs/heads/*` are never written, and its `refs/remotes/<remote>/HEAD` only
  re-pointed with the host's (or removed when left pointing at a pruned
  branch the host has no default for). Tags auto-follow: a host tag
  whose target is reachable from a remote tip but from nothing the box holds
  (`for-each-ref --merged/--no-merged`), so it rides the thin bundle with no
  prerequisite of its own (a host-local tag on such a commit does ship;
  one on a host-local branch never does); `--tags` adds the rest in a
  separate best-effort bundle; box tags move only with `--force` and are
  pruned only with `--prune --prune-tags`. Host-only local branches are not
  shipped. The bundle is thin and carries objects only: the
  box reports its remote-tracking tips, tags and HEAD, and the host bundles
  what it lacks `--not` those (`bundle create` drops a ref whose tip is
  excluded, so the refs travel separately, through `update-ref --stdin`). A shallow box that cannot take it, or lacks an old tip, gets
  a second bundle of just the still-missing remote refs, without exclusions.
  The box's fetch argv never reaches the host's git: `parseFetchFlags`
  honours `--prune`, `--prune-tags` (box tags, with `--prune`), `--tags` /
  `--no-tags`, `--force` (tags), `--dry-run` (the host's own `fetch
  --dry-run`, box untouched) and the output flags, and refuses the rest
  (exit 2). Deletes are applied in their own transaction before the
  updates, as `git fetch --prune` does, so `feature` and `feature/x` can
  replace each other. `refs/remotes/<remote>/HEAD` follows the host's
  (which git >= 2.48 re-creates on every host fetch, `followRemoteHEAD`;
  older git keeps whatever the clone set). A
  bundle fetch that fails counts every required commit as missing (a failed
  connectivity check has already written its objects), and a tag is created
  only when it peels to an object the box has. The box script reports missing
  commits by exit 3 and by a marker line on stdout; the relay goes to round 2
  on either, so a backend that loses the exit code cannot skip the retry.
  Round 2 ships the full history of every branch still missing, once. The box-side
  files are named per RPC (`/tmp/agentbox-rpc-fetch-<token>.*`), and the
  temporary object refs are dropped even when the final transaction fails
  (`packages/relay/src/fetch-bundle.ts`).
- `cp.toHost` / `cp.fromHost` — via `uploadToCloudBox` /
  `downloadFromCloudBox` from sandbox-cloud, gated by `askPrompt`. On a
  **control box** these are brokered instead of executed: the files are on the
  user's machine, so the action parks on a `HostReachQueue` for that machine's
  relay to drain, gate and run (`/admin/hostreach/*` — an SSE stream when the
  network allows one, else a long poll). With that machine offline, `fromHost`
  falls back to the custody cache a previous copy wrote and `toHost` parks in
  custody for it to land later.
- `tool.*` — brokered the same way and for the same reason: a grant is a file on
  the machine that made it and the binary it names is installed there. No
  fallback — with that machine offline the box is told, because a same-named
  binary elsewhere is a different program.
- `download.workspace` — bulk pull via `pullCloudDirContents`.
- `checkpoint.create` — shells to the host CLI's `agentbox checkpoint
  create`, which routes back through `provider.checkpoint.create`.
- `browser.open.mirror` — fire-and-forget; host opens the URL in the
  user's browser after an SSE prompt (90s TTL).

**How the host executor finds the backend.** The relay bundle carries no
`@agentbox/sandbox-*` packages (that would close a
`sandbox-daytona → sandbox-cloud → sandbox-docker → relay` dependency cycle), so
the host process injects them with `setCloudBackendLoader`. `resolveCloudBackend`
then tries, in order: the **injected loader** (built-ins only) → the legacy
computed-specifier `import()` (resolves only in the pnpm dev tree) → the
**plugin registry** (external providers, imported by absolute path, behind the
SDK-version gate) → error. The two injection sites are the CLI's spawned relay
bin, which side-loads `apps/cli/dist/cloud-backends.js` through the
`AGENTBOX_CLOUD_BACKENDS` env var set by `spawnRelay`, and the hub/control box,
which registers `apps/hub/lib/provider-importers.ts` in-process before starting
the daemon. `scripts/check-cloud-backend-wiring.mjs` guards both in CI — the
failure mode only appears in built bundles.

### 2.4 Preview URLs

Three flavors, one per use case:

- **Signed** (`backend.signedPreviewUrl`): `https://{port}-{token}.proxy.daytona.work`.
  Used by `agentbox url` / `agentbox screen` — the token is in the URL
  itself so browsers can attach via a click. Default 1h TTL, override
  with `--ttl <seconds>` up to 24h.
- **Header-token** (`backend.previewUrl`): standard preview URL + an
  `x-daytona-preview-token` header the caller attaches. Used by the
  bridge poller and the cp/upload helpers — programmatic clients that
  can set headers.
- **Per-service** (4.2): `cloud.previewUrls[port]` for every
  `services.*.expose.port` value in `agentbox.yaml`. Lets users hit
  services directly, in addition to the WebProxy URL on port 8080.

### 2.5 Snapshots

Cloud checkpoints map to Daytona snapshots
(`sb._experimental_createSnapshot`). Manifests live under
`~/.agentbox/cloud-checkpoints/<backend>/<projectHash-mnemonic>/<name>/`.
Snapshots are org-scoped + project-prefixed
(`agentbox-ckpt-<hash>_<mnemonic>-<name>`) so two projects can't collide.
`agentbox create --checkpoint <name>` provisions via
`client.create({ snapshot })` and skips workspace seeding (the snapshot
already has `/workspace`).

Per-provider default checkpoint: `box.defaultCheckpoint` is the cross-
provider fallback, `box.defaultCheckpointDocker` /
`box.defaultCheckpointDaytona` override per provider. Set via
`agentbox checkpoint set-default [--provider daytona] <ref>`.

### 2.6 Interactive attach (shell / claude / codex / opencode / code)

Daytona mints a short-lived SSH token per attach (`sb.createSshAccess(60)`).
The provider's `buildAttach` returns the SSH argv; the CLI wraps it in
`tmux new-session -A -s <session>` (or skips tmux for `--no-tmux` /
one-shot exec). `agentbox code` writes a managed block into
`~/.ssh/config` so VS Code Remote-SSH and `cursor --folder-uri` can
attach by alias.

`agentbox open` for cloud boxes reuses that SSH alias to `sshfs`-mount
`/workspace` at `~/.agentbox/mounts/<box>/` and reveal in Finder.

### 2.7 Robustness

- **Retry wrapper**: `withDaytonaRetry` (`packages/sandbox-daytona/src/retry.ts`)
  wraps every backend method. 3 attempts with 1s/2s/4s backoff, per-attempt
  timeout, typed-error-based decisions (`DaytonaRateLimitError` always
  retries; `provision` never retries on ambiguous errors).
- **CloudFront 504 fast-mode**: `CloudBoxPoller` shortens its request
  timeout to 8s for the next 5 polls after a 504, so a flaky edge
  recovers quickly (2.6).
- **Orphan cleanup**: `agentbox prune --provider daytona` lists every
  sandbox the credentials can see, cross-references local `state.json`,
  and offers to delete the ones we created (label `agentbox.name`) but
  no longer track (6.3).
- **Action expiry**: `HostActionQueue` GCs parked actions after 15 min
  so a host relay restart doesn't replay forgotten `git.push` attempts
  (6.4).

### 2.8 `carry:` block (host→box file copy)

The cloud `carry:` path is symmetric to the docker one (see `docs/features.md`
for the schema, flags, and security rationale). `uploadCarryPaths`
(`packages/sandbox-cloud/src/carry.ts`) runs in the create pipeline right
after `uploadEnvFiles` and before the supervisor launches, so the first
declared task can already see `~/.agentbox/secrets.env`, etc.

Per-entry flow:

1. Host: `tar` the source on disk into `/tmp/agentbox-carry-<i>.tar`
   (single file → `-C dirname <basename>`; directory → `-C dir .`).
2. `backend.uploadFile` ships the tar to `/tmp/agentbox-carry-<i>.tar` in
   the sandbox.
3. `backend.exec` runs one bash one-liner: `mkdir -p $(dirname dest) &&
   tar -xf … -C … --no-same-permissions --no-same-owner -m && [mv if file
   src/dest basenames differ] && [chmod -R <mode>] && [chown -R 1000:1000
   when dest is under /home/vscode] && rm -f /tmp/agentbox-carry-<i>.tar`.

Per-entry isolation (one tar per entry rather than one combined tar) keeps
arbitrary destinations safe — a failing entry never poisons the
`/workspace` seed, and the audit summary on `BoxRecord.carry` reflects
only what actually landed. The same `uploadCarryPaths` powers Hetzner
(scp over ControlMaster) and Daytona (SDK upload+exec) without per-backend
code — both already implement `uploadFile` + `exec`.

`~/` in the user-declared dest expands to `/home/vscode` host-side (never
in-box) so the path is explicit before it leaves the host — the supervisor
runs as `vscode` (uid 1000) and that's the only home we care about.

## 3. The Hetzner shape

Hetzner is structurally different from Daytona: instead of a managed
sandbox service with its own SDK + signed preview URLs, each box is a
bare Hetzner Cloud VPS reached over pure OpenSSH. No third-party agent
runs inside the box. The user owns root.

The `CloudBackend` interface is the same, but the implementation
(`packages/sandbox-hetzner/`) maps onto a small hand-rolled REST client
(`src/client.ts`) over `https://api.hetzner.cloud/v1`, plus a system
`ssh`/`scp` for everything that's not a Hetzner API call.

### 3.1 Topology + lifecycle

- **One VPS per box** (1:1, like Daytona). Default `cx23` (2 vCPU / 4 GB / 40 GB
  x86, ~€4/mo while running). Default location `nbg1`. Both configurable
  per provision request (`CloudProvisionRequest.size` / `.location`, threaded
  from the CLI by `cloudSizingProviderOptions`).
- **Per-box VM size** — set via `--size <server-type>` on `agentbox create`,
  or `box.sizeHetzner` (per-provider override) / `box.size` (generic
  fallback) in config. Precedence: `--size` > `box.sizeHetzner` >
  `box.size` > built-in `cx23`. Value is passed through as Hetzner's
  `server_type` (e.g. `cx33`, `cx43`).
- **Per-box location** — set via `--location <name>` on `agentbox create` and
  every agent command (`claude`/`codex`/`opencode`/`pi`/`openclaw`, all from the
  shared `LOCATION_OPTION` in `apps/cli/src/lib/cloud-sizing.ts`), or
  `box.hetznerLocation` in config (default `nbg1`). Precedence: `--location` >
  `box.hetznerLocation`. `--location` on a provider without locations is warned
  and ignored (`locationIgnoredWarning`). `agentbox prepare --provider hetzner --location <name>` sets the
  bake VPS location the same way.
- **Preflight validation** (`src/preflight.ts`, pure) — before any billable
  resource is created, `validateServerChoice` checks the choice against the
  live `/server_types` catalog + the base image, in order: type exists (else
  suggests non-deprecated x86 names) → x86-only (`cax*`/ARM rejected — base
  snapshots are x86) → not deprecated → the type's disk fits the snapshot's
  `disk_size` → the location offers the type (`prices[].location`). Each failure
  throws a `UserFacingError` with the fix. This runs *before* firewall/SSH-key
  creation, so a bad `--size`/`--location` never bills a half-created box.
- **Location failover** (`src/failover.ts`) — a create refused for capacity
  (`resource_unavailable` / `placement_error`, typically `412 error during
  placement` on cx23/cx33 in nbg1/fsn1) is retried in the next location of the
  same network zone (`GET /locations` `network_zone`), starting from the
  configured one. A candidate is skipped only when the type isn't offered there
  (absent from `server_types[].locations`, or deprecated there; `prices[]` as a
  fallback). Hetzner's `available` / `recommended` hints only ORDER the rest
  (available+recommended, then available, then the others), never rule one out:
  on 2026-11-27 every EU location reported cx33 `available: false` while hel1
  created it twice, so one real create per offered location is the ground
  truth. `GET /datacenters` is gone (removed by Hetzner 2026-06; it answers
  `deprecated_api_endpoint`) and is not used. The zone is never left (latency,
  price, and cx types are EU-only). The plan needs only `GET /locations`, loaded
  after the first refusal, so a normal create pays nothing; the availability
  hints come from the `/server_types` catalog the preflight already fetched. Pin:
  `cloudSizingProviderOptions` sets `providerOptions.locationPinned` only when
  `--location` was typed; the queue job carries it as its own
  `QueueJobCreateOpts.locationPinned` (hub wire: `opts.locationPinned`), never
  derived from `location`, so a clone's or a remote submitter's resolved
  location still fails over. The scaffold passes it as
  `CloudProvisionRequest.locationPinned`, and a pinned create never moves.
  Nothing is location-bound besides the server: the firewall is project-wide, the key rides cloud-init, snapshots (base and checkpoint) boot in
  any location, and a refused create makes no server. The landed location goes
  back as `CloudHandle.location` and the record's `cloud.location` stores it.
  When all candidates fail, `capacityExhaustedError` lists the locations tried
  and suggests `--size` / `box.sizeHetzner` (naming a same-vCPU/RAM type, e.g.
  the cpx sibling, that is reported available where it tried; never switched to
  automatically) plus other-zone locations offering the type. DigitalOcean has no failover: its snapshots are region-bound.
- **Provision error mapping** (`mapHetznerProvisionError`) — the create call is
  wrapped so late Hetzner errors become actionable: `resource_limit_exceeded` →
  account-limits explanation + the Hetzner Console Limits page (dedicated `ccx*`
  types trip this on new accounts). Capacity errors pass through to the
  failover. Original messages are preserved; unrecognized codes pass through
  untouched.
- **Real reported resources** — `provision` reads the actual
  `server.server_type` back from the create response and returns
  `CloudHandle.resources {cpu, memory, disk}`. The cloud scaffold stores this on
  the box record and logs `provisioned <c> vCPU / <m> GB RAM / <d> GB disk`
  (falling back to the provider's static `defaultResources` for old records).
- **Per-box ed25519 SSH key** minted at `provision` time into
  `~/.agentbox/boxes/<sandboxId>/ssh/{id_ed25519,id_ed25519.pub,known_hosts}`.
  Private key never leaves the host. Pubkey is injected via cloud-init's
  `users.vscode.ssh_authorized_keys` — explicitly NOT via Hetzner's
  SSH-keys-import API (that would make the key reusable on other VPSes).
- **Per-box Hetzner Cloud Firewall**, also minted at provision time: one
  inbound tcp/22 rule per device entry (`description: agentbox-device key=… seen=…`)
  plus a static `agentbox: SSH inbound` rule when the policy has sources (see
  "The SSH allowlist is per device" above). Outbound unrestricted. Source IP is the host's **IPv4** egress, auto-detected
  by probing in sequence over IPv4 only (api4.ipify.org → ipv4.icanhazip.com →
  ifconfig.io; an IPv6 answer is skipped); if none yields an IPv4 address, the
  call **fails loud** rather than silently opening `0.0.0.0/0`. Overrides
  differ per command and the error names only the one that applies: `create`
  takes `AGENTBOX_HETZNER_FIREWALL_SOURCE` or `--inbound open`, and
  `agentbox hetzner firewall sync` takes `--source <cidr>`. Prepare and
  control-plane deploy have no override.
- **State mapping** (`backend.state`): Hetzner `running` → `running`;
  transitional states (`starting`/`initializing`/`stopping`/`migrating`/`rebuilding`)
  all report `running` so callers don't ping-pong; `off` → `paused`
  (pause ≡ stop ≡ poweroff for Hetzner — no archive primitive); deleting
  / missing → `missing`.

### 3.2 The `prepare` flow — a one-time base snapshot

Hetzner can't build images from a Dockerfile, so `agentbox prepare
--provider hetzner` does the bake by running an install script on a
throwaway VPS, snapshotting the result, then deleting the VPS.

Flow (`packages/sandbox-hetzner/src/prepare.ts`):

1. Mint ephemeral SSH key under `~/.agentbox/hetzner/prepare-<ts>/`.
2. Detect egress IP + create a per-prepare firewall locked to it.
3. Create a temp VPS (Ubuntu 24.04, cx23, `start_after_create: true`)
   with cloud-init injecting the pubkey for `root` and clearing the
   first-login password expiry (Hetzner Ubuntu enforces it; without
   the clear, key-only SSH gets "Password change required").
4. Poll `waitForSsh` (5-min deadline).
5. scp the 10 runtime assets to `/tmp/` **sequentially** (parallel scp
   trips sshd's MaxStartups on a freshly-booted VPS).
6. Run `bash -x /tmp/agentbox-install.sh 2>&1 | sudo tee /var/log/agentbox/install.log`
   over ssh — script runs ~5-15 min, output streams through `onLog`.
7. `create_image` snapshot of the live VPS; poll until `available` (20-min deadline).
8. Persist `{base.imageId, description, createdAt, installScriptSha256}`
   into `~/.agentbox/hetzner-prepared.json`.
9. Delete VPS + firewall.

Every failure path runs cleanup of VPS + firewall (best-effort, with a
"check Hetzner dashboard manually" warning on a cleanup-failure). The
user never ends up with a forgotten €4/mo VPS due to a transient error.

**Skip-fast**: when prepared.json already records a base AND that image
is still on Hetzner AND `installScriptSha256` matches AND `--force`
wasn't passed → return the existing record without rebuilding.

The install script (`packages/sandbox-hetzner/scripts/install-box.sh`)
is a shell mirror of `packages/sandbox-docker/Dockerfile.box`: Node 24
+ Python + corepack, docker.io + the same `/usr/local/bin/agentbox-dockerd-start`
the docker provider ships, TigerVNC + noVNC + websockify + autocutsel,
Google Chrome + agent-browser + playwright + portless, Claude Code (native
installer) + Codex + OpenCode, sshd hardening drop-in, vscode user (UID
1000) with passwordless sudo. It runs on amd64 and arm64 (Ubuntu 24.04
either way): the browser is the only arch-specific step and follows
`Dockerfile.box` — Google Chrome on amd64, and on arm64 (no linux/arm64
Chrome exists) nothing baked, so the chromium resolver fetches Playwright's
Chromium on first launch. Hetzner still rejects `cax*` types because its base
snapshots are baked on x86. Order matters: all small file-install
steps run BEFORE the long package installs — a failure late in one of
those otherwise loses every install step that came after it.

### 3.3 SSH tunnel manager — the load-bearing comms primitive

`SshTunnelManager` (`packages/sandbox-hetzner/src/ssh-tunnel.ts`) owns
one persistent `ssh -fNT -M` ControlMaster per box. The socket lives at
`~/.agentbox/boxes/<sandboxId>/ssh/control.sock`. Every `backend.exec`,
`uploadFile`, `downloadFile`, `previewUrl`, `attachArgv` call reuses
that master via `-S <socket>` — no per-call SSH handshake.

- `open(boxId, vpsHost, identity)` — spawns the master, idempotent.
- `forward(boxId, remotePort) → localPort` — mints
  `ssh -O forward -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`,
  caches the local port per `(boxId, remotePort)` pair.
- `unforward(boxId, remotePort)`, `close(boxId)`, `closeAll()` — symmetric.

`previewUrl(handle, port)` calls `forward()` and returns
`http://127.0.0.1:<localPort>`. The cloud-provider scaffolding then
decorates these URLs with Portless aliases for symmetric
`<box-name>.localhost` URLs (handled provider-side, not in the
backend, so the backend stays focused on plumbing).

Because that in-box mirror owns `:443` and holds `:80` for the http→https
redirect, ctl's `WebProxy` cannot have the reserved web port on these two
providers: hetzner and digitalocean declare `webProxyPort: 8080`, which reaches
ctl as `AGENTBOX_WEB_PROXY_PORT`, is what the in-box `portless alias` points at,
and is the remote port the host forwards. Before that they raced for `:80`, the
proxy lost, and the box published a URL Portless answered with a 302 into a 404
— while still reporting ready. A restart now adopts the backend's current port
and writes it back to `cloud.webPort`, so a box created before this heals
itself.

When the host Portless proxy runs in **TLS** mode, the in-box mirror serves a
self-signed CA the box doesn't trust by default, so the in-box browser (VNC window)
and Playwright would reject `https://<box>.localhost`. The baked
`agentbox-portless-trust` helper fixes this: `startInBoxPortless` (hetzner) and
docker `create` invoke it to trust the CA in both the system store
(`update-ca-certificates`) and the box user's NSS db (`certutil`, from
`libnss3-tools`), and export `NODE_EXTRA_CA_CERTS` for Node clients. No-TLS host
proxies (the no-root `--no-tls -p 1355` fallback) serve plain `http` and skip this entirely.

### 3.4 Checkpoints

Map to Hetzner's `create_image` API (`type: snapshot`). Defaults to
**no-pause** — `create_image` works on a running server, matching
`docker commit`'s default. Optional opt-in pause (powdoff → snapshot
→ poweron) is gated on `CloudBackend.createSnapshot` signature
extension (open follow-up).

The image is of the live disk, so `createSnapshot` (hetzner and
digitalocean) runs `sudo sync` over ssh right before the image call;
without it a file written seconds earlier is missing from the restore. A
failed flush refuses the checkpoint. A powered-off box skips it.

Manifests share the same on-disk layout as Daytona:
`~/.agentbox/cloud-checkpoints/hetzner/<projectSegment>/<name>/manifest.json`.
The snapshot is labeled `agentbox.role=ckpt + agentbox.box=<sandboxId>`
for orphan discovery.

`box.defaultCheckpointHetzner` (per-provider config key) takes
precedence over `box.defaultCheckpoint` for Hetzner boxes. Set via
`agentbox checkpoint set-default --provider hetzner <ref>`.

### 3.5 DinD inside the VPS

The install script bakes `/usr/local/bin/agentbox-dockerd-start` (the same
script the docker provider ships), and the in-box bootstrap
(`agentbox-ctl bootstrap`, kicked by `createCloudProvider.create()` /
`reEnsureCloudBox()` at provision + resume) launches it before the ctl daemon.
`docker run --rm hello-world` works inside the box without any
hetzner-specific code (verified live in Phase-7 smoke).

### 3.5.1 Swap (hetzner + digitalocean, and e2b + vercel over exec)

The stock Ubuntu images both VPS providers boot carry **no swap**, and the
default `cx23` (3.8 GB) OOM-killed Claude 5-17 minutes into a run (once 5 minutes
after boot, before it did any work) while `agentbox list` kept saying
`claude:working`. Every VPS box and every `hub deploy hetzner|digitalocean`
control box now gets a `/swapfile` **at boot**, from cloud-init:

- **What:** `packages/sandbox-cloud/src/swap.ts` generates a POSIX sh script
  (`/usr/local/sbin/agentbox-swap`) that both providers' `generateBoxCloudInit`
  and `controlPlaneCloudInit` install via `write_files` and run from `runcmd`
  (first in the control box's `runcmd`, so the swap is there before the docker
  install and a `--ref` hub build). `auto` = min(RAM, 8 GiB), at least 2 GiB,
  capped at a quarter of the free disk; `vm.swappiness=10`; an `/etc/fstab` line.
- **Why boot, not the bake:** a swapfile baked into the base snapshot would add
  its size to every base snapshot and checkpoint, could not be sized to the
  server type it lands on, and boxes from a snapshot baked before the change would
  never get it. cloud-init user-data is per create, so every box gets it,
  whatever snapshot it boots from. The bake VPS (`prepare`) deliberately gets
  none, so nothing lands in the snapshot.
- **Lifecycle:** `runcmd` runs once per instance: every create, including a
  checkpoint restore (a new server from the checkpoint image). Stop/start and
  reboots keep it through the fstab line. The script is idempotent: a restored
  checkpoint already holds `/swapfile` and its fstab line, and the script only
  re-activates it. Swap that is not ours (a provider image that ships some) is
  left alone and suppresses ours.
- **Cost on checkpoints:** a checkpoint taken from a running box includes the
  swapfile's written pages (a disk snapshot can't skip a file). Only pages that
  were actually swapped out cost anything; a box that never swapped holds only
  unwritten (zero) extents, which the image compresses away.
- **Config:** `box.swap` = `auto` (default) | `off` | a size (`4G`, `2048M`;
  the unit is required). Global or project config, carried to the backend as
  `providerOptions.swap` by `cloudSizingProviderOptions` (only when not `auto`)
  and validated by `parseSwapSpec` before any billable resource exists. `off`
  still runs the script, which removes a swapfile a checkpoint carried. Control
  boxes always use `auto`. Applies to boxes created after the change; an
  existing box keeps what it booted with (run `sudo agentbox-swap <spec>` in it,
  or, on a box older than this change, the manual `fallocate` recipe).

**e2b + vercel (exec, not cloud-init):** neither has cloud-init, so the same
script is installed and run over a **root exec** by the backend itself:
`swapSetupCommand(spec)` right after `Sandbox.create` (before
`createCloudProvider` kicks the bootstrap that starts the box's
`agentbox.yaml` tasks), and `swapReactivateCommand()` at the end of
`start`/`resume` (before the resume kick). The mode is recorded in
`/etc/agentbox/swap-mode`, so a resume re-applies it with no host state; a box
restored from a checkpoint already holds `/swapfile` and the setup re-activates
it. Best-effort (`runSwapOverExec` never throws). Measured 2026-11-28:

- **e2b:** a fresh 4 GB box (no swap) running this repo's boot `install` +
  `build` OOM-killed `agentbox-ctl daemon` at ~32 min (MemAvailable 12 MB,
  Committed_AS 6.2 GB, load 70); envd's `/health` still answered and
  `getInfo` said `running`, so it looked like an idle hang. `CONFIG_SWAP=y`
  (kernel 6.1), and `fallocate` + `mkswap` + `swapon` as root worked.
- **vercel:** kernel 6.18, 4.2 GB, no swap by default; `swapon` via `sudo -n`
  returned 0 and `/proc/swaps` listed the file. A stop snapshots the filesystem
  and shuts the VM down, so the file survives but `start` must re-activate it.

**Other providers (checked, no change):**

| Provider | Swap | Why |
| --- | --- | --- |
| daytona | none | A `container`-class sandbox is a container: `swapon` would act on the shared runner kernel (if the runtime allows it at all), and the memory limit is a cgroup the sandbox can't extend. `linux-vm` has a 10 GB disk cap (fixed at bake). Size the box instead (`box.sizeDaytona`). |
| remote-docker | untouched | The user's own machine. Its swap is the user's business; AgentBox never changes it. |
| docker | untouched | Docker Desktop / OrbStack's VM (or the Linux host): not ours. |

### 3.6 Known shape differences vs Daytona

- **No shared volume primitive.** Hetzner Block Volumes are per-server,
  not shared. Daytona's `agentbox-credentials` per-org volume has no
  equivalent — agent credentials get pushed via scp at create time
  instead (see follow-ups for the wiring).
- **No signed-preview-URL primitive.** SSH local forwards are already
  loopback + auth-gated by the bridge token; `signedPreviewUrl` is the
  same as `previewUrl` for hetzner.
- **No per-attach-token primitive** (like Daytona's
  `sb.createSshAccess(60)`). `attachArgv` reuses the ControlMaster via
  `-S <sock>` — no token rotation, no SSH-token mint pressure.
- **Pause bills.** Hetzner charges ~€4/mo for stopped VPSes; pause/
  resume = poweroff/poweron. True zero-cost pause (delete-and-respawn-
  from-per-box-snapshot) is a follow-up.

### 3.7 The `agentbox hetzner` CLI surface

- `agentbox hetzner login` — interactive `HCLOUD_TOKEN` setup, validates
  via `GET /locations`, persists to `~/.agentbox/secrets.env`.
- `agentbox hetzner login --status` — masked token + source.
- `agentbox hetzner firewall sync <box> [--source <cidr>]` —
  re-detects this machine's egress and adds or replaces its own device
  entry via `setFirewallRules`, keeping every other machine's. `--source`
  pins the entry to that CIDR (automatic repairs then leave it alone) and
  refuses a world-open CIDR. The relay's
  egress watcher normally does this on its own; this is the manual path.
- `agentbox hetzner firewall show <box>` — prints current rules with their
  device labels, this machine's key, and the host's current egress IP, with
  a `WARN` line on drift.

## 3b. The Vercel shape

Vercel Sandbox is a Firecracker microVM on Amazon Linux 2023 with first-class
snapshots and `sandbox.domain(port)` public preview URLs. The shape in brief:

- **Base via snapshot, not Dockerfile.** Vercel can't build an image, so
  `agentbox prepare --provider vercel` boots a fresh `node24` sandbox, runs
  `packages/sandbox-vercel/scripts/provision.sh` (dnf deps, `vscode` user,
  agentbox-ctl + shims, Claude native installer, codex/opencode), then
  `sandbox.snapshot({ expiration: 0 })`. The snapshot id is persisted to
  `~/.agentbox/vercel-prepared.json` and every `create` boots from it.
- **No nested containers.** Seccomp blocks the namespace syscalls a container
  runtime needs (validated), so the provider passes `launchDockerd: false`;
  in-box `docker` is unavailable. Everything else (node, python, git, tmux,
  VNC, Claude Code) runs as plain processes.
- **Persistent → pause/resume for free.** Sandboxes are created `persistent:
  true` with `keepLastSnapshots: { count: 1, expiration: 0 }`. `pause`/`stop`
  call `sb.stop()` (auto-snapshot + shut down); `resume`/`start` call
  `Sandbox.get({ resume: true })`. `destroy` deletes the sandbox and purges its
  current snapshot so storage doesn't linger.
- **Preview URLs are public HTTPS.** `previewUrl`/`signedPreviewUrl` both return
  `sandbox.domain(port)` — reachable from the host browser AND from inside the
  box, so (like Daytona) the Portless in-box mirror is skipped. Max 4 exposed
  ports; we declare 8080 (WebProxy), 6080 (noVNC), 8788 (relay/ctl bridge), and
  fill the fourth slot from `agentbox.yaml`'s `expose:` ports.
- **No SSH → two attach transports** (`build-attach.ts`). The interactive PTY
  drives the host's Vercel `sandbox` CLI (`sbx exec -i`), gated on `sbx` >= 4
  (`MIN_SBX_MAJOR`) only when that `sbx` runs on Node >= 26 (`BROKEN_NODE_MAJOR`,
  read from its shebang or PATH `node`); on older Node an outdated `sbx` only
  warns. sbx 3.x bundles undici 7.26, and under Node 26 that dispatcher makes
  `fetch` skip content decoding, so every compressed response fails with
  "Sandbox API request failed … 200 OK". The update hint names the resolved
  binary and uses `pnpm add -g` for a pnpm global install. The detached `-i` pre-start
  and `logs` spawn `exec-helper.cjs` instead, which runs the command on the
  in-process `@vercel/sandbox` SDK (staged at `runtime/vercel/exec-helper.cjs`
  in the CLI and as `vercel-exec-helper.cjs` in the hub standalone), so a
  background agent start never depends on the host CLI. The `undici` floor
  (>= 7.30) keeps the in-process SDK clear of the same Node 26 bug.
- **Checkpoints store the snapshot id.** Vercel snapshots are id-addressed, so
  the provider overrides `checkpoint` to write the Vercel snapshot id into the
  cloud-checkpoint manifest's `snapshotName` field; restore boots from it.
  Caveat: `sb.snapshot()` stops the source box (it auto-resumes on next call).
- **Hard platform limits:** region `iad1` only, 32 GB fixed disk, 2048 MB RAM
  per vCPU, 45 min (Hobby) / 5 hr (Pro+) sessions.
- **Session keepalive.** The host relay (`cloud-keepalive` loop, sibling to
  auto-pause) renews a running box's session timeout while its in-box agent is
  active — holding the death-time a rolling `autopause.idleMinutes` window ahead
  of now so a long agent run isn't killed mid-work. Once idle the box is held for
  its own `box.vercelTimeoutMs` (`idleHoldMs`), not one renewal window, because a
  Vercel lapse is a stop: the auto-snapshot keeps the filesystem, not running
  processes (`pauseKeepsProcesses` returns false). The active case anchors on `now` (not the
  agent's `updatedAt`, which freezes during a long single `working` op). Bounded
  by the plan's max session (mainly benefits Pro+). Same mechanism on E2B. Uses
  `CloudBackend.renewTimeout` (vercel `extendTimeout`, e2b `setTimeout`).
  The loop seeds its tracked death-time from `cloud.sessionDeadlineEpochMs` —
  the deadline the provider last actually applied, re-written on every
  start/resume — rather than deriving it from `createdAt + sessionTimeoutMs`,
  which is stale for any box that has been paused and woken. **The session
  window is re-armed on resume** (`reEnsureCloudBox` calls `renewTimeout`): a
  woken sandbox does not come back with the timeout it was created with.

## 3c. The E2B shape

E2B Sandbox is a Firecracker microVM on Debian 12 with `Sandbox.createSnapshot`
checkpoints and public `{port}-{sandboxId}.e2b.app` preview URLs. Full
build-out status lives in [`e2b_backlog.md`](./e2b_backlog.md); the shape in
brief:

- **Base via `Template.build()` from a Dockerfile — the key differentiator.**
  Unlike Daytona's published snapshot, Hetzner's `create_image` snapshot, or
  Vercel's `sb.snapshot()` (none of which accept a Dockerfile), E2B builds
  the base image **directly from a Dockerfile**. `agentbox prepare --provider
  e2b` drives the SDK's `Template.build()` using a TypeScript-described
  template that reuses the staged docker runtime assets (Claude / Codex /
  OpenCode, agentbox-ctl, the vscode user, VNC, tmux). The resulting
  `templateId:tag` is persisted to `~/.agentbox/e2b-prepared.json` and to
  `box.imageE2b`; every `create --provider e2b` boots from it in seconds.
  The SDK PUTs every `copy()` source to GCS at once; on Node >= 26 global
  `fetch` speaks HTTP/2 and GCS resets the burst (`NGHTTP2_ENHANCE_YOUR_CALM`,
  surfaced as `FileUploadError: ... fetch failed`), so `prepareE2b` wraps the
  build in `withHttp1Uploads` (`packages/sandbox-e2b/src/upload-http1.ts`).
- **In-box docker (DinD).** Contrary to the original "same as Vercel"
  assumption, E2B's microVM grants the capabilities a container runtime needs
  (full root + `cap_sys_admin` + working namespaces, verified 2026-06-23). The
  base template bakes the docker engine and the provider passes
  `launchDockerd: true`, so `dockerd` auto-launches on create/resume (same as
  daytona/hetzner/vercel). Pulled images carry across pause/resume.
- **The session cap pauses, it does not kill.** E2B's max sandbox lifetime is a
  hard plan limit — **1 h on Hobby**, 24 h on Pro — and no amount of renewing
  gets past it. Boxes are therefore created with
  `lifecycle: { onTimeout: 'pause', autoResume: true }`, so reaching the cap
  freezes the box (filesystem **and** memory) instead of destroying it, and the
  next inbound request revives it with a fresh window. The hour mark is a brief
  stall, not a lost box. (The SDK default is `onTimeout: 'kill'` — leaving it
  there was why boxes were observed dying at exactly 60 min.)
- **Any pause must also stop the box's poller — and stop it FIRST.** Auto-resume
  means inbound traffic revives a paused box, and the relay's `CloudBoxPoller`
  long-polls every cloud box's preview URL — so a pause that leaves the poller
  running is undone within seconds. Measured 2026-08-26: `agentbox stop` on an
  e2b box read back `running` on every sample for two minutes; with the poller
  stopped first, the pause held on every sample. Both pause paths therefore stop
  the poller before pausing — the user-initiated one (`provider.pause`/`stop` →
  `stopBoxPollerOnRelay` → `POST /admin/stop-poller`, which unlike
  `/admin/forget-box` keeps the registration and status) and the host idle one
  (the keepalive loop's `stopPoller`). Ordering matters: a poll landing between
  the pause and the stop revives the box. `CloudBoxPoller.stop()` aborts the
  in-flight request rather than waiting it out — measured at **26 s** against a
  bridge that never answers, which was exactly that revival window. A later wake
  re-registers the box and starts a fresh poller, so there is no restart
  counterpart; if the pause itself fails, `provider.pause` re-registers the box
  so it does not sit unpolled.
- **Host-owned idle policy (`timeoutModel: 'inactivity'`).** E2B's raw timer is
  absolute, but our own polling holds the deadline open indefinitely, so in
  practice it behaves exactly like Daytona's inactivity window (see §3, "Idle
  handling") and the host must do the stopping itself. Measured 2026-08-26 on a
  live box: with the poller running the deadline never expired — it was pushed
  back to a full window and the box never paused on its own, across both 20 s
  and 2 s sampling, with **zero** state flips. What actually stops it is the
  keepalive, which pauses a box whose agent has been idle for a full
  `box.e2bTimeoutMs` and logs
  `cloud-keepalive: paused idle box … — e2b's own idle timer never fires while we poll it`;
  the pause then held on every subsequent sample.
- **Pause/resume is free.** `Sandbox.pause(id)` pauses; `Sandbox.connect(id)`
  auto-resumes lazily on the next op. The provider's `state()`/`get()` use
  the non-resuming `Sandbox.getInfo()` so existence checks don't wake (and
  bill) a paused sandbox. Every `Sandbox.connect` passes an explicit
  `timeoutMs`: the SDK's `connect` always posts a sandbox deadline and defaults
  it to **5 minutes**, so an auto-resumed box would otherwise wake with five
  minutes to live. `previewUrl()` is also resume-free — it constructs
  the URL locally from `sandboxId + port + E2B_DOMAIN` rather than going
  through `Sandbox.connect`.
- **Preview URLs are public HTTPS.** `getHost(port)` returns
  `{port}-{sandboxId}.e2b.app` over HTTPS with no token (verified via plain
  `curl`). Like Daytona/Vercel, this reaches the host browser AND the in-box
  bridge, so the Portless in-box mirror is skipped. The WebProxy runs on
  port 8080. Optional `network: { allowPublicTraffic: false }` (not enabled
  by default) gates the URL behind an `e2b-traffic-access-token` header;
  Task 3 leaves it public to match Vercel.
- **No SSH → SDK-streaming PTY attach.** `buildAttach` spawns
  `attach-helper.cjs`, which `Sandbox.connect`s, opens a `pty.create({ cols,
  rows, onData })` stream, and bridges stdin / stdout / `SIGWINCH` to the
  host TTY. The helper caps `timeoutMs` at **55 minutes** to leave headroom
  under E2B's 1-hour platform session cap on Hobby. This caps only the live
  PTY connection — the **box lifetime** is held open independently by the
  `cloud-keepalive` loop (see §3, "Session keepalive") while the agent works,
  so after 55 min the attach drops but the box stays alive; just reattach.
- **Checkpoints are id-addressed (same shape as Vercel).** The provider
  overrides `checkpoint.create` to call `Sandbox.createSnapshot(sandboxId,
  { name })`, store the returned `snapshotId` in the cloud-checkpoint
  manifest's `snapshotName` field, and restore via `Sandbox.create({
  template: snapshotId })`. `createSnapshot` pauses the source while
  capturing; the next op auto-resumes it.
- **Hard platform limits:** template-level resources (vCPU / RAM baked at
  `Template.build()` time via `agentbox prepare --provider e2b --size
  <cpu-mem>`; E2B has no disk knob, and a per-create `--size` that differs
  from the baked size just logs a warning — E2B rejects per-create
  resources), 1-hour session cap on Hobby / 24-hour on Pro — unextendable, but
  survived by pausing rather than killing (above) — max upload chunk constraints
  from the SDK (handled by the cloud scaffold). E2B itself runs in multiple
  regions; the SDK chooses one transparently.

## 3e. The remote-docker shape

`remote-docker` runs a box as a container on a machine the *user* supplies,
reached over SSH. It is the only provider whose "cloud" is not infrastructure we
provision — it is someone's workstation, Mac mini, or team server.

**Why it is a `CloudBackend` and not a second docker provider.** The docker
provider's load-bearing mechanism is the bind mount of the host's `.git/` into
the container at an identical absolute path: an in-box commit lands in the host
repo with no sync at all. A bind mount cannot cross a network, and everything
downstream of that assumption is equally local-only — the ctl unix socket on a
host path, `-p 127.0.0.1:0:<p>` publishing on the *laptop's* loopback,
`host.docker.internal` reaching the laptop's relay. Retargeting the docker
provider with `DOCKER_HOST=ssh://` would retarget the `docker` calls and none of
those assumptions; worse, the relay's git RPC would take the **docker** branch in
`host-actions.ts` and try to push from a `.git` that isn't there. The cloud
scaffold already solved every one of them, so the provider implements the ~14
`CloudBackend` primitives over `docker`-on-SSH and inherits `seedCloudWorkspace`,
the in-box relay + `CloudBoxPoller` bridge, git-push-by-bundle, carry, and
credential sync unchanged.

**Static agent config is seeded at create, not baked.** Every other cloud
provider bakes the host's static agent config (`stageAllAgentStatic`) into its
base snapshot during `prepare`, and the create path assumes it is there.
Remote Docker's `prepare` builds only the shared, agentless box image on the
engine — one image per engine, possibly shared with a control box — so it
declares `CloudBackend.seedsAgentStaticAtCreate`, and `createCloudProvider`
runs `seedAgentStaticForCreate` (upload + extract, narrowed to the box's own
agents) after the agent install and before the credential seed. Without it a
remote box arrived with none of `~/.pi/agent`, `~/.claude`, `~/.agents`, ….
An out-of-tree provider with the same shape opts in with the same flag.

**Transport.** One OpenSSH ControlMaster per box (`@agentbox/sandbox-core`'s
`SshTunnelManager`, shared with hetzner/digitalocean), and every docker command
runs through one chokepoint: `ssh <dest> bash -lc 'docker …'`
(`src/remote-docker.ts`). Deliberately **not** `DOCKER_HOST=ssh://`:

  1. Docker's ssh transport runs `docker system dial-stdio` on the remote, which
     needs `docker` on the **non-login-shell** PATH — precisely where OrbStack
     (`~/.orbstack/bin`) and Colima break. A macOS remote is a supported case.
  2. It opens a fresh SSH connection per `docker` invocation; create issues dozens.

The trade is that docker's argv is composed into a shell string, so every
argument is quoted (`quoteShellArgv`) — nothing in the package may build a remote
command by concatenation.

**Addressing.** The SSH destination is encoded INTO the sandbox id:

    sandboxId = "<ssh-destination>/<container>"   e.g. "buildbox/agentbox-brave-otter"

The host relay resolves a backend from a bare `CloudHandle` with no access to
config or box state, so the handle must be self-describing. Multi-host support
then falls out for free, and a box keeps working after `box.remoteDockerHost`
changes. The CLI accepts a host-qualified provider spec (`docker:<host>`,
`apps/cli/src/provider/spec.ts`) anywhere a provider name is accepted; the bare
name is what keys config and lands on the record.

**Image.** The ref IS the build-context fingerprint: `agentbox/box:<sha16>`, the
same sha the local docker provider computes. So "is this host prepared?" is
answered by asking the engine (`docker image inspect`), not by trusting a local
file that could disagree with it — and it is answered **per host**, which a
single `~/.agentbox/remote-docker-prepared.json` could never be. Ensure order:
present → pull the fingerprint-tagged GHCR image (published multi-arch, so an
amd64 remote gets amd64 from an arm64 laptop) → stream the local build context
into a temp dir on the remote and `docker build` it from there. `prepare` is
therefore **optional** (unlike the VPS providers': a remote engine can build from
a Dockerfile), and only records history for `prepare --status` / `doctor`.

The build deliberately does **not** use `docker build -` (the tar-on-stdin form).
Docker 29 dropped the classic builder, and buildx rejects a stdin context
combined with `-f` outright — `ambiguous Dockerfile source: both stdin and flag
correspond to Dockerfiles` — which killed every bake and every registry-miss
create on a current engine. Our context always names its Dockerfile
`Dockerfile.box`, so `-f` is not negotiable; the temp dir is, and it is removed
whether the build succeeds or fails.

**Checkpoints.** `docker commit` on the engine. The snapshot name carries the
host, because `deleteSnapshot`/`snapshotExists` are handed nothing but that string
(no handle) and a docker ref admits neither `@` nor `:` outside the tag:

    "<ssh-destination>#<docker-image-ref>"   e.g. "dev@10.0.0.9:2222#agentbox-ckpt-9f2a_repo:setup"

A checkpoint is bound to the engine that made it. Booting it on another machine
reads as "snapshot gone", so the scaffold prunes the dangling manifest and builds
from base rather than failing.

**Box SSH (`open` / `code`).** The box's sshd is published on the *engine's*
loopback, so no local ssh can dial it directly. Rather than hold an `ssh -L`
forward open for the alias's lifetime, the generated `~/.agentbox/ssh/config`
block uses **`ProxyJump`**: ssh hops through the engine, which dials
`127.0.0.1:<published>` itself. That is plain OpenSSH, so VS Code Remote-SSH and
sshfs work with no tunnel for AgentBox to keep alive. The published port is
ephemeral and is re-resolved on every start. This is what `Provider.sshTarget`
exists for: a provider that knows its own SSH target says so, instead of having it
reverse-engineered from the `buildAttach` argv (an inference that only holds when
the box IS the machine).

**Nested engines.** When the engine is itself an AgentBox box (the
agentbox-in-agentbox dev loop) that was created before docker boxes got
`CAP_SYS_PTRACE` (#396), its dockerd cannot bind-mount `/proc/<pid>/ns/net` for a
container init running as a different uid than the daemon. Boxes created since
carry the cap, but the workaround stays for older outer boxes. The provider detects this by asking the *engine*
(`test -f /etc/agentbox/box.env`) — not by reading its own `AGENTBOX=1`, which
would be the wrong signal, since the CLI can run in a box while the engine sits on
a real machine — and forces the box init to uid 0.

**PID 1 is tini.** `buildRunArgv` passes `--init`, the same as the local docker
provider's `runBox`, so docker's bundled tini runs as PID 1 with `sleep infinity`
as its child. Everything in a box arrives through `docker exec`, and a background
job whose exec'd shell exits first is reparented to PID 1; a bare `sleep` never
`wait()`s, so those piled up as zombies for the box's whole life (and exhausted a
`--pids-limit`). If the engine has no `docker-init` (`exec: "docker-init":
executable file not found`), provision removes the half-created container and
retries once without `--init`, logging a warning; any other `docker run` failure
is surfaced unchanged.

**No credential.** There is nothing in `secrets.env`: the provider authenticates
as the user, through their own `~/.ssh/config`, agent and `known_hosts`. Its
`providerModule` deliberately omits `ensureCredentials` / `readCredStatus`, so the
CLI and hub show no login row. A named host-alias registry
(`~/.agentbox/remote-docker-hosts.json`) driven by `agentbox remote-docker
add|update|list|doctor|remove` replaces it.

The one exception is a host **shared with a control box**. A registry entry may
carry a `connection` — the `ssh -G` expansion (host / user / port) plus an
explicit `identityFile` — and when it does, that wins over the `ssh` string at
dial time (`dialTarget`). It has to: an `~/.ssh/config` alias means whatever the
registering user's config says and nothing at all on another machine, and the hub
container has no `~/.ssh` and no agent. An entry without a `connection` behaves
exactly as before.

**Known limits.** Published ports are fixed at `docker run` (same constraint as
Vercel): a service added to `agentbox.yaml` after create is reachable through the
WebProxy but gets no direct preview URL until the box is recreated. Concurrent
boxes share the machine with no arbitration beyond `--size`. The engine is
trusted — this is a "your own machine" provider, not an isolation boundary
against that machine's owner.

## 3f. The vz shape (preview)

`vz` runs each box as a Linux VM on the user's own Mac (Apple Virtualization
framework, plan: `docs/plans/apple-vz-provider-plan.md`). It is hetzner run
locally, with the VM owned by a detached `agentbox-vz` helper per box instead of
a cloud API:

- **Kind `cloud`**, `hubRoutable: false`. The workspace is synced like any cloud
  box (bundle + stash + untracked); creates, bakes and lifecycle always go to the
  local hub (`resolvePrepareTargetKind`, `hubCanRunEngine`, `boxOwningHubIsLocal`),
  and a vz base is never shared with or adopted from a control box
  (`isShareablePreparedProvider`).
- **Box = dir** `~/.agentbox/vz/boxes/<sandboxId>/` (`vz-<10 hex>`, short so
  `helper.sock` fits the 103-byte socket limit): `disk.raw` (an APFS `cp -c`
  clone of the base, truncated to 64 GB sparse), `seed.iso` (NoCloud: fresh
  instance-id, the box's key on `vscode`, `<box>.localhost`, `box.env` minus the
  relay/bridge secrets), `vm.json`, the helper's pid/socket/log/exit files,
  `box.json` (name for `list`), `ssh/`. The helper mints a fresh MAC and machine
  identifier per dir, so clones never share an address.
- **Comms** are hetzner's: one ControlMaster per box (`SshTunnelManager('vz')`),
  exec as `vscode` under `bash -lc`, scp, `ssh -O forward` for `previewUrl`,
  `attachArgv` = ssh. The address comes from the helper (`ip` op).
- **Lifecycle**: `pause`/`resume` freeze the VM (RAM kept). `stop` is a
  **save**: resume if paused, `sudo sync` over ssh (load-bearing: a save without
  it can cold boot from a disk that lost the guest's recent writes, sshd
  included), then the helper's `save` op (pause, `state.vzvmsave`, exit). A failed
  sync, `saveSupported: false` or a failed save falls back to the guest shutdown
  (`sudo systemctl poweroff`, then VZ's stop request, then force). `start`
  spawns the helper without `--cold`: it restores the save file, or cold boots
  when VZ refuses (screen locked: VZErrorDomain 12; a macOS update; another
  user), deleting the file only once a guest runs. A restored guest gets its
  clock set from the host (`date -u -s @<epoch>`). Every save, restore and cold
  boot is a line in `<boxDir>/lifecycle.log`; a cold boot after a refused restore
  is also written to stderr (the hub log) and listed by `doctor`. `destroy`
  force-stops and deletes the dir.
- **Reconnect / recover.** Helpers are detached (`setsid`), so a hub restart
  leaves them running and `state` finds them by pid file + socket (`probeHelper`);
  the ControlMaster is reused or reopened. A pid file whose live pid is not
  `agentbox-vz run <boxDir>` (checked with `ps`; a recycled pid after a reboot)
  reads as exited, never as a wedged helper to SIGKILL. After a host reboot every
  box reads `stopped`, and the scaffold's `reconnect` -> `start` restores it.
- **Admission** (`admit`): before a create or start, host RAM minus the running
  vz VMs' memory (box and bake dirs, from the helper's `state` or `vm.json`)
  minus a reserve (20% of RAM, at least 4 GB) must hold the VM, else a
  `UserFacingError` with the numbers. Racy across parallel creates by design.
- **Size**: `<cpus>x<memGB>[x<diskGB>]` (`parseVzSize`); the disk rides the size
  string, so there is no separate `box.diskVz` key.
- **Checkpoints** (`createSnapshot`): `sudo sync`, helper `pause`, `fsync` of
  `disk.raw`, `cp -c` into `~/.agentbox/vz/checkpoints/<snapshotName>/disk.raw`
  with a `checkpoint.json`, `resume` (about 50 ms live). A stopped box's disk is
  cloned as it is, without starting it (10 ms live). The scaffold keeps the
  manifest as for every cloud. `provision({snapshot})` clones the checkpoint
  instead of the base (never shrinking it), with the usual fresh MAC, machine
  identifier and instance-id, then over ssh rewrites `authorized_keys` to the
  new box's key alone and renews `/etc/machine-id` (only the base is
  generalised). Disk only: a box from a checkpoint cold boots.
- **Prune**: `list()` names every dir under `boxes/` (a half-made one by its id),
  so `prune --provider vz` offers it. `doctor` adds disk usage per kind (bases,
  boxes and save files, checkpoints, images, bake dirs; allocated bytes, which
  count blocks a clone shares), checkpoint dirs no manifest names, boxes whose
  last start came back cold or whose helper last exited on an error, and the NAT
  lease count.
- **Bake** (`prepareVz`): Ubuntu 24.04 arm64 cloud image, checked against
  `SHA256SUMS`, converted qcow2 -> raw in-process (`qcow2.ts`; macOS has no
  `qemu-img`), cloned into a builder VM seeded root-only so `install-box.sh` gives
  UID 1000 to `vscode`; then `cloud-init clean --logs --machine-id`, `sync`, and
  one ssh session that removes the bake key and runs `poweroff` (the bake fails
  unless the guest stopped that way). The disk moves to
  `~/.agentbox/vz/bases/vz/<fp16>/disk.raw`; `<fp>` is the same runtime-asset
  fingerprint hetzner uses, so a re-run with nothing changed returns at once.
  The base is agentless and holds no host agent config
  (`seedsAgentStaticAtCreate`). A bake killed mid-way leaves a `vm` resource
  (the bake dir) that `cleanupVzBakeResources` stops and deletes.
- **Pull before bake** (`pullPublishedVzBase`, plan Phase 9): `prepareVz`, and a
  create that finds no base (`ubuntuFlavor.fetchBase`), first pull the OCI
  artifact `<box.imageRegistry>:vz-<fp16>` that `vz-base.yml` builds on an arm64
  runner without a VM (loop mount + chroot). Parts are fetched resumably into
  `~/.agentbox/vz/pulls/`, checked, written sparse into `<base>.pull/` and
  renamed into place; the record carries `pulledFrom`. A miss bakes. `--build`
  or `box.imageRegistry=""` skips the pull. Only `vz`: Omarchy and macOS bases
  are always baked on the Mac.

### vz-macos (preview)

`vz-macos` is the same package and the same backend for macOS guests
(`makeVzMacosBackend` wraps `makeVzBackend({ idPrefix: 'vzm-' })`; each backend
owns only its own id prefix, so the Linux `list`/prune never sees a macOS box).
What differs:

- **Host gate**: macOS 27 or later (the guest provisioning API); `doctor`,
  `prepare` and the helper (`unsupported_host`) refuse older hosts.
- **Bake** (`prepareVzMacos`, `macos-prepare.ts`): `latestSupportedIpsw` ->
  `downloadIpsw` into `~/.agentbox/vz/ipsw/` (kept) -> `installMacOS` -> first
  boot with a provisioned `vscode` admin (password in a 0600 file) -> over
  password SSH (`SSH_ASKPASS`) the bake key and passwordless sudo -> the darwin
  scripts (`packages/sandbox-vz/scripts/macos/`, staged to `runtime/vz/macos/`)
  run `install-macos.sh`: headless CLT, Node 24, `synthetic.conf`
  (`/workspace`, `/home`, `/run`), `/var/lib/agentbox`, time zone, Screen
  Sharing + legacy VNC, websockify + noVNC, `agentbox-ctl`, the
  `sh.agent-box.seed` LaunchDaemon, and (Phase 6) tmux built from source
  (libevent + utf8proc + tmux, pinned sha256), corepack, the Linux bases'
  git/gh/host-tool shims and agent config files, a `vscode` group, the
  login environment and an sshd `SetEnv PATH` (below). A reboot checks the
  paths, Screen Sharing, ctl, tmux and the git shim, then the generalise step (SSH host keys, the bake key, logs) and
  `shutdown -h` in one exec. `disk.raw`, `aux.img` and `hardware-model` move to
  `~/.agentbox/vz/bases/vz-macos/<fp16>/`; the record is
  `~/.agentbox/vz-macos-prepared.json`. Never shared with or adopted from a
  control box (licence).
- **Box identity**: the clone keeps `hardware-model`, gets its own `aux.img`
  clone, and has no `machine-id`/`mac`, so the helper mints new ones. The box
  key and host name ride a read-only `seed.iso` (volume `AGENTBOXSEED`) the
  seed LaunchDaemon reads at boot (`authorized_keys`, `scutil` names, instance
  id); sshd regenerates host keys at the first connection. `vm.json` has no
  `hostname`, so the helper finds the address by the box's MAC.
- **Slots**: every boot runs under `withMacosSlot` (mkdir lock
  `~/.agentbox/vz/macos-slots.lock`, pid inside, stale takeover); `vzm-*` boxes
  and macOS bakes whose helper is not exited count; a third is refused naming
  the holders, and the helper's `vm_limit_exceeded` maps to the same message.
- **Lifecycle**: `stop` is `sudo shutdown -h now` over SSH (VZ's stop request
  does nothing to a macOS guest); no in-box Portless (`startInBoxPortless` is
  absent), no DinD, no checkpoints; `listFiles` uses BSD `find`.
- **Box runtime on darwin (Phase 6)**: agentless like the Linux bases;
  `ensureAgentInstalled` runs the same recipes (claude's native installer has a
  darwin-arm64 build, codex/opencode/pi from npm). The shared recipes say
  `chown vscode:vscode` / `install -g vscode`, so the bake makes a `vscode`
  group (the user's primary group stays `staff`). macOS's `/etc/profile` and
  `/etc/zprofile` source `/etc/profile.d/agentbox.sh` (box.env, `~/.local/bin`
  first on PATH), and `/etc/ssh/sshd_config.d/100-agentbox.conf` sets PATH for
  a non-login SSH command (the attach runs under the box user's zsh, whose
  sshd default PATH has no `/usr/local/bin`). Claude Code on macOS reads its
  managed settings, CLAUDE.md and skills from `/Library/Application
  Support/ClaudeCode`, which the bake points at `/etc/claude-code`. Only
  claude, codex, opencode and pi are allowed (`assertVzMacosAgents` refuses
  the rest at create); `launchDockerd: false`. Shared in-box commands made
  BSD-safe: the credential place (`mv -fT` on GNU, `mv -fh` on Darwin), carry's
  chown (`vscode:` in place of `--reference`), the workspace wipe (`find -H`,
  `/workspace` is a symlink), the status probe's clock (`date +%s%3N` falls back
  to seconds).
- **Xcode** (`box.vzMacosXcode`, global config only): the create validates
  the host path (a `.app` with `Contents/Developer/usr/bin/xcodebuild`), adds
  a read-only virtiofs share (tag `agentbox-xcode`) to `vm.json` and records it
  in `box.json`; every boot runs `mount_virtiofs` at `/Applications/Xcode.app`,
  `xcode-select -s`, copies this Mac's licence keys from
  `/Library/Preferences/com.apple.dt.Xcode.plist` (never accepts one) and runs
  `xcodebuild -runFirstLaunch` once per Xcode version (`macos-xcode.ts`). No
  Apple ID in the box. Without a host licence the mount stays and the create
  says to run `sudo xcodebuild -license` on the Mac.
- **Live (27.2.1, 26B131)**: bake 486 s with the IPSW cached (install 204 s,
  tools 225 s), base 33 GB on disk; create 22-24 s; `agentbox-ctl bootstrap`
  5 s (launchd job, VNC up); Screen Sharing answers VNC auth on 5900 with the
  per-box password; noVNC answers through `previewUrl(6080)`; stop 6-7 s, start
  7 s.
- **Web screen**: noVNC 1.6 picks Apple's DH auth (type 30) from Screen Sharing's
  `[30, 33, 36, 2, 35]` and stops at a credentials form, so every boot patches the
  guest's `core/rfb.js` to take classic VNC auth (type 2) when no user name is given
  (`macos-novnc.ts`); the hub route then works as for the other kinds.
- **Not yet**: save/restore and checkpoints, Git LFS (not in the Command Line
  Tools), agents other than the four above.

### vz-omarchy (preview)

The same backend with a different guest (`makeVzBackend({ flavor: omarchyFlavor() })`,
`packages/sandbox-vz/src/omarchy/`): an Omarchy (Arch Linux ARM + Hyprland) desktop with
a 1920x1080 virtio-gpu screen. A `VzFlavor` (`src/flavor.ts`) carries what differs: the
provider name, the `vzo-` id prefix (so `vz` and `vz-omarchy` list only their own dirs in
the shared `~/.agentbox/vz/boxes/`), the base record (`vz-omarchy-prepared.json`), the
seed writer and the display.

- **Seed**: Omarchy has no cloud-init. `seed.iso` is plain files (`instance-id`,
  `hostname`, `box-name`, `authorized_keys`, `box.env`) on an ISO labelled `agentbox`,
  read at boot by `agentbox-seed.service` (sysinit, before NetworkManager and sshd). On a
  new instance-id it regenerates the SSH host keys and machine id when a previous instance
  ran, sets the host name, installs the box key on `vscode`, writes `box.env` and the
  `<box>.localhost` line.
- **Bake** (`prepareVzOmarchy`), three boots of one 64 GB disk, each in its own sub-dir of
  the bake dir so each gets fresh EFI variables: (1) the pinned 4.6.0 ISO on USB plus a
  `cidata` drive: Omarchy's own autoinstall (`user_configuration.json`,
  `user_credentials.json`, the bake key) with a random LUKS passphrase and a random user
  password, neither kept. The bake logs into the live ISO's serial getty, starts sshd,
  follows `/var/log/omarchy-install.log` to `installer child exited with status 0` and
  stops the VM once `/mnt` is released, before the reboot reaches the LUKS prompt. (2) The
  ISO again as the first virtio disk (the firmware boots an installed ESP before USB): a
  64-byte keyfile in a preferred pbkdf2 slot, named in the initramfs (`FILES+=`) and on the
  command line (`cryptkey=rootfs:`) through the same mkinitcpio / limine-entry-tool
  drop-ins Omarchy's deferred provisioning uses, then `limine-update`. (3) The installed
  disk alone, which must unlock unattended; `scripts/omarchy/install-box-arch.sh` runs as
  root with hetzner's runtime assets (minus `install-box.sh` and the Xvnc launcher), then
  the guest is generalised and powered off. The fingerprint is the asset context plus the
  ISO hash plus `OMARCHY_BAKE_RECIPE`. About 70 s on an M3 Max once the ISO is cached.
- **Screen**: `wayvnc` on 0.0.0.0:5900 (ufw: from `192.168.64.1` only) behind websockify +
  noVNC on 127.0.0.1:6080; `agentbox-vnc-start` is the Omarchy one. noVNC and websockify
  are not packaged for Arch Linux ARM, so they come from pinned releases. In the native
  window VZ sends Command as HID Left GUI, which Hyprland reads as Super; no helper change.
- **No lock**: Omarchy 4.6's own shell locks after 5 idle minutes (separately from
  hypridle); `VzFlavor.bootCommand` sets its `stay-awake` state file on every boot and
  restore.

### The screen, every vz kind

`nativeScreen` (a provider capability and a Box payload fact) marks the kinds with a
native window: vz-macos and vz-omarchy (a `vz` Linux box has no `display`). `POST
/api/v1/boxes/:id/display` (`show`/`hide`) and `GET /api/v1/boxes/:id/screenshot` drive the
helper through `packages/sandbox-vz/src/display.ts`; `agentbox screen --native` and the tray's
Show Screen call the route. Web VNC is the generic `/boxes/:id/vnc`; from another device the
hub serves it through its screen proxy (`app/(boxes)/lib/screen-proxy.ts`: a ticket naming
the box and the minting organization, the box's noVNC loopback port resolved again on each
request, HTTP and the WebSocket spliced to it with the box's headers cut to an allowlist, the
page CSP-sandboxed so it never shares the hub's origin). See the apple-vz plan, Phase 4.

## 4. Authentication

`agentbox daytona login` is the supported path. There is **no browser sign-in** —
it offers to open the dashboard's keys page for convenience, then prompts you to
paste a **`DAYTONA_API_KEY`**, and persists it to `~/.agentbox/secrets.env`.
`DAYTONA_ORGANIZATION_ID` is asked for **only** when the pasted value is a JWT
(it starts with `eyJ`), and there it's required — an API key doesn't need one,
since the SDK derives the org from the key. Subsequent runs read that file;
project `.env` is never harvested. First-time use of `--provider daytona`
triggers the login prompt automatically.

`agentbox hetzner login` is the analogous command for Hetzner. It
prompts for `HCLOUD_TOKEN` (Read+Write API token from a Hetzner project's
Security → API Tokens page), validates it via `GET /locations`, and
persists it to the same `~/.agentbox/secrets.env`. First-time use of
`--provider hetzner` triggers the login prompt automatically.

`agentbox vercel login` is the Vercel equivalent. Two auth modes: an **access
token** trio (`VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID`) persisted
to `~/.agentbox/secrets.env`, or the **OIDC** path (`vercel link && vercel env
pull` mints a `VERCEL_OIDC_TOKEN`; export it in your shell or add it to
`~/.agentbox/secrets.env`). Like daytona/hetzner, agentbox reads credentials
**only** from the shell env or `~/.agentbox/secrets.env` — project-local `.env` /
`.env.local` are never harvested. First-time use of `--provider vercel` triggers
the prompt automatically.

**Which to use:** OIDC is the quickest for short-lived interactive work, but the
dev token expires on a ~12h cycle and `resolveCredentials` has **no headless
auto-refresh** (a CLI-backed refresh needs an interactive `vercel` session). So
for any long-running operation — most importantly `agentbox prepare --provider
vercel`, whose base-snapshot bake can outlive a token — use the **access-token
trio**: it doesn't expire on the 12h cycle and is the practical path for
`prepare`, CI, and other headless/long jobs. Mint a token at
`https://vercel.com/account/settings/tokens`; the team id is in the team's
General settings and the project id in the project's General settings.

`agentbox e2b login` is the E2B equivalent. It prompts for `E2B_API_KEY`
(required; mint at `https://e2b.dev/dashboard?tab=keys`) and persists it to
`~/.agentbox/secrets.env`. Like the other clouds, agentbox reads the key
**only** from the shell env or `~/.agentbox/secrets.env` — project-local
`.env`/`.env.local` are never harvested. First-time use of `--provider e2b`
triggers the login prompt automatically.

## 4b. Custody, adoption and the thin-client laptop

With a control box configured, cloud-box **management** runs on the control box
(create, lifecycle, checkpoints, prune, git leasing, approvals, status) while the
**direct IO plane** stays on the laptop. That split is bridged by two things:

- **Custody** — the control box holds, metadata-addressed, what a box needs from
  either side: agent credentials, per-project seed material (`.env` + untracked),
  provider bake records, and **per-box SSH private keys** (hetzner/DigitalOcean).
  It is served under `/api/v1/custody` with a strict **two-tier** contract:
  `list` / `PUT` / `DELETE` authorize with the hub API key and their responses are
  **metadata only** (path/size/sha256/mode/mtime — never a value); the byte-read
  `GET /api/v1/custody/<path>` is the **one** value-returning route and is
  *elevated* — on a control box (password profile) it additionally requires the
  admin token, so the widely-distributed API key alone can never read a secret. On
  a plain localhost hub the hub token suffices but the byte-read is
  **loopback-peer-gated** (the localhost hub binds `0.0.0.0` for docker boxes, so a
  non-loopback byte-read is refused even with a valid token — custody bytes must not
  cross the network). The gate is fail-closed and depends on the custom server
  owning the socket and stripping any client-supplied copy of the trust header.
- **Adoption** — because the IO plane is direct, the laptop materializes a local
  `BoxRecord` for a cloud box it wants to drive, re-sourced from `GET /api/v1/boxes`
  (the payload carries every non-secret reconstruction field; tokens are re-minted
  host-side) and pulling the box's per-box SSH key from custody. A thin client with
  the API key but no admin token adopts the record and works over the SDK
  (e2b/vercel/daytona) or flags `sshKeysMissing` for an SSH provider rather than
  failing opaquely later. This is why **`secrets.env` stays on the laptop too**: the
  provider credential is needed for that direct SDK IO.
- **Web and VNC links of an adopted SSH-forward box (hetzner/DigitalOcean).** The
  control box answers `/boxes/:id/web` and `/vnc` with a forward on its own
  loopback, so the laptop resolves them itself (`boxLinksResolveOnThisMachine` in
  `@agentbox/core`): `url`, `screen` and the `ls` links ask the laptop's hub, which
  runs the cloud provider's own `resolveUrl` (an `ssh -O forward` over the box's
  ControlMaster, re-aliased onto `<box>.localhost` / `vnc-<box>.localhost`).
  Adoption gives the record the two Portless aliases and the payload's
  `vncEnabled`. The box state and the VNC password still come from the control box
  (`apps/hub/app/(boxes)/lib/adopted-links.ts`): the laptop may hold no token for
  the box's cloud project, and the password exists only in the box and in the
  control box's record, which hands it out in its own viewer URL. The laptop's hub
  keeps it on the adopted record after the first click. The Box payload's
  `sshForwardLinks` tells a client (the tray) to ask the hub on its own machine.

## 5. Known caveats

- **Destroy lag in the Daytona dashboard**: `sb.delete()` returns immediately
  and our local `state.json` clears synchronously, but the Daytona web UI
  polls slowly — the deleted sandbox keeps showing up there for ~30s. The
  resource is gone; only the dashboard is stale. Refresh the page if you
  need an immediate-consistent view. Nothing for us to fix on this side.
- **First-run Dockerfile.box build** takes ~7 min on Daytona because
  it includes Playwright + Google Chrome. Cached snapshot reuse is seconds.
  Future: ship a public snapshot to skip the cold build. Tracked as
  backlog 5.1.
- **Live stats** (`agentbox top` CPU/mem) aren't surfaced for cloud —
  Daytona's SDK doesn't expose per-sandbox metrics. We render `—` for
  every metric.
- **Daytona dashboard lag**: `sb.delete()` returns immediately but the
  UI lags ~30s. Cosmetic. (6.2)
- **A box's `agentbox-ctl download env|config|claude`** works for cloud:
  the host executor pulls the env/config files by name into the project
  (`pullCloudFilesByName`) and claude through its registered agent pull
  into `~/.claude`. On a control box every kind is brokered to the box's
  origin PC over host-reach. The host CLI's own `agentbox download env|config
  <box>` still reads a docker box only (`download <box> --with-env` is the
  cloud equivalent).
- **Login shells change a `set -e` script's exit code**: hetzner, vercel
  and e2b run box commands with `bash -lc`. There `exit N` first sources
  `~/.bash_logout`, and Debian's runs `clear_console`, which fails without a
  console; under `set -e` the script then exits 1, whatever N was (`exit 0`
  included). A script that signals with a specific exit code must `set +e`
  before its `exit`, as the fetch apply script does. The other `set -e`
  scripts the relay and sandbox-cloud send were not audited for this.

## 6. CLI surface reference (cloud-routed)

Every command below honors `box.provider` automatically. Pass
`--provider <name>` on `create` / `claude` / `codex` / `opencode` to
override per invocation.

> **Routing (2026-07).** For every **box/fleet** command in the table below —
> `create`, lifecycle, `checkpoint`, `prune`, `list`, git, services, approvals —
> the CLI no longer calls the provider inline; it goes through the hub's
> `POST/GET /api/v1/...` and the **hub's backend** invokes the `provider.*` call
> named in the "cloud path" column, against a local hub or a remote control box
> alike (the thin-CLI consolidation —
> [`hub-api-single-path-plan.md`](../docs/hub-api-single-path-plan.md)). The
> **direct IO** commands (`shell`, `cp`/`download`, `url`, `screen`, `code`,
> `open`, `attach`) still call the provider from the laptop — that is why a cloud
> box the control box created is **adopted** locally (a `BoxRecord` re-sourced from
> `GET /api/v1/boxes`, plus a per-box SSH-key pull from custody) before those work.
> See §4b.

| Command | Cloud path |
| --- | --- |
| `create` | `provider.create` (workspace seed + ctl + dockerd + VNC + agent volumes). |
| `claude` / `codex` / `opencode` | `cloudAgentCreate` + `cloudAgentAttach` over SSH+tmux. |
| `shell` (incl. `-- <cmd>`) | `provider.buildAttach('shell')` over SSH; `--name`/`--new` map sessions via `tmux ls`. |
| `cp` / `download` | `provider.uploadPath` / `downloadPath` / `downloadDirContents`. |
| `url` (incl. `--print`, `--ttl`) | Signed preview URL via `provider.resolveUrl`. |
| `screen` | Signed preview URL on port 6080 (in-sandbox VNC stack started at create+start), minted on demand by the hub's `GET /api/v1/boxes/:id/vnc`. It is never persisted: a cloud signed URL expires (default 3600s). Only providers whose preview URL is *loopback* register a Portless VNC alias (`registerHostPortlessAlias`, `cloud-provider.ts`) and so carry a static `vncUrl` on the box payload — hetzner does, daytona/vercel/e2b don't. Clients gate the affordance on `vncEnabled`, not `vncUrl`. |
| `code` | SSH alias in `~/.ssh/config` + `vscode-remote://`. |
| `open` | Reuses the SSH alias to `sshfs`-mount `/workspace`; `--unmount` tears down. |
| `wait` / `logs` (incl. `--daemon`, `-f`) | `provider.exec` (non-follow) / `provider.buildAttach('logs')` (follow). |
| `checkpoint create / ls / rm / set-default` | Provider-aware; cloud uses Daytona snapshots + on-disk manifests. |
| `inspect` / `status` / `list` | Provider-routed; cloud rows show `daytona` in the PROVIDER column. |
| `top` / `dashboard` | Cloud rows surface (no live stats / no live attach pane). |
| `prune --provider daytona` | Orphan cleanup. |

## 7. Adding a new cloud backend

Implementing `CloudBackend` (`packages/core/src/cloud-backend.ts`) is
the only work. Required:

```ts
provision, get, start, stop, pause, resume, destroy, state,
exec, uploadFile, downloadFile, listFiles, previewUrl
```

Optional (degrades gracefully):

```ts
signedPreviewUrl, attachArgv, revokeAttachToken, ensureVolume,
createSnapshot, deleteSnapshot, list
```

Compose the full `Provider` with `createCloudProvider(backend)` and export a
`providerModule` (see `packages/sandbox-core/src/doctor.ts`).

Two ways to ship it:

- **Built-in** (first-party): add one row to the `PROVIDERS` table in
  `packages/config/src/providers.ts`, then one entry to each literal-import map
  — `apps/cli/src/provider/loaders.ts` and `apps/hub/lib/provider-importers.ts`.
  Both are `Record<ProviderKind, …>`, so a missing entry is a type error. The
  relay itself needs no edit: it resolves backends through whichever of those
  maps the host process injected (see §2.3).
- **External / community plugin**: publish `agentbox-provider-<name>` built on
  `@madarco/agentbox-provider-sdk` and `agentbox plugin add` it — **no edits to AgentBox**.
  This is the recommended path for third-party clouds. See
  [`provider-plugins.md`](./provider-plugins.md).

### 7.1 Validating with the mock backend + contract tests

`@agentbox/sandbox-cloud` exports a `makeMockCloudBackend()` reference
implementation:

```ts
import { makeMockCloudBackend, createCloudProvider } from '@agentbox/sandbox-cloud';
const backend = makeMockCloudBackend();
const provider = createCloudProvider(backend);
```

The mock implements every required + optional method on `CloudBackend`,
records calls in invocation order (`backend.calls`), and lets tests
inject failures via `beforeCall` (handy for retry-wrapper testing).

The contract test suite in
`packages/sandbox-cloud/test/mock-backend-contract.test.ts` exercises:

- The full lifecycle: `provision → start/stop/pause/resume → destroy`.
- `list()` shape (`CloudSandboxSummary`).
- Stable URLs from `previewUrl` / `signedPreviewUrl`.
- `createSnapshot` / `deleteSnapshot`, `ensureVolume`.
- `createCloudProvider` composition (resolveUrl prefers signed,
  buildAttach uses attachArgv when present).
- Failure injection (so backends can validate their retry semantics).

To certify a new backend (`@agentbox/sandbox-vercel`, say): copy the
suite, swap the factory, and ensure every test still passes. Any
failure flags either a backend bug or an abstraction gap.

## 8. Where each cloud piece actually lives

| Topic | File |
| --- | --- |
| Provider abstraction | `packages/core/src/provider.ts` |
| Cloud backend interface | `packages/core/src/cloud-backend.ts` |
| Cloud provider composition | `packages/sandbox-cloud/src/cloud-provider.ts` |
| Daytona SDK shim | `packages/sandbox-daytona/src/backend.ts` |
| Vercel SDK shim | `packages/sandbox-vercel/src/backend.ts` |
| Hetzner SDK shim | `packages/sandbox-hetzner/src/backend.ts` |
| E2B SDK shim | `packages/sandbox-e2b/src/backend.ts` |
| Workspace seeding (bundle + carry-over) | `packages/sandbox-cloud/src/workspace-seed.ts` |
| Agent credential volumes | `packages/sandbox-cloud/src/agent-credentials.ts` |
| Cloud cp / download | `packages/sandbox-cloud/src/cloud-cp.ts` |
| Per-service preview URLs | `packages/sandbox-cloud/src/expose-ports.ts` |
| Host action executor | `packages/relay/src/host-actions.ts` |
| Cloud poller | `packages/relay/src/cloud-poller.ts` |
| Retry / 504 backoff | `packages/sandbox-daytona/src/retry.ts`, `cloud-poller.ts` fast-mode |
| Per-provider default checkpoint | `packages/config/src/checkpoint.ts` |
| Orphan prune | `apps/cli/src/commands/prune.ts` `--provider <daytona\|vercel\|e2b>` |
| SSH alias management | `apps/cli/src/ssh-config.ts` |
| Cloud E2E test | `apps/cli/test/cloud-e2e.test.ts` (gated on `DAYTONA_API_KEY`) |

Each provider's known caveats are documented in its own section above.
