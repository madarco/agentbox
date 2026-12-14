/**
 * `CloudBackend` — the thin SDK-level interface a cloud provider implements.
 * Just the primitives: provision a sandbox, exec, move files, lifecycle,
 * preview URLs. Everything else (relay wiring, workspace/git seeding, agent
 * config sync, the in-box supervisor, the host poller) is composed once by
 * `@agentbox/sandbox-cloud`'s `createCloudProvider(backend)` and reused by
 * every cloud backend. Adding a new cloud is then ~one file implementing this.
 */

/**
 * Persistent volume to mount into the sandbox at provision time. Backends
 * without a volume primitive ignore this field. `mountPath` is absolute inside
 * the sandbox; `subpath` (optional) mounts a subdirectory of the volume — the
 * shared-volume-per-tenant pattern.
 */
export interface CloudVolumeMount {
  volumeId: string;
  mountPath: string;
  subpath?: string;
}

/**
 * Inbound-access policy for a VPS-style box's per-box firewall (Hetzner /
 * DigitalOcean). `locked` = SSH reachable only from the host's egress IP (the
 * default); `open` = SSH reachable from anywhere (0.0.0.0/0, key-only — for
 * driving the box from a phone/other device with the laptop off); `whitelist` =
 * the host egress IP plus the extra `sources` CIDRs. `sources` holds ONLY the
 * extra whitelisted CIDRs (not the host egress, which is re-detected on each
 * sync so a host-IP drift can be merged in without clobbering the whitelist).
 * Providers without a firewall ignore it.
 */
export type InboundMode = 'locked' | 'open' | 'whitelist';
export interface InboundPolicy {
  mode: InboundMode;
  /** Extra whitelisted CIDRs (whitelist mode only); never includes the host egress. */
  sources: string[];
}

