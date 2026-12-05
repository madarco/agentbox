# Apple Virtualization provider (`vz`): Linux, macOS and Omarchy boxes on the Mac: plan

Status: **accepted** (2026-12-05; the owner's decisions are in §12). Design only; no product code ships with this
doc. Phase 0 gates the rest. Its Linux half is done (§3); the macOS, Omarchy, disk-load and process-context
items are still open, and the macOS guest waits for this Mac's move to macOS 27.

Related: [`cloud-providers.md`](../cloud-providers.md) (the hetzner and remote-docker shapes this reuses),
[`architecture.md`](../architecture.md), [`create-and-checkpoints.md`](../create-and-checkpoints.md),
[`provider-plugins.md`](../provider-plugins.md), [`hub-api-single-path-plan.md`](../hub-api-single-path-plan.md),
[`agents.md`](../agents.md). The ControlClaw draft this replaces for AgentBox:
`ControlClaw/controlclaw/docs/plans/agentbox-mac-runtime.md` (and its `mac-desktop-app.md`), reviewed in §9.

Legend: **[T]** tested on the owner's Mac while writing this plan (M3 Max, 96 GB, macOS 26.7.3); **[D]** read in
Apple's documentation, a WWDC session, an Apple forums answer from DTS, or a project's own source or licence,
on 2026-12-05; **[I]** inferred, not confirmed; unmarked = design.

## 1. Summary

A new local provider runs each box as a virtual machine on the Mac, through Apple's Virtualization framework
(VZ). Three guest kinds share one helper and one backend:

| | `vz` (Linux) | `vz-macos` | `vz-omarchy` |
| --- | --- | --- | --- |
| Guest | Ubuntu 24.04 arm64, headless, Xvnc desktop as on hetzner | macOS with its desktop | Arch Linux ARM with Omarchy's Hyprland desktop |
| Base | `prepare` boots Ubuntu's arm64 cloud image and runs the shared install script | `prepare` installs Apple's IPSW and runs a darwin install script | `prepare` installs from Omarchy's pinned aarch64 ISO |
| Running at once | memory only | **2**, enforced by VZ and Apple's licence | memory only |
| In-box docker | yes (a Linux kernel per box) | no | yes |
| Who it is for | coding boxes without Docker Desktop, a kernel per box, cheap save/restore | Xcode, iOS and Mac work, Apple apps | a Linux desktop to watch or drive |

The shape is the hetzner shape, run locally: a VM per box, a per-box SSH key, all comms over one OpenSSH
ControlMaster, a workspace seeded by git bundle + stash + untracked tar, a baked base. So the backend is a
`CloudBackend` composed by `createCloudProvider`, and it inherits the relay bridge, git-push-by-bundle,
credential sync, carry, multi-repo and checkpoint manifests unchanged. The new code is local and small. A Swift
helper owns each VM, APFS clones replace cloud snapshots, and VZ save/restore replaces a cloud's pause.

On this Mac [T] an APFS clone of the base disk takes 4 ms, a fresh box answers SSH 7.9 s after the clone, pause
and resume take under a millisecond, and a saved box restores and answers SSH in 1.3 s. Linux boxes are cheap to
build. macOS boxes are not: AgentBox assumes a Linux box in hundreds of places, and that work will likely cost
more than everything else in this plan together.

## 2. What VZ allows (the facts the design rests on)

| Fact | Source |
| --- | --- |
| A VM lives in an XPC service owned by the process that created it. No API lets another process adopt or stop it; when the owner dies the system tears it down "with no guarantees about the timeline". So one process must own each VM for its whole life. | [D] DTS, developer.apple.com/forums/thread/850709 |
| The `com.apple.security.virtualization` entitlement is unrestricted. An ad-hoc signed binary with it boots VMs. No Developer ID, no Apple approval. Bridged networking (`com.apple.vm.networking`) is restricted, so we use NAT only. | [D] Apple docs; [T] `swiftc` + `codesign -s -` |
| A launchd agent or a process in the user's login session can run VMs. A LaunchDaemon cannot use save/restore: save files are encrypted with a per-user key in the keychain. | [D] forums/thread/786363; Paddock `docs/limits.md` |
| At most **two** macOS guests run at once; the third `start` fails with `VZErrorVirtualMachineLimitExceeded`. Linux guests have no fixed limit. On macOS 26.5 a slot can stay held after a guest-initiated shutdown until the host reboots. | [D] forums/thread/845455, /830119 |
| macOS SLA §2B(iii): up to two virtual copies, for software development, testing during development, macOS Server, or personal non-commercial use. No service bureau or time-sharing. | [D] apple.com/legal/sla, macOS Tahoe |
| `saveMachineStateTo` / `restoreMachineStateFrom` exist since macOS 14 for Linux and macOS guests. Save needs a paused VM; restore needs the same configuration (machine identifier, devices). A save file can be restored only by the same Mac and user. Restore fails while the screen is locked. | [D] Apple docs, WWDC23 10007, Paddock |
| macOS 27 adds `VZMacGuestProvisioningOptions` (user, password, auto-login, Remote Login) passed at first start. It needs macOS 27 on the host **and** the guest. Known problems: it fails if the guest user name equals the host's, and the licence/welcome screens can reappear on the next boot. | [D] WWDC26 224, forums/thread/834397, Paddock |
| Hosts on macOS 15 and 26 cannot use that API. There, Lima 2.1+ (Apache-2.0) and Lume `--unattended` (MIT) make unattended guests by patching the guest's Data volume offline (user record, Setup Assistant done markers, auto-login, a LaunchDaemon), with no GUI. This plan builds on the 27 API and keeps the offline patch as a note for users still on 26 (§6.2). | [D] lima `pkg/guestpatch/macos`, trycua/cua `MacOSOfflineSetupPatcher.swift` |
| NAT (`VZNATNetworkDeviceAttachment`) puts every VZ guest of every app on 192.168.64.0/24, leases in `/var/db/dhcpd_leases` for 24 h, about 250 addresses. The host reaches guests directly; guests reach the host at 192.168.64.1. macOS 26 adds `VZVmnetNetworkDeviceAttachment` for custom, isolated networks. | [D] tart FAQ, Apple docs; [T] |
| virtiofs (`VZVirtioFileSystemDeviceConfiguration`) works for Linux and macOS guests; uid/gid are not mapped. vsock (`VZVirtioSocketDevice`) works for both. | [D]; [T] for Linux |
| Disk images: raw or ASIF (macOS 26). Clones are `clonefile` on the same APFS volume. Linux guests on virtio-blk have reported ext4/btrfs corruption under some caching modes (UTM #5919); NVMe is the usual workaround. | [D] |
| Linux guests get only 2D virtio-gpu: Hyprland draws with llvmpipe. Omarchy 4.0.1 ran this way in a Lume VZ VM, with no sound (`CONFIG_SND_VIRTIO` off). | [D] cua.ai run-omarchy-arm64 |
| Omarchy 4.5 (Nov 2026) ships its first official aarch64 ISO, marked experimental, alongside native Apple Silicon installs built on Asahi. Try Omarchy runs on QEMU + HVF, not VZ. | [D] Omarchy v4.5.0-rc1 release notes, omacom/try-omarchy |
| No public headless display API: a VM's screen is `VZVirtualMachineView`, an NSView. tart's `--vnc-experimental` uses the private `_VZVNCServer`. | [D] |

Licences of the tools we read but do not ship [D]. tart, now `openai/tart`, is FSL-1.1-ALv2 and forbids a
"Competing Use", so AgentBox neither bundles nor drives it. Lima and Paddock are Apache-2.0, Lume is MIT, UTM is
Apache-2.0 with a GPL QEMU inside, and Apple's `container` is Apache-2.0. We may read and copy from these
permissive ones if we keep their notices.

## 3. Phase 0 results so far (Linux) [T]

A 200-line Swift launcher (one VM per process, signals for stop/pause/save) and a stock Ubuntu 24.04 arm64 cloud
image with a NoCloud seed. Scripts and the full table: `/Users/marco/Projects/AgentBox/tmp/vz-poc/` (`RESULTS.md`).

| Measure | Result |
| --- | --- |
| Compile + ad-hoc sign the helper | 2.6 s with the Command Line Tools' `swiftc` |
| APFS clone of the 3.5 GB base | 4 ms |
| Clone to SSH ready, first boot, cloud-init done | 7.9 s (DHCP lease at 3.8 s) |
| Pause / resume | under 1 ms each |
| Save (4 GB idle VM) / restore to SSH | 1.1 s, 220 MB / 1.3 s; processes, /tmp and a virtiofs mount survive |
| virtiofs + git | commit and `git worktree` on the share work; guest writes land as the host user |
| `agentbox-ctl` on Node 24 linux-arm64 | `validate`, `daemon`, `status` work; a service answered through `ssh -L` |
| Guest to host | 192.168.64.1 reaches a host listener bound to 0.0.0.0 |

Two findings change the design. Ubuntu's DHCP client identifies itself by DUID, so a MAC lookup in
`/var/db/dhcpd_leases` never matches (§5.3). And every VZ app on the Mac shares the NAT subnet; another app's VM
already held 192.168.64.2.

## 4. Where it fits

### 4.1 A built-in provider, not a plugin

Built in, as `packages/sandbox-vz` (TypeScript `CloudBackend`) plus `native/vz-helper` (Swift source), with
three rows in `PROVIDERS` and the usual entries in `apps/cli/src/provider/loaders.ts` and
`apps/hub/lib/provider-importers.ts`. A plugin on `@madarco/agentbox-provider-sdk` could hold the Linux backend,
but macOS guests need changes in core packages anyway (ctl on darwin, agent install recipes, the box user's
home path, §6.3), and the helper binary has to ship and be signed with the CLI. The rows are hidden on anything
but darwin-arm64.

**Three provider names, one package.** `vz`, `vz-macos` and `vz-omarchy` get their own descriptor rows because
their capabilities differ (`dind`, `vnc` source, `checkpointReboots`) and their bases, default checkpoints and
sizes must not collide: `box.imageVz` / `box.defaultCheckpointVzMacos` fall out of the existing per-provider
key generation. A single `vz` with an `--os` flag would put three bases behind one key, the
`box.image` cross-provider collision we already hit once. (Decided, D1.)

Descriptor (Linux): `kind: 'local'`, `hubRoutable: false` (only the hub on this Mac can run it, like docker),
`bake.required: true`, `checkpoints: true`, `checkpointReboots: false`, `ssh: true`, `persistentSsh: true`,
`directBoxSsh: true`, `inbound: false`, `prune: true`, `vnc: true`, `dind: true`, `pauseSemantics: 'freeze'`.
`vz-macos` differs in `dind: false`.

### 4.2 The helper: our own Swift binary, one process per VM

`agentbox-vz` is a small Swift program. The PoC is 200 lines; with macOS guests, the window and the control
socket I expect about 1,500 [I]. We do not drive an existing CLI.

- tart's licence forbids it (§2).
- Lima's licence is fine and its Linux support is mature, but it brings its own model: automatic port
  forwarding, host home mounts, `~/.lima`, its own clones and snapshots, and no save/restore on vz. Its macOS
  guests are experimental, and every lifecycle call would be a `limactl` subprocess we cannot extend. We read
  its offline macOS patcher instead (§6.2).
- Lume serves an unauthenticated HTTP API on `localhost:7777` that any local process can use to run commands in
  its VMs. I would not install that on a user's Mac.

**One process per VM** (`agentbox-vz run <boxDir>`), not one daemon for all VMs, and not a LaunchAgent in
`agentbox-tray` as the draft had it:

- VZ ties a VM to its owning process (§2), so a crash in one owner takes down one box, not every box.
- No launchd install, no XPC protocol, no version skew between a long-lived daemon and the CLI that updated
  under it: each box runs the helper version it was started with.
- The hub worker spawns it detached (`setsid`, stdio to `<boxDir>/helper.log`), so a hub restart leaves VMs
  running; `reconnect` finds them by pid file + socket. A host reboot kills them, and `recover` restarts them
  (restoring saved state where there is one).
- Each helper listens on `<boxDir>/helper.sock` (0600) for line-delimited JSON: `state`, `ip`, `pause`,
  `resume`, `save` (pause, save, exit), `stop` (guest request, then force), `show` (open a window, §8),
  `slots`. The TypeScript backend is the only client.

**Shipping it.** The owner chose the first of these two options (D2):

1. **Build at `prepare` (chosen).** The npm package ships `native/vz-helper/*.swift`; `prepare --provider
   vz*` runs `swiftc -O` and `codesign -s - --entitlements` into `~/.agentbox/vz/bin/agentbox-vz-<sha>`, keyed
   by the source hash. 2.6 s on this Mac [T]. Needs the Command Line Tools, which Homebrew and git on macOS
   already require. Nothing native in CI, nothing to notarize, no prebuild per macOS version.
2. **Prebuilt (not chosen).** An optional dependency `@agentbox/vz-helper-darwin-arm64` with a Developer ID signed,
   notarized binary, the way `node-pty` ships prebuilds. Needs signing in the release flow.

The helper is a second native exception next to `node-pty`, which `CLAUDE.md` should name.

### 4.3 The hub drives it

All work runs behind `/api/v1` and the hub's queue worker (`hub-api-single-path-plan.md`): `prepare` through
`runPrepare`, create, lifecycle, checkpoints and the window through existing routes. The hub is a node daemon in
the user's login session, which is the context VZ needs (§2), and it is the process that spawns helpers. The CLI
never calls the helper itself. A remote control-box hub cannot run `vz` boxes (`hubRoutable: false`); a later
`vz:<host>` spelling over SSH to a Mac mini, as `docker:<host>` does, is in §11.

## 5. Linux boxes (`vz`)

### 5.1 Base and bake

`agentbox prepare --provider vz`, in the hub worker:

1. Download Ubuntu's `noble-server-cloudimg-arm64.img`, check it against `SHA256SUMS`, and convert the qcow2
   to a sparse raw disk. macOS has no `qemu-img`; the PoC's 60-line converter works.
2. Boot a builder VM from an APFS clone of it with a NoCloud seed (`hdiutil makehybrid -iso -joliet
   -default-volume-name cidata`) that installs the builder key.
3. scp the runtime assets and run the **same install script as hetzner and digitalocean**
   (`packages/sandbox-hetzner/scripts/install-box.sh`). It is x86-only today: it downloads
   `google-chrome-stable_current_amd64.deb` (line 393). Make it arch-aware the way `Dockerfile.box` already is
   (Chrome on amd64, the Playwright Chromium resolver on arm64). Hetzner ARM types (`cax*`) gain from the same
   fix.
4. `agentbox-checkpoint-cleanup`, `cloud-init clean`, power off, and move the disk to
   `~/.agentbox/vz/bases/vz/<fingerprint>/` with `prepared.json` (`vz-prepared.json` via
   `preparedStatePathFor`). Skip-fast on a matching install-script hash, as hetzner does.

This local bake is how every base starts. Once it works, Phase 9 adds CI-built bases that `prepare` downloads by
fingerprint, with this bake as the fallback on a miss.

### 5.2 Create, workspace and comms

- **Provision.** `clonefile` the base into `~/.agentbox/vz/boxes/<sandboxId>/disk.raw`, `truncate` to the box's
  disk size (cloud-init grows the partition [T]), fresh EFI vars and machine identifier, a stable MAC, a NoCloud
  seed with the per-box ed25519 public key (minted into `~/.agentbox/boxes/<sandboxId>/ssh/`, as hetzner), the
  hostname and a fresh `instance-id`. Spawn the helper, wait for the address, open the ControlMaster.
- **Workspace synced, like the clouds.** `seedCloudWorkspace` (bundle + stash + untracked tar) runs as it is.
  `createCloudProvider` already calls it, it works the same for macOS guests, and the box gets no write access
  to the host's `.git`. A writable `.git/hooks` would let a box plant code the host runs on its next commit.
  virtiofs works [T] and is the obvious follow-up: a docker-shaped mode that mounts the host `.git` at the same
  absolute path and keeps an in-VM worktree, so commits show up on the host at once. It is in §11, gated on
  Phase 0's I/O numbers.
- **Comms.** `SshTunnelManager` from `@agentbox/sandbox-core`, the one hetzner, digitalocean and remote-docker
  use. `exec`, `uploadFile`, `downloadFile`, `listFiles` over it. No public endpoint, no firewall to manage.
- **Relay.** The cloud path, unchanged. `previewUrl(port)` is an `ssh -O forward` to `127.0.0.1`, the in-box
  bridge serves the box-mode relay, `CloudBoxPoller` long-polls it. Direct guest-to-relay over 192.168.64.1
  would work [T], but it reaches whatever binds 0.0.0.0 on the Mac, including the hub; the bridge keeps the
  host listening on nothing new.
- **URLs.** `webProxyPort: 8080` and the in-box Portless mirror, as hetzner, so `<box>.localhost` is the same
  inside and outside. VNC is the baked Xvnc + noVNC, reached through the same forward.
- **In-box docker.** `agentbox-dockerd-start` from the shared install script; a Linux guest needs no nested
  virtualization for containers.

### 5.3 Addresses

The backend asks the helper for the box's address. The helper tries three sources in order:

1. The guest's own report over vsock. Once the box tooling is installed, a small unit sends its IPv4 at boot.
2. The lease whose `name=` is the box's unique hostname.
3. The MAC, with the seed setting `dhcp-identifier: mac` in netplan.

The PoC's MAC-only lookup failed [T]. The NAT pool has about 250 addresses leased for 24 h, so creating and
destroying hundreds of boxes a day would run it out. A stable MAC per box reuses its lease, which keeps normal use
well below the limit, and `prune` reports how many leases are left.

### 5.4 Lifecycle

| AgentBox | VZ |
| --- | --- |
| `pause` | `vm.pause()`: processes frozen, RAM held. Under 1 ms [T] |
| `resume` | `vm.resume()` |
| `stop` | guest `sync`, pause, `saveMachineStateTo`, helper exits: RAM freed, processes kept. 1.1 s [T]. Falls back to a guest shutdown when `validateSaveRestoreSupport` fails |
| `start` | restore the save file when present (1.3 s to SSH [T]), else cold boot (about 8 s). A restore that fails (macOS update, another user, screen locked) deletes the file and cold boots, saying so |
| `destroy` | stop the helper, delete the box dir and the SSH dir |
| `state` | helper socket; no socket and no pid means `stopped` when a save file or disk exists, else `missing` |
| `list` (prune) | the box dirs under `~/.agentbox/vz/boxes/` |
| `stats` | helper reports VZ memory; ctl's resource sampler as on other Linux boxes |

### 5.5 Checkpoints

Snapshots are named, so `createCloudProvider`'s default checkpoint path fits. `createSnapshot` runs `sudo sync`
in the guest, pauses, clones `disk.raw` (milliseconds) into `~/.agentbox/vz/checkpoints/<name>/` and resumes. `checkpointReboots: false`. A box
from a checkpoint is provisioned exactly like one from the base, with a fresh identity and seed.
`deleteSnapshot` removes the dir; `snapshotExists` checks it. Clones share blocks with the base until written,
so a checkpoint costs only what the box changed. Memory-state forks (clone disk + save file) are out: a save file
restores only into the same machine identity and MAC.

### 5.6 Sizing and admission

`--size <cpus>x<memGB>` (for example `4x8`), `box.sizeVz`, and a new `box.diskVz` key; defaults 4 vCPU, 8 GB, 64 GB sparse
disk. CPU and memory are fixed at boot, so a resize is stop, edit, start. Before a start the hub checks free
memory (host RAM minus running boxes' memory minus a reserve) and refuses with the numbers rather than letting the
Mac swap. The memory balloon device lets a later phase hand memory back.

## 6. macOS boxes (`vz-macos`)

### 6.1 What is different

- **Two at once.** The hub counts running `vz-macos` boxes before a start and refuses a third, naming the two
  that hold the slots. VMs of other apps (UTM, tart, Parallels) also hold slots, so the helper maps
  `VZErrorVirtualMachineLimitExceeded` to the same message, and adds the 26.5 slot-leak hint (only a host reboot
  frees it). Stopped boxes (saved state) hold no slot, so four boxes with two running is allowed; the UI shows
  slots used.
- **The licence.** It binds the user, not AgentBox. The first macOS create says once that macOS guests are for
  development and testing on your own Mac.
- **No in-box docker.** macOS guests get no nested virtualization.
- **Bigger.** About 30 GB base, 8 GB default memory.

### 6.2 Base and bake

`agentbox prepare --provider vz-macos`:

1. `VZMacOSRestoreImage.fetchLatestSupported` (or an IPSW the user names), download to
   `~/.agentbox/vz/ipsw/`, about 18 GB.
2. `VZMacOSInstaller` onto a fresh disk with its hardware model and auxiliary storage, about 15 minutes [I].
3. Make it unattended with the macOS 27 API (D4). On the first start, pass `VZMacGuestProvisioningOptions`
   (user `vscode`, auto-login, Remote Login), then get past the welcome screens that come back on the second
   boot. This needs macOS 27 on the host and in the guest, and the guest user must not share the host user's
   name.

   Users still on macOS 26 get no `vz-macos` at first; the descriptor says so. The way to add them later is to
   patch the guest's Data volume offline, ported from Lima's Apache-2.0 code: the user record, the Setup
   Assistant markers, auto-login, and a first-boot LaunchDaemon that turns on Remote Login and installs the
   builder key. It is in §11.
4. Over SSH: the Command Line Tools (headless through `softwareupdate` [I]), Node, the agents, tmux,
   `agentbox-ctl`, Screen Sharing with a per-box VNC password, noVNC + websockify, a launchd job in place of
   ctl's systemd unit.
5. Shut down and keep the disk, aux storage and hardware model as the base. Clones get a new machine identifier
   and MAC.

A macOS update in the guest is a new base, not an in-place upgrade (a user who wants that runs it in a box and
checkpoints it).

### 6.3 Box runtime on darwin (the expensive part)

AgentBox assumes a Linux box in many places. The counts today: `/home/vscode` 206 times in 69 source files,
`'/workspace'` 496 times; ctl's `bootstrap`, `oom-guard`, `resource-sampler` and `config` read `/proc`,
`oom_score_adj`, Xvnc and dockerd. A macOS box needs:

- **Paths.** `/workspace` on the sealed root through `/etc/synthetic.conf` (a root symlink to
  `/Users/vscode/workspace`) [I]. For `/home/vscode` there are two ways. An `auto_home` entry maps it to
  `/Users/vscode`, or the provider declares the box user's home and code stops hardcoding it. Phase 0 tries the
  first. The second is the lasting fix, and it touches every one of those 69 files.
- **ctl on darwin.** Supervisor, tmux sessions and services work on Node anywhere; `bootstrap`, the OOM guard,
  the resource sampler and VNC launch get darwin branches (launchd, `vm_stat`, Screen Sharing).
- **Agent install recipes per platform.** claude's native installer and codex, opencode and pi from npm all run
  on darwin, but every recipe has only ever run on the Linux base.
- **Credentials.** Claude Code on macOS keeps its OAuth login in the Keychain, not
  `~/.claude/.credentials.json` [I]. Credential sync writes the file. Phase 0 checks whether claude in a macOS
  guest reads the file, or whether the seed has to go through `security add-generic-password`.
- **Attach.** Plain SSH into tmux, as on hetzner.

## 7. Omarchy boxes (`vz-omarchy`)

- **Base from the pinned aarch64 ISO.** Omarchy's `edge` channel changes daily and keeps no old packages, but
  the 4.5 ISO carries an offline package set [I]. `prepare` downloads one ISO version (checksummed, recorded in
  `vz-omarchy-prepared.json`) and installs from it, so a bake is repeatable until the user moves the pin. The
  ISO's installer is interactive, so `prepare` runs its install steps (partitioning, `pacstrap` from the ISO's
  repository, Limine, `omarchy-apply-system`) unattended in a builder VM booted from the ISO; Try Omarchy's MIT
  `build-image.sh` is the reference. As with every other base, this local bake comes first (D3). Phase 9 then
  has CI build the same image and `prepare` download it, with the local bake as the fallback.
- **First boot with nobody at the keyboard.** The build creates `vscode`, sets auto-login to Hyprland and marks
  Omarchy's own first-run as done, with the per-box identity from the same NoCloud-style seed disk read by a
  small unit. Phase 0 checks how 4.5's first run is gated.
- **Box tooling.** An Arch variant of the install script (pacman for what install-box.sh gets from apt); ctl,
  agents and dockerd as on Ubuntu.
- **Screen.** Hyprland on llvmpipe; `wayvnc` in place of Xvnc behind the same noVNC page. Fine for watching an
  agent and for a terminal and a browser, slow for video.
- **Updates.** `omarchy update` in a box works (Snapper snapshot first); a new base comes from a new pinned ISO.
- **Missing on ARM.** Some default packages have no aarch64 build; the bake records them and `doctor` lists them.

## 8. Screen, tray and web

- **Web and tray (all kinds).** The existing `GET /api/v1/boxes/:id/vnc` path. Linux: Xvnc + noVNC as on
  hetzner. Omarchy: wayvnc. macOS: Screen Sharing on 5900 behind noVNC, with a VNC password (noVNC's support
  for Apple's own auth type is unverified, so the password mode is the plan).
- **Native window (local only).** `POST /api/v1/boxes/:id/display` tells the box's helper to open an `NSWindow`
  with a `VZVirtualMachineView` (keyboard capture on, Command as Super for Omarchy). macOS guests draw there
  with the paravirtualized GPU, and it is the only screen during a macOS install. The helper runs as an accessory app so it
  has no Dock icon until the window opens. The tray gets one item, "Show screen", on `vz*` boxes; `agentbox
  screen --native` is the CLI spelling.
- **Tray and box payload.** The box payload gains `vz.kind` and, for macOS, the slot count, so the tray can say
  "2 of 2 macOS slots in use". The tray's `CLAUDE.md` lists the new route.

## 9. The ControlClaw draft

**Got right.** VZ directly, not tart (licence) and not Lume (open HTTP API). APFS clones per box. One owner
of the two macOS slots for everything AgentBox runs on the Mac (here the hub, not a daemon). arm64 only. NoCloud seeds for Linux identity. The
macOS image built on the user's Mac from Apple's IPSW, never distributed. Omarchy on VZ with llvmpipe rather than
Try Omarchy's QEMU, a seed disk for its first boot, and the warning that `edge` drifts daily. `CloudBackend` as
the seam. The EULA's purpose clause.

**Wrong or left open.**

- **The helper in `agentbox-tray` as a LaunchAgent.** The tray is an optional, separate, private repo with no
  build coupling, and a client of the hub. A CLI-only user would have no provider. The helper ships with the
  CLI and the hub spawns it (§4.2).
- **One daemon for every VM.** VZ ties each VM to its owner, so one crash would stop every box, and a daemon
  updated under running VMs adds version skew. One process per VM (§4.2).
- **"macOS boxes need macOS 27 on the host."** The plan keeps this, but the draft missed two things. The 27
  API has known problems (§2), and macOS 15 and 26 hosts are not a dead end: Lima and Lume make unattended
  guests there by patching the disk offline, which is the route back for users on 26 (§11).
- **The workspace.** The draft offered virtiofs "for workspace boxes" without choosing between it and the
  cloud sync. The plan picks the sync first and keeps virtiofs, which works [T], as a measured follow-up.
- **Missing.** Save/restore as the `stop` semantics (1.1 s / 1.3 s [T]), the DUID lease lookup, the shared NAT
  subnet, the slot leak, virtio-blk corruption reports, the x86-only install script, every Linux path
  assumption a macOS guest breaks (§6.3), Claude Code possibly keeping its macOS login in the Keychain, and
  the rule that work runs behind the hub API.
- **Omarchy images only from CI.** The draft never baked locally. Omarchy shipped its own aarch64 ISO (4.5)
  after the draft was written, so the plan bakes from it on the Mac first, as every other base starts, and adds
  CI-built downloads last (Phase 9), the way the docker box image is pulled from GHCR with a local build as the
  fallback.

**Dropped from this plan.** These belong to ControlClaw's plan and can sit on top of this provider later: the
ControlClaw firewall as AgentBox's egress layer, per-org switches and file-handle NICs, "behind the firewall",
raw boxes without ctl, BYOC adoption and `agentbox controlclaw up`, OpenClaw roles for macOS and Arch, the
tray's ControlClaw section, and running the console as a service box. The helper keeps one hook for them. Its
network attachment is a config value, NAT today, and later a `vmnet` network or a file-handle NIC.

## 10. Phases

One session each. Every phase that changes a command, flag, config key or route updates
`apps/web/content/docs/` in the same change (a new `providers/vz.mdx`, the CLI reference), and the tray when the
box payload or a route changes.

### Phase 0: PoC on this Mac (gates everything)

Done: the Linux half on macOS 26 (§3). Still to prove, in `/Users/marco/Projects/AgentBox/tmp/vz-poc/`, never
against the running hub or `~/.agentbox`:

0. **The Linux numbers on macOS 27.** After this Mac's upgrade, rerun clone, boot, SSH and save/restore once.
1. **macOS guest on a macOS 27 host.** IPSW download and install time; first boot with
   `VZMacGuestProvisioningOptions` and whether the welcome screens come back on the second boot; SSH as
   `vscode`; Node + `ctl.cjs` on darwin; Screen Sharing through noVNC; `/workspace` and `/home/vscode`
   through `synthetic.conf` / `auto_home`; claude's login from a file vs the Keychain; save/restore of a macOS
   guest; two running and the third refused; APFS clone + new machine identifier boots.
2. **Omarchy.** The 4.5 aarch64 ISO boots under VZ (EFI, virtio-gpu); an unattended install from its offline
   repository; first boot to Hyprland with no one at the keyboard; wayvnc; `modinfo virtio_snd`.
3. **Disk under load.** Build this monorepo in a `vz` guest (`pnpm install && pnpm build`), with virtio-blk
   cached, uncached and NVMe; check fsck after a forced stop; compare against docker on the same Mac.
4. **Process context.** The helper spawned by a detached node process (as the hub would), surviving that
   process's exit; save/restore after a screen lock and after a reboot; whether connecting to 192.168.64.x
   from the hub's node process raises macOS's Local Network prompt; a window opened on request by a helper
   that started without one.

Write the numbers into this doc; a red item changes the phase list before Phase 1 starts.

### Phase 1: the helper

`native/vz-helper`: `run <boxDir>` for Linux guests (EFI, virtio-blk or NVMe per Phase 0, NAT, vsock, entropy,
balloon, serial log, optional virtiofs), the JSON control socket, address resolution (§5.3), pause, save,
restore, stop, `slots`. Build-at-prepare and the hash-keyed binary cache (or the prebuild, per D2). A TypeScript
client in `packages/sandbox-vz/src/helper-client.ts` with unit tests against a fake socket. `CLAUDE.md` names the
native exception.

### Phase 2: `vz` Linux boxes end to end

`PROVIDERS` row, loaders, `CloudBackend` (provision, state, lifecycle, exec and files over `SshTunnelManager`,
`previewUrl`), `prepare` through the hub worker, the arch-aware install script (shared with hetzner),
`webProxyPort: 8080` + in-box Portless, attach, `doctor` (darwin-arm64, CLT present, free disk). Certify with the
mock-backend contract suite. Done when `agentbox claude --provider vz` gives a logged-in claude that pushes a
branch through the relay.

### Phase 3: lifecycle depth

`stop` as save, `start` as restore with the cold-boot fallback, `reconnect` / `recover` after a hub restart and a
host reboot, checkpoints (§5.5) with `set-default`, `prune` and orphan listing, sizing and the memory admission
check, disk usage in `doctor`.

### Phase 4: screen

The native window route, `agentbox screen --native`, the tray's "Show screen", VNC through the existing route.

### Phase 5: macOS base

`prepare --provider vz-macos`: IPSW fetch and install, first boot through the macOS 27 provisioning API, the
darwin install script, the slot allocator and its messages. `doctor` and the descriptor refuse `vz-macos` on a
host older than 27 and say why; the 26 offline patch is not in this phase (§11).

### Phase 6: macOS box runtime

The box user's home as a declared value instead of a literal (or the path trick Phase 0 picked), ctl on darwin,
platform-aware agent recipes, credential seeding that works with claude on macOS, Screen Sharing VNC. Done when
`agentbox claude --provider vz-macos` runs a turn and pushes, and `xcodebuild` works in the box.

### Phase 7: Omarchy

`prepare --provider vz-omarchy` from the pinned ISO, the Arch install script, the first-boot seed unit, wayvnc,
Command as Super in the native window. Ships labelled "preview" while Omarchy calls aarch64 experimental.

### Phase 8: release gate

An e2e scenario for `vz` on the owner's Mac (CI runners cannot run VZ guests), the public provider page, the
tray release that shows `vz*` boxes, the changelog line.

### Phase 9: CI-built bases, downloaded by fingerprint

Only after the local bakes work. CI builds the `vz` and `vz-omarchy` bases and publishes them to GHCR as OCI
artifacts tagged by the bake's fingerprint (the install script and runtime assets, plus the Ubuntu image or the
pinned Omarchy ISO). `prepare` and a create that finds no base pull the artifact for the current fingerprint and
bake locally only on a pull miss, the same order the docker box image follows (`pullOrBuild` in
`packages/sandbox-docker/src/image.ts`, `registryRefForSha` in `packages/sandbox-core/src/box-registry.ts`),
and `box.imageRegistry=""` forces the local bake as it does for docker. The disks are compressed sparse raw,
split into resumable parts.

CI cannot run VZ guests, so it builds the disks differently from the local bake: on an arm64 Linux runner, in
a privileged container or a nested VM, with the same install script for Ubuntu and `pacstrap` for Omarchy [I].
Phase 9 starts by proving that a CI-built disk boots under VZ on the Mac and passes the same checks as a local
bake.

**macOS bases stay local.** Apple's licence lets a user run macOS in a VM on their own Mac; it does not let
AgentBox distribute a macOS disk image. `vz-macos` is always baked on the user's Mac from Apple's IPSW.

## 11. Later, not in these phases

- **`vz-macos` on macOS 26 hosts.** The offline Data-volume patch Lima and Lume use (§2, §6.2), for users who
  cannot move to 27.
- **`vz` as the default provider** on Macs without Docker. Not now (D5); revisit once `vz` has shipped a
  release.
- **A virtiofs workspace mode for `vz`.** Host `.git` at the same path, in-VM worktree, docker's create flow.
  Only if Phase 0's I/O numbers and a hooks policy make it worth it.
- **`vz:<host>`.** A Mac mini driven over SSH, as `docker:<host>`. The helper would run in that Mac's login
  session, so it needs a small LaunchAgent there.
- **Egress control.** A `vmnet` network per box or a file-handle NIC to a filtering process; where a ControlClaw
  firewall VM would plug in.
- **Stacked disk images** (macOS 27 DiskImageKit) in place of raw clones for bases.

## 12. Decisions (settled by the owner, 2026-12-05)

- **D1.** Three provider names: `vz`, `vz-macos`, `vz-omarchy`.
- **D2.** The helper is built at `prepare` from source with the Command Line Tools and signed ad hoc.
- **D3.** Every base bakes locally first, as the other images started. A final phase (Phase 9) adds CI-built
  `vz` and `vz-omarchy` bases that `prepare` downloads by fingerprint, falling back to the local bake on a miss.
  macOS bases are never distributed.
- **D4.** The macOS guest path is the macOS 27 provisioning API; this Mac is moving to 27. The 26 offline patch
  is a later item (§11).
- **D5.** `vz` is not the default provider for now; a later decision (§11).

## 13. Risks

- **Linux path assumptions** make macOS boxes the largest phase by far (§6.3). If Phase 6 grows past a session,
  split it (paths first, then ctl, then agents).
- **The macOS 27 provisioning API is new** and has known bugs (§2); a host on 26 gets no `vz-macos` until §11's
  offline patch lands.
- **virtio-blk corruption reports.** Phase 0's load test decides the controller and caching mode.
- **Save/restore is fragile by design** (per user, per Mac, screen lock, OS updates): every restore failure falls
  back to a cold boot, never to a lost box.
- **The two-slot limit and its leak** are outside our control; the UI must say when another app holds a slot.
- **Omarchy aarch64 is experimental upstream**; a broken ISO blocks only `vz-omarchy`.
- **Licence.** A company using macOS boxes for its own development fits §2B(iii); offering them to others does
  not. AgentBox never hosts macOS VMs for anyone.
- **Testing** happens only on a real Mac (this one); nothing in CI covers the helper beyond compiling it.