export interface CloudProvisionRequest {
  name: string;
  /** Resolved base image / snapshot ref. */
  image: string;
  /**
   * Provider-native named snapshot to provision from. When set, takes
   * precedence over `image` — the new sandbox boots from the snapshot's
   * captured filesystem state (e.g. a post-setup `/workspace`, warmed-up
   * `node_modules`, etc.). Daytona maps this to `client.create({snapshot})`.
   * Backends without snapshot support ignore the field and fall back to `image`.
   */
  snapshot?: string;
  /**
   * Agents this box is being created for, normalized and sorted.
   *
   * A backend that bakes per-agent derived snapshots (hetzner, and later
   * vercel/e2b/daytona/digitalocean) uses it to pick the matching variant from
   * its own prepared state before falling back to the agentless base. It is NOT
   * a new config key on purpose: `box.image<Provider>` is one slot and cannot
   * hold N snapshot ids, and per-variant keys would compound the known
   * cross-provider `box.image` collision. Backends with no variants ignore it.
   */
  agents?: string[];
  resources?: { cpu?: number; memory?: number; disk?: number };
  /**
   * Backend-interpreted size string. Hetzner reads it as a server type
   * (e.g. `cx33`); Daytona parses it as `cpu-memory-disk` GB (e.g. `4-8-20`)
   * and overrides `resources` when valid; Vercel parses it as a vCPU count
   * (`1`/`2`/`4`/`8`). Backends whose size is fixed at bake time (e2b) ignore
   * it here, as do backends without a size knob.
   */
  size?: string;
  /**
   * Backend-interpreted datacenter / region. Hetzner reads it as a datacenter
   * (`nbg1`, `fsn1`, …); Daytona as a region (`us`, `eu`, `us-east-1`) that
   * also selects which SDK client target is used, since `create` takes its
   * region from the client rather than a param. Other backends have a fixed or
   * account-level region.
   */
  location?: string;
  /**
   * True when `location` was asked for on this create (`--location`), not taken
   * from config or a default. A backend that fails over to another location on
   * a capacity refusal (hetzner) must not move a pinned box; it fails instead.
   */
  locationPinned?: boolean;
  /**
   * Backend-interpreted sandbox class. Only Daytona reads it: `linux-vm` (real
   * pause/resume, one region, no volume mounts) or `container` (archivable,
   * Dockerfile-buildable). The class is a property of the *snapshot* the box
   * boots from, so this is the class the caller expects — the backend still
   * derives the truth from the prepared state and records that.
   */
  sandboxClass?: string;
  /**
   * Backend-interpreted resource grouping to place the box in. Only DigitalOcean
   * reads it today (a Project name or UUID, from `box.digitaloceanProject`);
   * unset leaves the box in the account's default grouping.
   */
  project?: string;
  /**
   * Raw `box.swap` value (`auto` | `off` | a size like `4G`). Only the VPS
   * backends (hetzner, digitalocean) read it; absent means `auto`.
   */
  swap?: string;
  /**
   * SSH destination whose Docker engine runs the box. Only `remote-docker` reads
   * it — its "cloud" is a machine the user supplies, so unlike every other
   * backend it has no infrastructure of its own to place the box on and this is
   * mandatory. Resolved by the CLI from `docker:<host>` / `--remote-host` /
   * `box.remoteDockerHost`. Backends that own their infrastructure ignore it.
   */
  host?: string;
  /**
   * Max session length in ms before the backend auto-snapshots/stops the
   * sandbox. Backends that don't model a session timeout ignore it; Vercel
   * maps it to `Sandbox.create({ timeout })`.
   */
  timeoutMs?: number;
  /**
   * Extra in-box service ports (from `agentbox.yaml` `expose`) the caller wants
   * reachable via `previewUrl`. Backends with a fixed port allowance (Vercel:
   * max 4, no privileged ports) merge these into the create-time port list up
   * to their cap; backends that route all ports through one proxy ignore it.
   */
  exposePorts?: number[];
  /**
   * Backend-interpreted egress policy string. Vercel maps it to a
   * `Sandbox.create({ networkPolicy })`: `allow-all` / `deny-all` / a
   * comma-separated domain allowlist. Backends without a native egress
   * primitive ignore it (hetzner locks egress via its own firewall instead).
   */
  networkPolicy?: string;
  /**
   * Raw `--inbound` / `box.inbound` spec (`locked` | `open` | a CIDR list). The
   * VPS backends (hetzner, digitalocean) parse it via `parseInboundSpec` and
   * resolve it against the detected host egress IP to build the per-box
   * firewall's inbound sources; other backends ignore it. Absent ⇒ `locked`.
   */
  inbound?: string;
  /**
   * Extra inbound source CIDRs added to the per-box firewall on top of whatever
   * `inbound` resolves to (VPS backends only). Used for control-plane-topology
   * creates: a box the control-box VPS provisions locks to the VPS egress IP,
   * so the admin's PC egress CIDR is added here to keep direct PC→box SSH
   * working. Ignored unless the inbound mode is not `open` and the backend has a
   * per-box firewall (hetzner / digitalocean). Absent ⇒ no extra sources.
   */
  extraInboundCidrs?: string[];
  /**
   * `false` when the caller forced a local base (`--build`). Only vz reads it: with no base on
   * the Mac, a create pulls the published one unless this is false or `imageRegistry` is empty.
   */
  allowPull?: boolean;
  /** `box.imageRegistry`, the repo published bases are pulled from; empty disables pulling. vz only. */
  imageRegistry?: string;
  /** Env vars baked into the sandbox at provision time. */
  env?: Record<string, string>;
  /** Persistent volumes to attach. Backends without a volume API ignore this. */
  volumes?: CloudVolumeMount[];
  onLog?: (line: string) => void;
}

/** Opaque handle to a provisioned sandbox. `sandboxId` is persisted on the box record. */
export interface CloudHandle {
  sandboxId: string;
  /**
   * Actual resources the backend provisioned, read back from the create
   * response (Hetzner reports the real `server_type` cores/memory/disk;
   * Vercel echoes its vCPU count). Optional: backends that can't report it, and
   * older records, omit it and readers fall back to `defaultResources`.
   */
  resources?: { cpu?: number; memory?: number; disk?: number };
  /**
   * The inbound-access policy the backend applied to the box's firewall (VPS
   * backends only), persisted on the record so drift re-syncs preserve the
   * whitelist. Omitted by backends without a per-box firewall.
   */
  inbound?: InboundPolicy;
  /**
   * Daytona sandbox class (`linux-vm` | `container`), persisted on the record
   * and threaded back in so lifecycle ops can branch without an extra API call.
   * It cannot be read off the SDK's `Sandbox` (the class lives only on the
   * api-client DTO), and the two classes need different calls: a VM pauses and
   * cannot be archived; a container archives and cannot be paused.
   *
   * Absent for non-Daytona backends and for records written before the class
   * existed — `pause()` falls back to trying both.
   */
  sandboxClass?: string;
  /**
   * Public IP/host of the provisioned VM, for direct-SSH backends (hetzner,
   * digitalocean). Registered on the control plane so a PC adopting the box
   * can rebuild its SSH target without a provider API call. Omitted by
   * SDK-reached backends (e2b/vercel/daytona).
   */
  publicHost?: string;
  /**
   * Where the box actually landed, when the backend can place it somewhere
   * other than the requested `location` (hetzner's capacity failover). The
   * record stores this rather than the request.
   */
  location?: string;
  /**
   * Where the provider reports the box runs (DigitalOcean's droplet region,
   * daytona's runner target), including when no location was asked for. Shown
   * to users only: a clone replays `location`, never this, so a box made on the
   * default region does not pin its clones there.
   */
  landedLocation?: string;
  /**
   * The size the provider gave the box, with the default applied when none was
   * asked for (hetzner's server type, DigitalOcean's slug, vercel's vCPUs).
   * Shown and benchmarked only: a clone replays the asked-for `size`, so a
   * default placement does not pin its clones to today's default.
   */
  landedSize?: string;
  /**
   * The session/idle timeout (ms) the backend actually applied, when it chose
   * one itself rather than taking `CloudProvisionRequest.timeoutMs` as given
   * (daytona derives its default from the class it boots). Recorded as
   * `cloud.sessionTimeoutMs` in preference to the requested value.
   */
  sessionTimeoutMs?: number;
}

export type CloudState = 'running' | 'paused' | 'stopped' | 'missing';

export interface CloudExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CloudExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  /**
   * Per-attempt wall-clock cap. Defaults to the backend's exec default
   * (Daytona: 120s). Override for slow operations whose in-box runtime is
   * expected to exceed the default — e.g. extracting many small files into
   * a FUSE-backed volume where cp can take minutes.
   */
  attemptTimeoutMs?: number;
  /**
   * Disable retries for this call. Set when the command is not safely
   * idempotent against a still-running previous invocation — e.g. a
   * `rm -rf` + extract pipeline whose retry would race the earlier cp that
   * the SDK abandoned at the prior timeout, but which is still running
   * in-box.
   */
  noRetry?: boolean;
}

export interface CloudFileEntry {
  name: string;
  isDir: boolean;
}

/**
 * Token-authed preview URL returned by `CloudBackend.previewUrl(port)`. Some
 * providers (Daytona) gate previews with a `token` the caller must attach as
 * a header (e.g. `x-daytona-preview-token`) for any HTTP traffic that goes
 * through the proxy. Callers using the URL programmatically (the host
 * `CloudBoxPoller`, cp/upload) wire the token; the user-facing CLI `url`
 * command currently surfaces only the bare URL.
 */
export interface CloudPreviewUrl {
  url: string;
  /** Optional bearer/header token, when the backend's proxy requires one. */
  token?: string;
}

/**
 * Minimal description of an existing cloud sandbox returned by `list()`.
 * Backends report whatever they have; missing fields are best-effort. The
 * orchestrator uses the `sandboxId` for cross-reference against the local
 * `state.json` to detect orphans.
 */
export interface CloudSandboxSummary {
  sandboxId: string;
  /** User-facing sandbox name (when the backend records one). */
  name?: string;
  /** ISO-8601 sandbox creation time, when known. */
  createdAt?: string;
  /** Coarse runtime state — same vocabulary as `state()`. */
  state?: CloudState;
}

export interface CloudBackend {
  readonly name: string;

  /**
   * The end of the box's boot console, for an error about a box that stopped
   * answering (an in-box bootstrap past its time limit). Optional: backends
   * with no console to read leave it out.
   */
  bootDiagnostics?(h: CloudHandle): Promise<string | undefined>;

  /**
   * Port the in-box WebProxy binds and that the provider exposes + treats as the
   * box's "web" port (what `resolveUrl(kind:'web')` resolves and `agentbox url`
   * opens). Defaults to `CLOUD_WEB_PROXY_PORT` (80) when absent — docker/hetzner/
   * daytona reach the WebProxy on :80. Vercel rejects privileged ports (<1024)
   * and can't add ports to a running sandbox, so it sets this to a non-privileged
   * port (8080) that is exposed at create; the value is also wired to the in-box
   * ctl via AGENTBOX_WEB_PROXY_PORT so the WebProxy binds the same port.
   */
  readonly webProxyPort?: number;

  /**
   * Run the in-box file-staging chains (today: the `carry:` extract) as root
   * instead of as the box user.
   *
   * Two backends need it for different reasons. Vercel's is shell re-parsing:
   * its exec wraps a non-root command in `sudo -u vscode -H bash -lc '<cmd>'`,
   * and that extra nesting mangles the `$(...)`/`while` in the parent-chain
   * walk. E2B's — and any backend whose default exec user is unprivileged — is
   * permissions: `tar --no-same-owner` leaves the extracted files owned by
   * whoever ran the extract, and only root can then hand them to someone else,
   * so the trailing `chown` fails with EPERM.
   *
   * Declared by the backend rather than matched on `name` so an out-of-tree
   * provider plugin can opt in. Ownership stays correct under root because the
   * chown resolves the box user from `--reference=$BOX_HOME`, not a hardcoded
   * uid. Backends whose non-root path already works (hetzner, daytona) leave
   * this unset. (Daytona's reason used to be given as "its S3-backed FUSE
   * volumes reject a root chown" — that holds only for the container class. A
   * `linux-vm` mounts no volume at all; it stays unset because its exec now
   * drops to the box user like everyone else's.)
   */
  readonly stageFilesAsRoot?: boolean;

  /**
   * The host's static agent config (`~/.pi/agent`, `~/.claude`, `~/.agents`,
   * …) is NOT baked into this backend's base, so `create` must seed it into
   * every box.
   *
   * The VPS / microVM providers bake it during `prepare` (their snapshot IS the
   * base), so the create path historically assumed it was already there.
   * Remote Docker breaks that: its `prepare` only builds the shared, agentless
   * box image on the remote engine — one image for whoever uses that engine —
   * so without this a remote box arrived with none of the host's agent config
   * or skills. Declared by the backend rather than matched on `name` so an
   * out-of-tree provider with the same shape can opt in.
   */
  readonly seedsAgentStaticAtCreate?: boolean;

  /**
   * The sandbox runs on this machine (a local VM), so no control box can reach it.
   * A create ignores `controlPlaneUrl`: the box keeps host-side sync and this
   * machine's relay, and is never registered on the control box, which could not
   * drive it and would keep its record after a local destroy.
   */
  readonly hostLocal?: boolean;

  /**
   * Box user an attach must drop to, for backends whose interactive session
   * lands as root.
   *
   * Only Daytona's `linux-vm` needs it: its SSH gateway takes an opaque access
   * token rather than a unix user (`createSshAccess` has no user parameter), so
   * the session lands as whatever the sandbox execs as — root on a VM, because
   * the rootfs conversion drops the image's `USER` metadata. Left unset, the
   * tmux server and the agent inside it run as root with `HOME=/root` and never
   * see the credentials seeded into `/home/vscode`.
   *
   * When set, `buildAttach` wraps the rendered inner command in
   * `sudo -n -u <user> -H bash -lc …` so the whole session — tmux server
   * included — belongs to the box user. Backends that already land on the right
   * user (hetzner/digitalocean ssh as `vscode`, vercel/e2b select it in their
   * own attach builders, docker passes `--user`) leave it unset.
   *
   * Must agree with what `exec` does: the in-box ctl daemon is started through
   * `exec` and its socket is 0660 in a user-owned dir, so a tmux client of a
   * different user could not talk to it.
   *
   * A method rather than a flag because it is per-box, not per-backend: Daytona
   * needs it for `linux-vm` and must NOT wrap its `container` class, which
   * already lands as the box user. Return undefined to leave the session alone.
   */
  attachRunAs?(h: CloudHandle): string | undefined;

  provision(req: CloudProvisionRequest): Promise<CloudHandle>;
  /** Resolve an existing sandbox by id; null when it no longer exists. */
  get(sandboxId: string): Promise<CloudHandle | null>;
  /**
   * Optional: enumerate every sandbox the configured credentials can see.
   * Used by `agentbox prune --provider <name>` to surface orphans. Backends
   * without a list primitive omit it and prune falls back to "nothing to
   * report".
   */
  list?(): Promise<CloudSandboxSummary[]>;

  start(h: CloudHandle): Promise<void>;
  stop(h: CloudHandle): Promise<void>;
  /** Pause semantics: cold storage (Daytona archive); backends without pause map it to stop. */
  pause(h: CloudHandle): Promise<void>;
  resume(h: CloudHandle): Promise<void>;
  destroy(h: CloudHandle): Promise<void>;
  state(h: CloudHandle): Promise<CloudState>;

  exec(h: CloudHandle, cmd: string, opts?: CloudExecOptions): Promise<CloudExecResult>;

  uploadFile(h: CloudHandle, localPath: string, remotePath: string): Promise<void>;
  downloadFile(h: CloudHandle, remotePath: string, localPath: string): Promise<void>;
  listFiles(h: CloudHandle, remoteDir: string): Promise<CloudFileEntry[]>;

  /** Token-authed public URL for an exposed in-box port. See `CloudPreviewUrl`. */
  previewUrl(h: CloudHandle, port: number): Promise<CloudPreviewUrl>;

  /**
   * Optional: invalidate whatever cached transport state powers a previous
   * `previewUrl(h, port)` and mint a fresh one. Used by the host
   * CloudBoxPoller when the in-process URL stops responding (e.g. an SSH
   * `-L` forward whose ControlMaster died after a host sleep/wake) — without
   * this hook the poller would back off forever against a dead local port.
   *
   * Backends whose preview URL is permanent (Daytona's CloudFront alias)
   * omit this and the poller treats a connection error as a transient blip
   * to back off on. Backends that own the transport (Hetzner's SSH tunnel)
   * implement this to tear down + reopen the master and re-mint the
   * forward. Implementations MUST NOT silently return the same URL — return
   * the new one (which may differ from the prior URL).
   */
  refreshPreviewUrl?(h: CloudHandle, port: number): Promise<CloudPreviewUrl>;

  /**
   * Re-establish host→box reachability when establishing a connection fails for
   * a reason the backend can self-heal. Today only Hetzner implements it: a host
   * egress-IP change locks the per-box Cloud Firewall, so this re-syncs the
   * firewall to the current egress IP — but ONLY when it actually changed (else
   * `{ changed: false }`, so the caller surfaces the original error). The CLI
   * calls it ONLY on a connection-ESTABLISHMENT failure (`recover`, the initial
   * attach connect), never on a mid-session drop (a checkpoint stops the box —
   * not an IP change). Backends with public URLs / no host transport omit it.
   */
  repairReachability?(h: CloudHandle): Promise<{ changed: boolean; detail?: string }>;

  /**
   * Apply an inbound-access policy to the box's per-box firewall (VPS backends
   * only — `agentbox inbound <box>`). The backend detects the host egress IP
   * (for `locked`/`whitelist`), resolves the policy into the firewall source
   * list, applies it (no reboot), and returns the applied CIDRs for logging.
   * Backends without a per-box firewall omit it → the CLI reports "not
   * supported for provider X".
   */
  setInbound?(h: CloudHandle, policy: InboundPolicy): Promise<{ sources: string[] }>;

  /**
   * Browser-bound signed preview URL with the auth token embedded in the URL
   * (no header needed). Used for `agentbox url` / `agentbox screen` — anywhere
   * the host hands the URL off to a browser. Distinct from `previewUrl()`
   * because the two token kinds are not interchangeable on Daytona: standard
   * tokens go in `x-daytona-preview-token`; signed tokens are baked into the
   * URL itself and can't be swapped for a header value. `expiresInSeconds` is
   * provider-clamped (Daytona: 1s–86400s).
   *
   * Optional: backends without a signed-URL primitive omit this and callers
   * must surface a header-token workaround (today: error out clearly).
   */
  signedPreviewUrl?(
    h: CloudHandle,
    port: number,
    expiresInSeconds: number,
  ): Promise<CloudPreviewUrl>;

  /**
   * Optional: SSH connect argv for an interactive attach. Returns argv where
   * `argv[0]` is the program (e.g. `'ssh'`) and the rest are connection args
   * (user@host, options). `@agentbox/sandbox-cloud`'s `buildAttach` appends a
   * `-t '<inner-command>'` to run the right thing inside the sandbox (a tmux
   * session, a log tail, …). Async because most backends mint a short-lived
   * SSH token per call. When absent, `sandbox-cloud` falls back to an
   * exec-driven tmux pump.
   */
  attachArgv?(h: CloudHandle): Promise<string[]>;
  /** Optional: best-effort cleanup of a token minted by `attachArgv`. */
  revokeAttachToken?(h: CloudHandle, argv: string[]): Promise<void>;

  /**
   * Optional: get-or-create a persistent volume by name and return an opaque
   * id that callers thread into `CloudProvisionRequest.volumes[i].volumeId`.
   * Backends without a volume API omit this; callers detect the absence with
   * `typeof backend.ensureVolume === 'function'` and degrade gracefully (e.g.
   * fall back to per-sandbox seeding).
   */
  ensureVolume?(name: string): Promise<{ volumeId: string }>;

  /**
   * Optional: capture the running sandbox's filesystem into a named provider
   * snapshot. Daytona maps this to `sb._experimental_createSnapshot(name)`
   * (the only SDK method that captures live state). The resulting snapshot
   * becomes a separate org-scoped artifact that future `provision()` calls
   * can boot from via `CloudProvisionRequest.snapshot`. Names must be unique
   * within the provider's namespace — callers usually prefix them with a
   * project-hash to avoid collisions.
   *
   * Backends without a snapshot primitive omit this; the cloud provider's
   * `checkpoint.create` then throws a clear "not supported" error.
   */
  createSnapshot?(h: CloudHandle, snapshotName: string): Promise<void>;

  /**
   * Optional: delete a named provider snapshot. Idempotent — a missing
   * snapshot must resolve cleanly without throwing (matches the
   * `destroy()` "already gone" semantics).
   */
  deleteSnapshot?(snapshotName: string): Promise<void>;

  /**
   * Optional: report whether a named provider snapshot is still bootable.
   * Used to detect a stale cloud-checkpoint (the snapshot expired or was
   * deleted out-of-band) *before* a `provision()` would 410 on it — so the
   * caller can prune the dangling local manifest and re-ask the setup wizard
   * instead of crashing mid-create. Must return `false` (never throw) for a
   * missing / deleted / failed snapshot, and `true` only for one that can
   * actually boot a sandbox.
   */
  snapshotExists?(snapshotName: string): Promise<boolean>;

  /**
   * Optional: bring up a `portless` proxy *inside the sandbox* that mirrors
   * the host's Portless setup, so `https://<boxName>.localhost` resolves to
   * the same content from both the host browser and the in-box browser.
   *
   * Only meaningful for backends whose `previewUrl()` returns a loopback URL
   * (Hetzner — the host is reached via `ssh -L 127.0.0.1:<ephemeral>`). Cloud
   * backends that surface a public URL (Daytona) omit this; their URL is
   * already reachable from both sides.
   *
   * `proxyPort` + `tls` should match the host's portless mode so the URL is
   * literally identical on both sides; `webPort` is the in-box port to alias
   * to (the cloud WebProxy listens here).
   *
   * Best-effort: a failure logs but does not break create/start. Idempotent
   * — a portless proxy already up on the port should be reused.
   */
  startInBoxPortless?(
    h: CloudHandle,
    opts: { boxName: string; proxyPort: number; tls: boolean; webPort: number },
  ): Promise<void>;

  /**
   * Optional: push the sandbox's session-timeout death-time forward so an
   * actively-working in-box agent isn't killed when the create-time timeout
   * elapses. The host renewal loop (`@agentbox/relay` cloud-keepalive) calls
   * this while the agent is active, anchoring the death-time at
   * `lastActivity + window` (window = the autopause idle threshold).
   *
   * Both an absolute `targetDeadlineEpochMs` AND the host's tracked
   * `currentDeadlineEpochMs` are passed because the SDKs differ:
   *   - vercel: `sb.extendTimeout(ms)` is ADDITIVE and the remaining time isn't
   *     readable, so the backend extends by `targetDeadlineEpochMs -
   *     currentDeadlineEpochMs` (the host owns the deadline bookkeeping).
   *   - e2b: `Sandbox.setTimeout(ms)` SETS the TTL to `ms` from now, so the
   *     backend uses `targetDeadlineEpochMs - Date.now()` and ignores
   *     `currentDeadlineEpochMs`.
   * Both clamp the computed duration to `>= 0`.
   *
   * The host only calls when `target > current`, so this never shortens a
   * session. Plan-cap rejection (Hobby ~45m, Pro+ ~5h) MUST surface (throw or
   * no-op) — the host loop swallows it and lets the box lapse at the cap.
   * Backends without a renew primitive omit this; the loop detects the absence
   * with `typeof backend.renewTimeout === 'function'` and skips the box.
   */
  renewTimeout?(
    h: CloudHandle,
    targetDeadlineEpochMs: number,
    currentDeadlineEpochMs: number,
  ): Promise<void>;

  /**
   * How the provider's session timeout behaves — which decides who stops an
   * idle box.
   *
   *   - `absolute` (default): the timeout is a deadline. It expires on its own
   *     schedule and nothing the box RECEIVES defers it, so an idle box lapses
   *     by itself once the host stops renewing. vercel + e2b.
   *   - `inactivity`: the timeout is an idle window that ANY request to the
   *     sandbox resets. daytona.
   *
   * The distinction is load-bearing, not cosmetic. The host relay long-polls
   * every cloud box's preview URL continuously (`CloudBoxPoller`), and on an
   * inactivity-model provider that traffic is itself activity — it resets the
   * clock on every poll, so the box NEVER lapses and an idle one bills until
   * something stops it. Measured on Daytona 2026-07-13: an untouched sandbox
   * (autoStopInterval=3) stopped at 3.0 min, while an otherwise identical one
   * receiving a request every 15 s was still running at 7 min and only stopped
   * 3 min after the requests ceased.
   *
   * So for `inactivity` backends the host must do the stopping itself: the
   * keepalive loop pauses a box whose agent has been idle for a full window,
   * rather than waiting for a lapse that will never arrive.
   */
  readonly timeoutModel?: 'absolute' | 'inactivity';

  /**
   * Do running processes survive this box's pause (or the provider's own
   * session lapse)? Absent means yes. `false` where a pause is really a stop:
   * a daytona `container` archives (filesystem only), and a vercel lapse
   * snapshots the filesystem and shuts the VM down. The keepalive loop never
   * idle-stops such a box unless its record carries an explicit
   * `cloud.idleStopMs`, and holds an idle one for its full session window rather
   * than the short renewal window.
   */
  pauseKeepsProcesses?(h: CloudHandle): boolean;

  /**
   * Set when the backend's `attachArgv` transport allocates a terminal for a
   * SHELL session but not for an EXEC one — i.e. passing a remote command costs
   * you the TTY.
   *
   * Daytona's SSH gateway does exactly this (measured 2026-07-13):
   *
   *     ssh -tt <token>@ssh.app.daytona.io 'tty'   ->  not a tty
   *     ssh -tt <token>@ssh.app.daytona.io          ->  /dev/pts/1
   *
   * Interactive attach can't live with that — `tmux attach` exits immediately
   * with no terminal, which the wrapper reads as the box dropping, so it
   * reconnects into the same instant failure. `buildAttach` therefore drops the
   * remote command for these backends and sends it as `AttachSpec.initialInput`
   * instead, connecting to a plain login shell that does get a terminal.
   *
   * Only interactive attach is affected. Detached session-creation and `logs`
   * pass a command deliberately and want no TTY, so they keep the exec form.
   */
  readonly attachExecLacksTty?: boolean;
}
