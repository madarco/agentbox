# Apple Virtualization provider (`vz`): Linux, macOS and Omarchy boxes on the Mac: plan

Status: **accepted** (2026-12-05; the owner's decisions are in §12). Design only; no product code ships with this
doc. Phase 0 is done (§3) on macOS 27.2.1: no item came back red. One check is left, save/restore across a host
reboot, and it does not block Phase 1. The results changed §5.2, §5.4, §6, §7 and
the phase list.

Related: [`cloud-providers.md`](../cloud-providers.md) (the hetzner and remote-docker shapes this reuses),
[`architecture.md`](../architecture.md), [`create-and-checkpoints.md`](../create-and-checkpoints.md),
[`provider-plugins.md`](../provider-plugins.md), [`hub-api-single-path-plan.md`](../hub-api-single-path-plan.md),
[`agents.md`](../agents.md). The ControlClaw draft this replaces for AgentBox:
`ControlClaw/controlclaw/docs/plans/agentbox-mac-runtime.md` (and its `mac-desktop-app.md`), reviewed in §9.

Legend: **[T]** tested on the owner's Mac (M3 Max, 96 GB; macOS 26.7.3 for the first Linux run, macOS 27.2.1
build 26B131 for everything else); **[D]** read in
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
and resume take under a millisecond, and a saved box restores and answers SSH in 1.2 s. A monorepo build in a
guest is as fast as in Docker Desktop. A macOS guest installs in 200 s, provisions itself with no Setup
Assistant, and restores in 4 s. Omarchy installs unattended in 106 s from its own ISO. Linux boxes are cheap to
build. macOS boxes are not: AgentBox assumes a Linux box in hundreds of places, and that work will likely cost
more than everything else in this plan together.

## 2. What VZ allows (the facts the design rests on)

| Fact | Source |
| --- | --- |
| A VM lives in an XPC service owned by the process that created it. No API lets another process adopt or stop it; when the owner dies the system tears it down "with no guarantees about the timeline". So one process must own each VM for its whole life. | [D] DTS, developer.apple.com/forums/thread/850709 |
| The `com.apple.security.virtualization` entitlement is unrestricted. An ad-hoc signed binary with it boots VMs. No Developer ID, no Apple approval. Bridged networking (`com.apple.vm.networking`) is restricted, so we use NAT only. | [D] Apple docs; [T] `swiftc` + `codesign -s -` |
| A launchd agent or a process in the user's login session can run VMs. A LaunchDaemon cannot use save/restore: save files are encrypted with a per-user key in the keychain. | [D] forums/thread/786363; Paddock `docs/limits.md` |
| At most **two** macOS guests run at once; the third `start` fails with `VZErrorVirtualMachineLimitExceeded` (VZErrorDomain code 6). Linux guests have no fixed limit and do not use a slot. On macOS 26.5 a slot can stay held after a guest-initiated shutdown until the host reboots. | [D] forums/thread/845455, /830119; [T] on 27 |
| macOS SLA §2B(iii): up to two virtual copies, for software development, testing during development, macOS Server, or personal non-commercial use. No service bureau or time-sharing. | [D] apple.com/legal/sla, macOS Tahoe |
| `saveMachineStateTo` / `restoreMachineStateFrom` exist since macOS 14 for Linux and macOS guests. Save needs a paused VM; restore needs the same configuration (machine identifier, devices). A save file can be restored only by the same Mac and user. Restore is documented to fail while the screen is locked; from a process in the logged-in session it did not (§3.3). VZ will not overwrite an existing save file (`VZErrorDomain` code 11, "File exists"). | [D] Apple docs, WWDC23 10007, Paddock; [T] |
| macOS 27 adds `VZMacGuestProvisioningOptions` (user, password, auto-login, Remote Login) passed at first start through `VZMacOSVirtualMachineStartOptions.setGuestProvisioning(_:)`. It needs macOS 27 on the host **and** the guest. Known problems: it fails if the guest user name equals the host's, and the licence/welcome screens can reappear on the next boot. With 27.2.1 on both sides, the welcome screens did not come back after a guest reboot. | [D] WWDC26 224, forums/thread/834397, Paddock; [T] |
| Hosts on macOS 15 and 26 cannot use that API. There, Lima 2.1+ (Apache-2.0) and Lume `--unattended` (MIT) make unattended guests by patching the guest's Data volume offline (user record, Setup Assistant done markers, auto-login, a LaunchDaemon), with no GUI. This plan builds on the 27 API and keeps the offline patch as a note for users still on 26 (§6.2). | [D] lima `pkg/guestpatch/macos`, trycua/cua `MacOSOfflineSetupPatcher.swift` |
| NAT (`VZNATNetworkDeviceAttachment`) puts every VZ guest of every app on 192.168.64.0/24, leases in `/var/db/dhcpd_leases` for 24 h, about 250 addresses. The host reaches guests directly; guests reach the host at 192.168.64.1. macOS 26 adds `VZVmnetNetworkDeviceAttachment` for custom, isolated networks. | [D] tart FAQ, Apple docs; [T] |
| virtiofs (`VZVirtioFileSystemDeviceConfiguration`) works for Linux and macOS guests; uid/gid are not mapped. vsock (`VZVirtioSocketDevice`) works for both. | [D]; [T] for Linux |
| Disk images: raw or ASIF (macOS 26). Clones are `clonefile` on the same APFS volume. Linux guests on virtio-blk have reported ext4/btrfs corruption under some caching modes (UTM #5919); NVMe is the usual workaround. Our load test and forced-stop test found no corruption on virtio-blk in any caching mode (§3.2). | [D]; [T] |
| Linux guests get only 2D virtio-gpu: Hyprland draws with llvmpipe. Omarchy 4.0.1 ran this way in a Lume VZ VM, with no sound (`CONFIG_SND_VIRTIO` off). The 4.6.0 kernel ships `virtio_snd` as a module. | [D] cua.ai run-omarchy-arm64; [T] |
| Omarchy 4.5 (Nov 2026) ships its first official aarch64 ISO, marked experimental, alongside native Apple Silicon installs built on Asahi. 4.6.0 (2026-12-05) is the current one. Try Omarchy runs on QEMU + HVF, not VZ. | [D] Omarchy v4.5.0-rc1 release notes, omacom/try-omarchy |
| No public headless display API: a VM's screen is `VZVirtualMachineView`, an NSView. tart's `--vnc-experimental` uses the private `_VZVNCServer`. Drawing that view off screen with `cacheDisplay` gives a black image; capturing its window with `screencapture -l <windowid>` works. | [D]; [T] |
| A guest-initiated stop request (`requestStop`) did not shut down a macOS or an Omarchy guest within 30 s; Ubuntu honours it. | [T] |

Licences of the tools we read but do not ship [D]. tart, now `openai/tart`, is FSL-1.1-ALv2 and forbids a
"Competing Use", so AgentBox neither bundles nor drives it. Lima and Paddock are Apache-2.0, Lume is MIT, UTM is
Apache-2.0 with a GPL QEMU inside, and Apple's `container` is Apache-2.0. We may read and copy from these
permissive ones if we keep their notices.

## 3. Phase 0 results [T]

A Swift helper (`vzh`, about 300 lines: one VM per process, macOS and Linux guests, optional window, signals for
stop, pause, save, window and screenshot, a FIFO on the serial port for typing into a guest console), a stock
Ubuntu 24.04 arm64 cloud image with a NoCloud seed, Apple's 27.2.1 IPSW and Omarchy's 4.6.0 aarch64 ISO.
Scripts, logs and the raw notes: `/Users/marco/Projects/AgentBox/tmp/vz-poc/` (`RESULTS.md` for the first run,
`NEXT.md` for the rest).

### 3.1 Linux guests

| Measure | macOS 26.7.3 | macOS 27.2.1 |
| --- | --- | --- |
| Compile + ad-hoc sign the helper | 2.6 s with the Command Line Tools' `swiftc` | same |
| APFS clone of the base | 4 ms (3.5 GB base) | 3.5 ms |
| Clone to SSH ready, first boot, cloud-init done | 7.9 s (DHCP lease at 3.8 s) | 7.9 s (lease at 4.1 s) |
| Pause / resume | under 1 ms each | not rerun |
| Save / restore to SSH | 1.1 s, 220 MB / 1.3 s | 0.9 s, 236 MB / 1.2 s |
| virtiofs + git | commit and `git worktree` on the share work; guest writes land as the host user | not rerun |
| `agentbox-ctl` on Node 24 linux-arm64 | `validate`, `daemon`, `status` work; a service answered through `ssh -L` | not rerun |
| Guest to host | 192.168.64.1 reaches a host listener bound to 0.0.0.0 | not rerun |

Processes, `/tmp` and a virtiofs mount survive a save and restore. Ubuntu stops cleanly on a guest stop request
in about 3 s.

Findings that change the design:

- **Leases.** Ubuntu's DHCP client identifies itself by DUID, so a MAC lookup in `/var/db/dhcpd_leases` never
  matches (§5.3). Every VZ app on the Mac shares the NAT subnet; another app's VM already held 192.168.64.2.
- **Clone identity.** Two clones that kept the base's MAC and ran at once got the same DUID and the same address,
  and SSH reached one of them at random. A clone given a fresh MAC but the base's cloud-init `instance-id` came up
  with no network, because the base's netplan matches the old MAC. Every box therefore gets a fresh MAC, a fresh
  machine identifier and a fresh `instance-id` together, and two clones never share a MAC (§5.2).

### 3.2 Disk under load

This monorepo at origin/nightly, guest at 8 vCPU / 16 GB, pnpm store prefetched, turbo cache cold (28 packages),
one VM at a time:

| Disk | `pnpm install --offline` | `pnpm build` |
| --- | --- | --- |
| virtio-blk, caching automatic | 1 s | 45 s |
| NVMe | 1 s | 45 s |
| virtio-blk, cached | 2 s | 43 s |
| virtio-blk, uncached | 2 s | 43 s |
| Docker Desktop, `node:24-bookworm`, `--cpus 8 -m 16g` | 2 s | 45 s |

No ext4 or I/O errors in `dmesg` for any of them. The controller and the caching mode make no difference to this
load, and a guest is as fast as Docker Desktop. **Forced stop:** `kill -9` of the helper while pnpm installs ran
in a loop and a 4 GB `dd` wrote to an ext4 data disk. After the reboot, mounting the disk replayed the journal,
the files were there, `e2fsck -fn` was clean and `git fsck` on the root disk was clean. (An `e2fsck -n` before
mounting reports bitmap and count mismatches; that is the journal not yet replayed, not corruption.) The
default stays virtio-blk with automatic caching and `.fsync` synchronization.

### 3.3 Process context

| Check | Result |
| --- | --- |
| Helper spawned by a detached node process that then exits | The helper is reparented to launchd (ppid 1), the VM keeps running, SSH works |
| Save from that helper, restore by a second node-spawned helper | 0.9 s save, 0.6 s restore, SSH and a marker file back in 1 s |
| node TCP connect to 192.168.64.x | 7 ms, no Local Network prompt (the responsible app was the Claude desktop app; a hub started from Terminal is attributed to Terminal, which was not tested) |
| Window opened on request by a helper started headless | SIGHUP opens an on-screen window; the window server lists it |
| One screen lock (approved by the owner), node-spawned helper | While locked: the running VM kept answering SSH, save worked (0.8 s, 180 MB), a restore by a new helper worked (0.6 s, SSH and marker back). After the unlock: save 0.8 s, restore 0.6 s, SSH in 1 s. Apple's "restore fails while locked" did not happen for a process in the logged-in session; §5.4 keeps the cold-boot fallback anyway |
| Save/restore across a host reboot | **Not run** (Phase 3) |

### 3.4 macOS guests (27.2.1 host and guest)

| Measure | Result |
| --- | --- |
| IPSW (`fetchLatestSupported`, 26B131) | 25.6 GB, not 18; 794 s on this connection |
| `VZMacOSInstaller` | 200 s; 25 GB used on a 64 GB sparse disk |
| APFS clone of the installed disk | 22 ms |
| First boot with `VZMacGuestProvisioningOptions` (`vscode`, auto-login, Remote Login) | SSH at 12 s; straight to the desktop, no Setup Assistant; `vscode` is an admin, FileVault off |
| Second boot (guest reboot) | auto-login holds (`autoLoginUser` + `/etc/kcpassword`), no welcome screens, SSH at 17 s |
| Command Line Tools, headless | `softwareupdate -i` with the install-on-demand marker file: 227 s, then git 2.54 and python 3.9. A fresh guest has neither |
| Node 24 (tarball), Claude Code (native installer) | 3 s, 19 s |
| `/workspace`, `/home/vscode`, `/run` | `/etc/synthetic.conf` symlinks to `System/Volumes/Data/workspace`, `Users` and `private/var/run`, after commenting the `/home` `auto_home` line in `/etc/auto_master`. `apfs.util -t` applies new entries without a reboot |
| `ctl.cjs` (the shared runtime build) on darwin | Tasks, services, `status` and `reload` work once `/run/agentbox` and `/var/log/agentbox` exist (both are hardcoded). The PORTS view is empty (it reads Linux `/proc`) |
| Screen Sharing | `kickstart -activate` plus `-setvnclegacy` with a password: port 5900 offers classic VNC auth (type 2), the password works, 1920x1200. noVNC itself was not run |
| Claude Code login | Over SSH the login Keychain is locked ("User interaction is not allowed") and claude reads `~/.claude/.credentials.json`; with a fake token it reports logged in and the API rejects the token. The file seeding used on Linux works |
| Save / restore (4 vCPU, 8 GB) | 3.9 s, 2.6 GB / 3.9 s, SSH at 4.1 s; ctl, its service and the console session survive; clock exact |
| Stop | `requestStop` was ignored for 30 s (force stop); `sudo shutdown -h now` over SSH stops it in 8 s |
| Slots | Two macOS guests run; the third fails at start with code 6; a running Linux guest does not count |
| Clone with a new machine identifier and MAC | boots, with a new serial number, hardware UUID and provisioning UDID; `LocalHostName` is copied, so each box sets its own |

The guest's time zone defaults to US/Pacific; the bake sets it.

### 3.5 Omarchy 4.6.0 (aarch64 ISO)

| Measure | Result |
| --- | --- |
| ISO | 6.06 GB, sha256 matches the published `.sha256`; `hdiutil` cannot mount it |
| Boot under VZ | EFI, USB mass-storage ISO, virtio-gpu: the installer splash draws, and a serial getty on `hvc0` gives a root shell with no password (live ISO only) |
| Unattended install | Omarchy's own **cidata autoinstall**: a drive labelled `cidata` with the configurator's `user_configuration.json` and `user_credentials.json` skips the wizard. Live boot to installed and rebooted in 106 s, from the ISO's offline package image; 4.6 GB used |
| Gotchas | `input_xkb_layout` must be empty; **LUKS is mandatory** ("every install is encrypted"); the cidata `authorized_keys` did not reach `/home/vscode/.ssh` |
| Boot with nobody at the keyboard | Out of the installer it stops at a graphical LUKS prompt. A keyfile in the initramfs (`FILES+=` and `luksAddKey`) plus `cryptkey=rootfs:/etc/cryptsetup-keys.d/root.key` on the kernel command line (Omarchy uses the busybox `encrypt` hook with `cryptdevice=`), then `limine-update`: boots to SSH in 9 s |
| Desktop | greetd auto-login, Hyprland 0.57.2 on virtio-gpu at 1920x1080, renderer llvmpipe (LLVM 23.1.5) |
| wayvnc | `pacman -S wayvnc` in 1 s; serves RFB with security None. ufw is on by default and blocks 5900 until a rule allows 192.168.64.0/24 |
| Sound | `virtio_snd` is a module; the helper configured no sound device |
| Save / restore | 2.0 s, 1.2 GB / 1.7 s, SSH at 3 s, Hyprland still running |
| Stop | `requestStop` ignored for 30 s; stop over SSH |

To get back into an installed disk from the live ISO, the ISO has to be the first virtio disk: with the
installed disk attached anywhere, the firmware boots its ESP first.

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

`agentbox-vz` is a small Swift program. The PoC helper is about 300 lines; with macOS guests, the window and the control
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
  `resume`, `save` (pause, save, exit), `stop` (guest request, then force), `show` / `hide` (the VM's window,
  §8), `screenshot` (that window to a PNG), `slots`. The TypeScript backend is the only client.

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
  disk size (cloud-init grows the partition [T]), fresh EFI vars and machine identifier, a MAC of its own that
  stays with the box for its life, a NoCloud seed with the per-box ed25519 public key (minted into
  `~/.agentbox/boxes/<sandboxId>/ssh/`, as hetzner), the hostname and a fresh `instance-id`. The MAC, the machine
  identifier and the `instance-id` are always renewed together: a shared MAC gives two boxes one address, and a new
  MAC without a new `instance-id` leaves the box with no network (§3.1). Spawn the helper, wait for the address,
  open the ControlMaster.
- **Workspace synced, like the clouds.** `seedCloudWorkspace` (bundle + stash + untracked tar) runs as it is.
  `createCloudProvider` already calls it, it works the same for macOS guests, and the box gets no write access
  to the host's `.git`. A writable `.git/hooks` would let a box plant code the host runs on its next commit.
  virtiofs works [T] and is the obvious follow-up: a docker-shaped mode that mounts the host `.git` at the same
  absolute path and keeps an in-VM worktree, so commits show up on the host at once. It is in §11. The guest's
  own disk already builds as fast as Docker Desktop (§3.2), so speed is not a reason for it.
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
| `stop` | guest `sync`, pause, `saveMachineStateTo`, helper exits: RAM freed, processes kept. 0.9 s [T]. Falls back to a guest shutdown when `validateSaveRestoreSupport` fails |
| guest shutdown | a shutdown command over SSH (`systemctl poweroff`, `shutdown -h now` on macOS), then the helper exits on `guestDidStop`. VZ's `requestStop` is only a last try before a force stop: macOS and Omarchy guests ignored it [T] |
| `start` | restore the save file when present (1.2 s to SSH [T]), else cold boot (about 8 s). The file is deleted the moment a guest runs from this start, the resumed restore or the fallback cold boot, and not before: from then on the disk has moved on, so the old image must never be restored, and VZ refuses to save over an existing file [T]. A restore that fails (macOS update, another user, screen locked) cold boots, saying so. If that cold boot fails too (`vm_limit_exceeded` with both macOS slots taken), nothing ran, so the helper keeps the file and exits with the cold-boot error; the next start tries the restore again [T] |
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
  `VZErrorVirtualMachineLimitExceeded` (VZErrorDomain code 6, raised at `start`, not at `validate` [T]) to the
  same message, and adds the 26.5 slot-leak hint (only a host reboot frees it). Stopped boxes (saved state) hold
  no slot, so four boxes with two running is allowed; Linux guests hold none [T]. The UI shows slots used.
- **The licence.** It binds the user, not AgentBox. The first macOS create says once that macOS guests are for
  development and testing on your own Mac.
- **No in-box docker.** macOS guests get no nested virtualization.
- **Bigger.** About 30 GB base (25 GB right after the install [T], before the CLT and the agents), 8 GB default
  memory, a 2.6 GB save file at 8 GB [T].

### 6.2 Base and bake

`agentbox prepare --provider vz-macos`:

1. `VZMacOSRestoreImage.fetchLatestSupported` (or an IPSW the user names), download to
   `~/.agentbox/vz/ipsw/`: 25.6 GB for 27.2.1 [T]. The download is the slow step; it resumes and is shared by
   every later bake of the same build.
2. `VZMacOSInstaller` onto a fresh 64 GB sparse disk with its hardware model and auxiliary storage: 200 s [T].
3. Make it unattended with the macOS 27 API (D4). On the first start, pass `VZMacGuestProvisioningOptions`
   (user `vscode`, auto-login, Remote Login). On 27.2.1 the guest went straight to the desktop and stayed there
   after a reboot [T]; the bake still checks for the welcome screens after its own reboot, since Apple's forums
   report them on other builds. This needs macOS 27 on the host and in the guest, and the guest user must not
   share the host user's name. The bake then installs the builder key and passwordless `sudo` over the password
   SSH session, and sets the time zone (the guest defaults to US/Pacific).

   Users still on macOS 26 get no `vz-macos` at first; the descriptor says so. The way to add them later is to
   patch the guest's Data volume offline, ported from Lima's Apache-2.0 code: the user record, the Setup
   Assistant markers, auto-login, and a first-boot LaunchDaemon that turns on Remote Login and installs the
   builder key. It is in §11.
4. Over SSH: the Command Line Tools (headless through `softwareupdate` with the install-on-demand marker file,
   227 s [T]; a fresh guest has no git or python), Node (tarball, 3 s [T]), the agents, tmux, `agentbox-ctl`,
   the `synthetic.conf` paths (§6.3), Screen Sharing through `kickstart` with a per-box VNC password [T],
   noVNC + websockify, a launchd job in place of ctl's systemd unit.
5. Shut down over SSH (`requestStop` does not stop a macOS guest [T]) and keep the disk, aux storage and
   hardware model as the base. Clones get a new machine identifier, MAC and `LocalHostName` (a clone boots with
   new serial and UUIDs but the base's host name [T]).

A macOS update in the guest is a new base, not an in-place upgrade (a user who wants that runs it in a box and
checkpoints it).

### 6.3 Box runtime on darwin (the expensive part)

AgentBox assumes a Linux box in many places. The counts today: `/home/vscode` 206 times in 69 source files,
`'/workspace'` 496 times; ctl's `bootstrap`, `oom-guard`, `resource-sampler` and `config` read `/proc`,
`oom_score_adj`, Xvnc and dockerd. A macOS box needs:

- **Paths.** Three root symlinks through `/etc/synthetic.conf` work [T]: `workspace` to
  `System/Volumes/Data/workspace`, `home` to `Users` (after commenting the `/home auto_home` line in
  `/etc/auto_master`), and `run` to `private/var/run`. `apfs.util -t` applies new entries with no reboot. So
  `/workspace`, `/home/vscode` and `/run/agentbox` resolve as on Linux, and Phase 6 does not have to touch the 69
  files first. Declaring the box user's home is still the lasting fix, but it is no longer on Phase 6's path.
- **ctl on darwin (done, pulled forward from Phase 6).** `bootstrap` creates `/run/agentbox` and
  `/var/log/agentbox`, skips dockerd, and starts the daemon as the launchd job `sh.agent-box.ctl`, loaded from
  `/run/agentbox/sh.agent-box.ctl.plist` into the box user's GUI domain (`user/<uid>` without a GUI login). The
  job sources bootstrap's env from a 0600 `/run/agentbox/ctl-daemon.env`, restarts the daemon after a crash
  (launchd also kills the crashed daemon's services), and lasts one boot like the detached daemon on Linux; the
  client's revive kickstarts it. PORTS comes from `lsof` (the box user's listeners), the resource sampler from
  `os.cpus()`, `os.loadavg()`, `vm_stat` and `sysctl vm.swapusage`. The OOM guard is Linux-only (no
  `oom_score_adj`). All verified in a 27.2.1 guest [T]. VNC launch still runs `agentbox-vnc-start`, which the
  darwin bake has to provide (Screen Sharing + websockify).
- **Agent install recipes per platform.** claude's native installer and codex, opencode and pi from npm all run
  on darwin, but every recipe has only ever run on the Linux base.
- **Credentials.** Claude Code on a Mac keeps its OAuth login in the Keychain, but in a box it runs from an SSH
  session where the login Keychain is locked, and there it reads `~/.claude/.credentials.json` [T]. Credential
  sync writes the file, as on Linux. A login typed in the guest's GUI session could land in the Keychain instead;
  the box seeds the file and never logs in through the GUI.
- **Attach.** Plain SSH into tmux, as on hetzner.

## 7. Omarchy boxes (`vz-omarchy`)

- **Base from the pinned aarch64 ISO, through Omarchy's own autoinstall.** Omarchy's `edge` channel changes
  daily and keeps no old packages; the ISO installs from an offline image it carries [T]. `prepare` downloads
  one ISO version (checksummed, recorded in `vz-omarchy-prepared.json`; the pin starts at **4.6.0**) and installs
  from it, so a bake is repeatable until the user moves the pin. No hand-written `pacstrap` steps: the ISO has a
  supported unattended mode [T]. A second drive labelled `cidata` carrying the configurator's two output files,
  `user_configuration.json` (disk `/dev/vda`, hostname, `linux-omarchy`, `limine_aa64.efi`, the ARM mirror,
  `input_xkb_layout: ""`) and `user_credentials.json` (`vscode` with a SHA-512 hash, the LUKS passphrase), skips
  the wizard. Installed and rebooted in 106 s. As with every other base, this local bake comes first (D3). Phase
  9 then has CI build the same image and `prepare` download it, with the local bake as the fallback.
- **LUKS, unlocked by a keyfile.** Omarchy refuses an unencrypted install [T]. The bake gives the disk a random
  passphrase, adds a keyfile in the initramfs (`FILES+=(/etc/cryptsetup-keys.d/root.key)`, `luksAddKey`) and
  `cryptkey=rootfs:/etc/cryptsetup-keys.d/root.key` on the command line (`/etc/default/limine`, then
  `limine-update`). Omarchy uses the busybox `encrypt` hook with `cryptdevice=`, so systemd's automatic keyfile
  lookup does not apply. The encryption then protects nothing; the host's disk is the boundary, as for every
  other box. The installer reboots into the installed disk on its own, so the bake does this from the live ISO
  attached as the **first** virtio disk (the firmware boots any installed ESP before USB media [T]); the live
  ISO's serial console on `hvc0` takes typed commands with no password.
- **First boot with nobody at the keyboard.** greetd auto-logs `vscode` into Hyprland, and the installed system
  answers SSH 9 s after boot [T]. The bake writes `/home/vscode/.ssh/authorized_keys` itself, since the cidata
  `authorized_keys` did not get there [T]. The per-box identity comes from a NoCloud-style seed disk read by a
  small unit.
- **Box tooling.** An Arch variant of the install script (pacman for what install-box.sh gets from apt); ctl,
  agents and dockerd as on Ubuntu.
- **Screen.** Hyprland 0.57.2 on llvmpipe at 1920x1080 [T]; `wayvnc` in place of Xvnc behind the same noVNC
  page (RFB with no auth, reached only through the SSH forward). ufw is on by default and blocks 5900; the bake
  adds a rule for 192.168.64.0/24 [T]. Fine for watching an agent and for a terminal and a browser, slow for
  video.
- **Lifecycle.** Save 2.0 s (1.2 GB at 8 GB) and restore 1.7 s with Hyprland running [T]. Stops go over SSH;
  `requestStop` is ignored [T].
- **Updates.** `omarchy update` in a box works (Snapper snapshot first); a new base comes from a new pinned ISO.
- **Missing on ARM.** Some default packages have no aarch64 build; the bake records them and `doctor` lists them.

## 8. Screen, tray and web

- **Web and tray (all kinds).** The existing `GET /api/v1/boxes/:id/vnc` path. Linux: Xvnc + noVNC as on
  hetzner. Omarchy: wayvnc. macOS: Screen Sharing on 5900 behind noVNC, with a VNC password. `kickstart` turns
  it on headlessly, and the server then offers classic VNC auth, which noVNC speaks [T]. noVNC itself has not
  been run against it.
- **Remote web VNC (owner requirement, 2026-12-05).** The screen of every `vz*` box, macOS Screen Sharing
  included, must be usable from another device through the web UI (noVNC in the browser), not only on this Mac.
  A `vz` box lives on the PC's local hub while the owner's CLI may target a remote control box, so Phase 4 decides
  how the browser reaches it: the box web URL over the existing tunnel/Portless route, or the control box proxying
  to the PC that holds the box (the multi-PC host-reach path). Measure noVNC against Screen Sharing first, since
  Phase 0 did not run it.
- **Native window (local only).** `POST /api/v1/boxes/:id/display` tells the box's helper to open an `NSWindow`
  with a `VZVirtualMachineView` (keyboard capture on, Command as Super for Omarchy). macOS guests draw there
  with the paravirtualized GPU, and it is the only screen during a macOS install. The helper runs as an accessory app so it
  has no Dock icon until the window opens. A helper started headless opens it on request [T]. The tray gets one
  item, "Show screen", on `vz*` boxes; `agentbox screen --native` is the CLI spelling.
- **Screenshots.** `cacheDisplay` on an off-screen `VZVirtualMachineView` returns black, and `screencapture` in a
  macOS guest fails over SSH (no Screen Recording permission) [T]. A thumbnail or a "what is on screen" call
  captures the helper's own window instead (ScreenCaptureKit, or `screencapture -l <windowid>`, which works
  [T]), or goes through VNC. While the screen is locked the window server captures nothing: a full-screen
  `screencapture` is black and `-l <windowid>` fails with "could not create image from window" [T].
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
  API has reported problems (§2), though none showed on 27.2.1 (§3.4), and macOS 15 and 26 hosts are not a dead
  end: Lima and Lume make unattended guests there by patching the disk offline, which is the route back for
  users on 26 (§11).
- **The workspace.** The draft offered virtiofs "for workspace boxes" without choosing between it and the
  cloud sync. The plan picks the sync first and keeps virtiofs, which works [T], as a measured follow-up.
- **Missing.** Save/restore as the `stop` semantics (0.9 s / 1.2 s [T]), the DUID lease lookup, the shared NAT
  subnet, the clone identity rule (§3.1), the slot leak, virtio-blk corruption reports, the x86-only install
  script, every Linux path assumption a macOS guest breaks (§6.3), and the rule that work runs behind the hub
  API.
- **Omarchy images only from CI.** The draft never baked locally. Omarchy shipped its own aarch64 ISO (4.5)
  after the draft was written, with an unattended mode, so the plan bakes from it on the Mac first, as every
  other base starts, and adds CI-built downloads last (Phase 9), the way the docker box image is pulled from
  GHCR with a local build as the fallback. The draft also did not know Omarchy forces LUKS (§7).

**Dropped from this plan.** These belong to ControlClaw's plan and can sit on top of this provider later: the
ControlClaw firewall as AgentBox's egress layer, per-org switches and file-handle NICs, "behind the firewall",
raw boxes without ctl, BYOC adoption and `agentbox controlclaw up`, OpenClaw roles for macOS and Arch, the
tray's ControlClaw section, and running the console as a service box. The helper keeps one hook for them. Its
network attachment is a config value, NAT today, and later a `vmnet` network or a file-handle NIC.

## 10. Phases

One session each. Every phase that changes a command, flag, config key or route updates
`apps/web/content/docs/` in the same change (a new `providers/vz.mdx`, the CLI reference), and the tray when the
box payload or a route changes.

### Phase 0: PoC on this Mac (done, 2026-12-05)

Everything in `/Users/marco/Projects/AgentBox/tmp/vz-poc/`, never against the running hub or `~/.agentbox`.
Results in §3. No item came back red:

0. **Linux on macOS 27**: same numbers as on 26 (§3.1). Green.
1. **macOS guest on 27**: install, provisioning with no welcome screens on the second boot, SSH, Node and
   `ctl.cjs`, Screen Sharing VNC auth, the `synthetic.conf` paths, claude reading the credentials file,
   save/restore, the two-slot limit, a clone with a new identity (§3.4). Green; noVNC itself not run.
2. **Omarchy 4.6.0**: boots, installs unattended through its own cidata autoinstall, boots to Hyprland and SSH
   with nobody at the keyboard once the LUKS keyfile is in the initramfs, wayvnc, `virtio_snd` present (§3.5).
   Green, with the LUKS step added to §7.
3. **Disk under load**: no difference between controllers and caching modes, as fast as Docker Desktop, clean
   fsck after a forced stop (§3.2). Green: virtio-blk stays the default.
4. **Process context**: detached spawn, restore by another process, no Local Network prompt, window on request
   (§3.3), and save/restore while the screen is locked and after the unlock. Green. **Not run:** save/restore
   across a host reboot. Phase 3 runs it before it ships `stop` as save; a failure only means that restore
   falls back to a cold boot, which §5.4 already does.

What changed in the plan: the clone identity rule (§5.2), guest shutdown over SSH instead of `requestStop`
(§5.4), real macOS bake numbers and steps (§6.2), the `synthetic.conf` paths that take `/home/vscode` off Phase
6's path (§6.3), the file-based Claude login (§6.3), Omarchy through its own autoinstall with a LUKS keyfile
(§7), screenshots through the window rather than `cacheDisplay` (§8), and a restore that consumes its save file
(§5.4).

### Phase 1: the helper

`native/vz-helper`: `run <boxDir>` for Linux guests (EFI, virtio-blk with automatic caching and `.fsync` per
§3.2, NAT, vsock, entropy, balloon, a serial log plus an input pipe for bake-time console commands, optional
virtiofs), the JSON control socket, address resolution (§5.3), pause, save, restore, stop (guest shutdown over
the backend's SSH first, then `requestStop`, then force), `slots`. Build-at-prepare and the hash-keyed binary
cache (or the prebuild, per D2). A TypeScript client in `packages/sandbox-vz/src/helper-client.ts` with unit
tests against a fake socket. `CLAUDE.md` names the native exception.

Built (2026-12-05). The socket protocol is documented at the top of `native/vz-helper/ControlServer.swift`
and typed in `helper-client.ts`; `vm.json` is `VmConfig` in `packages/sandbox-vz/src/vm-config.ts`. Two live
findings for Phase 3 [T]:

- **Restore failed while the screen was locked**: `permission denied` (VZErrorDomain 12) from both the new
  helper and the PoC's `vzh`, after an evening of lock; save still worked. This contradicts §3.3, where a fresh
  lock did not block restore. The cold-boot fallback took over as designed, so a successful restore through the
  new helper is still to be measured with the screen unlocked.
- **The guest `sync` before a save is load-bearing.** A cold boot from the disk of a box saved 17 s after first
  boot, without a guest `sync`, came up with no sshd (cloud-init's writes were lost with the memory image). With
  `sync` first, the same fallback answered SSH in 5 s.

### Phase 2: `vz` Linux boxes end to end

`PROVIDERS` row, loaders, `CloudBackend` (provision, state, lifecycle, exec and files over `SshTunnelManager`,
`previewUrl`), `prepare` through the hub worker, the arch-aware install script (shared with hetzner),
`webProxyPort: 8080` + in-box Portless, attach, `doctor` (darwin-arm64, CLT present, free disk). Certify with the
mock-backend contract suite. Done when `agentbox claude --provider vz` gives a logged-in claude that pushes a
branch through the relay.

Built, backend and bake (2026-12-06), `docs/cloud-providers.md` §3f. Deviations: the row is `kind: 'cloud'`
(the cloud kind is what drives workspace sync and SSH comms; `docker` stays the only local kind) with
`hubRoutable: false`, and `capabilities.checkpoints: false` until Phase 3. Live on the M3 Max, driven through
`makeVzBackend` with every path under a scratch home [T]: bake 182 s (Ubuntu download 33 s, qcow2 -> raw 4.5 s,
`install-box.sh` 65 s, power-off 60 s because the builder ignored `systemctl poweroff` and fell back to VZ's stop
request), base 3.0 GB allocated; create to SSH-ready 6.4-7.5 s (two in parallel: distinct IPs and machine ids);
exec 0.2 s; pause/resume instant; stop 3.4 s (guest shutdown); cold start 6.6 s with files kept; destroy 0.3 s;
in-box `docker run` (after `agentbox-dockerd-start`) arm64, Claude's native installer 9 s, in-box Portless, a git
bundle clone. Not yet run: the CLI/hub/relay path (`agentbox claude --provider vz` with a turn that pushes).

### Phase 3: lifecycle depth

`stop` as save, `start` as restore with the cold-boot fallback, `reconnect` / `recover` after a hub restart and a
host reboot, checkpoints (§5.5) with `set-default`, `prune` and orphan listing, sizing and the memory admission
check, disk usage in `doctor`. First, the one Phase 0 check that was not run: restore after a host reboot.

Built, backend (2026-12-06), `docs/cloud-providers.md` §3f. `stop` runs `sudo sync` over SSH and then the
helper's save; a failed sync or save shuts the guest down instead. `start` spawns without `--cold`, so the helper
restores or falls back to a cold boot; the outcome (and the helper's `restoreError`) lands in the box's
`lifecycle.log`, on stderr (the hub log) and in `doctor`'s "boxes" check. A restore resets the guest clock.
Checkpoints are APFS clones under `~/.agentbox/vz/checkpoints/<name>/` (sync, pause, fsync, clone, resume), in
the cloud-checkpoint manifest shape; a box from one gets a fresh MAC, SSH key (its `authorized_keys` is rewritten
to that key only), host name and machine id. Admission: host RAM minus running vz VMs minus max(4 GiB, 20%).
The bake's power-off is now `poweroff` over SSH (the bake key is removed in the same command). Deviations: the
disk size rides `--size <cpus>x<memGB>[x<diskGB>]`, no separate disk key; `restoreError` is not in the box
payload (log, stderr, `doctor`); a stale pid file naming a live process that is not the helper reads as
stopped, not unresponsive (checked with `ps`). Live on the M3 Max, scratch home, screen locked [T]: stop (save,
0.2 GB) 1.1-2.1 s; start 6.8 s because VZ refused the restore while locked (VZErrorDomain 12, "permission
denied") and the fallback cold booted with files kept; reconnect after the driving process was SIGKILLed 0.8 s
with no guest restart; helper killed (reboot stand-in) then start 6.8 s cold; checkpoint 0.05 s with the
source running, 0.01 s of a stopped box (cloned without starting it); box from it 5.8-7.5 s; admission refused a 4x8 on a pretended 36 GB host and admitted 2x4; prune
listed and removed a half-made box dir; bake 96 s with the power-off at 1 s. Not verified: a successful restore
(needs an unlocked screen) and save/restore across a real host reboot; the CLI/hub path is scripted for the
coordinator, not run here.

### Phase 4: screen

The native window route, `agentbox screen --native`, the tray's "Show screen", VNC through the existing route. Web VNC must work remotely (from another device, through the hub web UI), for every guest kind including macOS (§8).

Built, the helper half (2026-12-06). The helper runs an `NSApplication` run loop as an accessory app (no Dock
icon until a window opens) and holds an App Nap opt-out, so the socket, signals and VZ callbacks still run on
the main queue as under `dispatchMain()`. Ops: `show` (`{title?}`: open an `NSWindow` with a
`VZVirtualMachineView`, keyboard capture on, one point per guest pixel fitted to the screen; a second `show`
brings it to the front), `hide`, and `screenshot` (`{path}`: `screencapture -o -l <windowid>`; `no_window`
without a window, `screenshot_failed` when the window server refuses). `state` gains `hasDisplay` and
`windowOpen`. Closing the window, or Cmd-Q / Dock Quit, only closes the window; a quit with a logout, restart
or shutdown reason stops the VM as SIGTERM does. A Linux `vm.json` gets an optional `display` (virtio-gpu
scanout plus USB keyboard and pointer); without it a Linux box stays headless and `show` answers
`no_display`. Client: `HelperClient.show` / `hide` / `screenshot`. Live on 27.2.1 with the screen locked [T]:
a helper started headless opened windows for a Linux and a macOS guest (the window server lists them on
screen), `show` again focused the same window, `hide` and a user quit closed it with the VM still running
(SSH answered), a logout-reason quit force-stopped a macOS guest and exited with a record, and a Linux guest
with `display` saw a 1280x800 virtio-gpu mode and saved and cold-booted with it. `screenshot` failed while
locked (above), so a captured image is still to be checked with the screen unlocked; so is whether a closed
window leaves the window server's list (while locked, closed windows stayed listed as on screen until the
process exited, plain AppKit windows included).

Built, the rest (2026-12-06, `feat/vz-phase4`).

- **Capability.** `ProviderCapabilities.nativeScreen` (vz-macos, vz-omarchy; a `vz` Linux box has no
  `display` in its `vm.json`, so it is headless and gets no window). The Box payload carries `nativeScreen:
  true` from `hasNativeScreen(provider)`, absent otherwise. The field is optional on an SDK-re-exported type,
  so the published provider SDK needs no republish for it.
- **Routes.** `POST /api/v1/boxes/:id/display` (`{action: show|hide}` → `{windowOpen, opened?}`, oRPC contract
  in `packages/hub-api/src/boxes.ts`) and `GET /api/v1/boxes/:id/screenshot` (`image/png`, a plain route
  documented in `openapi.ts`). Backend slice `app/(boxes)/lib/box-display.ts`, which calls
  `showBoxWindow` / `hideBoxWindow` / `captureBoxWindow` in `packages/sandbox-vz/src/display.ts` (a
  screenshot opens a closed window for 800 ms and closes it again). Any other box 409s with its reason (a `vz`
  box: headless, use `agentbox screen`; another provider: no native window). Members may call both (the
  `POST /boxes/:id/:action` access rule).
- **CLI.** `agentbox screen <box> --native [--hide]` and `--screenshot <file>`, both through the owning hub
  (`withOwningHub`), never the helper.
- **Tray.** "Show Screen" in the box menu and the detail window, offered when the payload says
  `nativeScreen` and the box runs (tray branch `feat/vz-screen`; its `CLAUDE.md` lists the route).
- **Web VNC, every kind.** The existing `GET /boxes/:id/vnc` path already served all three kinds on this
  Mac (a 302 to the box's loopback noVNC). Measured through it, the RFB greetings over the noVNC WebSocket
  [T]: Linux Xvnc `RFB 003.008`, security types `[2]`; Omarchy wayvnc `RFB 003.008`, `[1]`; macOS Screen
  Sharing `RFB 003.889`, `[30, 33, 36, 2, 35]`. noVNC 1.6 picks type 30 (Apple Diffie-Hellman, which wants a
  macOS user name and password) from that list and stops at a credentials form, so `vz-macos` now patches
  the guest's `core/rfb.js` at every boot to take type 2 (classic VNC auth, the box's VNC password) when no
  user name is given (`macos-novnc.ts`, idempotent; fold it into the next macOS bake).
- **macOS picture and input.** Screen Sharing alone sent a black picture: the `ScreensharingAgent` needs
  Screen Recording and PostEvent TCC grants, `kickstart` gives neither, and SIP keeps the guest's system TCC.db
  read-only even to root with Full Disk Access [T]. The bake writes both rows into the stopped builder's disk
  from the host (`macos-tcc.ts`: `diskutil image attach --noMount`, the Data volume mounted with owners off,
  `sqlite3`), cold boots it and checks them; `VNCAlwaysStartOnConsole` makes a noVNC viewer of the logged-in
  Mac see the console rather than a new login-window session [T]. Measurements in `apple-vz-backlog.md`.
- **Omarchy idle lock.** Omarchy 4.6's own shell locks the session after 5 idle minutes, apart from the
  hypridle config the bake empties, and asks for a password nobody knows; there is no unlock over IPC.
  `VzFlavor.bootCommand` (new: run as the box user after every boot and restore, best effort) sets Omarchy's
  `stay-awake` state file. Fold it into the next Omarchy bake too.
- **Remote web VNC: route (a), the PC hub reachable from the device.** Picked because it needs no new
  channel. The noVNC address a vz box (or a docker/hetzner/DO forward) gives is the hub machine's loopback,
  which a phone cannot open. When `/boxes/:id/vnc` sees a non-loopback peer and a host-local URL, it mints a
  **screen ticket** (random 32-char token naming the box and the organization scope that minted it, never a
  port; idle 15 min, at most 12 h, in the hub process's memory) and redirects to
  `/screen/<ticket>/vnc.html?…&path=screen/<ticket>/websockify`. `server.ts` serves `/screen/*` before Next:
  each request checks the box is still in that organization and resolves its current noVNC loopback port
  again (cached 2 s for the page's burst of module loads; a WebSocket always asks afresh), so a port another
  box's forward took over is never reached. Plain HTTP is proxied to `127.0.0.1:<port>`, and only
  `Upgrade: websocket` requests are taken (`shouldUpgradeCallback`; an `h2c` upgrade stays an ordinary
  request) and spliced onto it, after the box's handshake is rebuilt from an allowlist (a non-101 is
  refused); an open viewer is closed when its ticket reaches 12 h (`app/(boxes)/lib/screen-proxy.ts`). The
  ticket is the capability (minting it
  needed a signed-in member), and the box's page cannot reach the hub: responses carry `Content-Security-Policy:
  sandbox allow-scripts …` without `allow-same-origin`, so the page runs in an opaque origin; cookies,
  `Authorization` and `x-agentbox-*` headers never reach the box, and only an allowlist of the box's response
  headers reaches the browser (no `Set-Cookie`, no `Clear-Site-Data`, on the page or the WebSocket handshake). A sandboxed page has no `localStorage`, which noVNC 1.3 (Ubuntu's) dies on, so the proxy injects an
  in-memory storage shim into the HTML. The local hub listens on all interfaces behind its token gate, so the
  LAN works with the hub token; `agentbox hub expose --tunnel cloudflare` gives an internet address.
  Measured [T] from a browser on another address (the LAN IP, a non-loopback peer): the Omarchy desktop
  rendered and took clicks and typing (a todo added in the in-box browser); the Linux Xvnc desktop rendered;
  macOS connected without a credentials form at 1920x1200, but the picture stayed black while the host's
  screen was locked, so a macOS image over the proxy is still to be seen with the screen unlocked.
  Measured again with the screen unlocked (2026-12-06, the vz gate): still black, with or without the
  native window open. The cause is in the guest: `screensharingd` checks its agent in with
  `screenCaptureFlag 0` and logs "Unable to capture screen", because `ScreensharingAgent` has no Screen
  Recording (TCC) grant. `kickstart` turns VNC on but cannot grant it on current macOS (only a click in
  System Settings or MDM can), and the system TCC.db is SIP-protected. Open: grant it at bake (UI
  automation of the System Settings toggle, or a base with SIP off), or serve VNC from the host helper
  with `_VZVNCServer` as tart does (private API, works headless and for every guest). The same
  route fixes remote VNC for docker and hetzner boxes, untested there.
- **Native window, live [T].** Creates through the scratch hub: `vz` 13.7 s, `vz-omarchy` 19 s, `vz-macos` 37.5
  and 37.8 s (each including the hub queue). `screen --native` opened, focused and closed an Omarchy box's
  window (CLI and REST); a `vz` box got the headless 409; a bad action a 400. The screenshot route was refused
  with the locked-screen message on every try, because the Mac's screen stayed locked for the whole run: a
  captured PNG is still unchecked.

Follow-up, route (b): a control box showing a vz box's screen. A vz box exists only on the PC's hub, so a
browser on the control box's address needs the PC to carry a noVNC WebSocket for it. Multi-PC host-reach is
a long-poll request/response channel (the PC asks the control box for work and posts results), which cannot
carry a long-lived duplex byte stream at VNC rates. Building it means: (1) a persistent outbound WebSocket from
the PC hub to the control box (`/api/v1/devices/{id}/tunnel`, authenticated with the device's enrollment
key), multiplexing streams by id; (2) the control box's `/boxes/:id/vnc` for a box owned by a PC device
minting the same kind of ticket, bound to `(deviceId, boxId)` instead of a port; (3) its `/screen/<ticket>/*`
handler opening a stream over that tunnel, and the PC side splicing it onto the box's loopback noVNC port with
the same header and CSP rules as `screen-proxy.ts`. About the size of the host-reach work itself, so it was
left out of Phase 4; route (a) through `hub expose` covers a device that can reach the PC.

### Phase 5: macOS base

`prepare --provider vz-macos`: IPSW fetch (25.6 GB, resumable) and install, first boot through the macOS 27
provisioning API, the darwin install script (headless CLT, Node, `synthetic.conf` for `/workspace`, `/home` and
`/run`, time zone, Screen Sharing), the slot allocator and its messages. `doctor` and the descriptor refuse
`vz-macos` on a host older than 27 and say why; the 26 offline patch is not in this phase (§11).

Built, the helper half (2026-12-06). `vm.json` takes `kind: "macos"` with an optional `provision` block (user,
password file) and `display`; the box dir holds `hardware-model`, `aux.img` and `machine-id`
(`native/vz-helper/MacGuest.swift`). `agentbox-vz install-macos <ipsw> <boxDir>` and `agentbox-vz ipsw-latest`
print JSON event lines (`MacInstall.swift`), driven by `installMacOS` / `latestSupportedIpsw` in
`packages/sandbox-vz/src/macos.ts`, which also has the resumable `downloadIpsw`. Provisioning is applied on the
first cold start only (`<boxDir>/provisioned` marks it), the helper skips `requestStop` for macOS (straight to
force after the caller's SSH shutdown), `slots` reports `holdsMacOSSlot`, VZ code 6 at start or restore is
`vm_limit_exceeded` (a refused restore keeps its save file), and a host older than 27 gets `unsupported_host`.
Live on 27.2.1 [T]: install 194 s (27.0 GB allocated of 64), provisioned first boot to SSH 18.7 s (`vscode`
admin, console auto-login, no Setup Assistant), address from the MAC lease, pause 2.1 s, save 4.6 s / 2.8 GB,
stop by guest shutdown 6.9 s, forced stop 2.7 s, a third macOS VM refused through both the cold-boot and the
restore path. Restore failed again with the screen locked (VZErrorDomain 12, with a slot free); the fallback
consumed the save file and cold booted, and with both slots taken that cold boot then failed on the limit, so a
box restored while the screen is locked could lose its saved state and still not start. Fixed (2026-12-06,
§5.4): the save file now goes only once a guest runs. Live [T], screen locked: a saved macOS box with both
slots taken failed the restore (code 12), then the cold boot (code 6), and kept its 1.4 GB save file
byte-identical, exiting with `vm_limit_exceeded`; with a slot freed the next start failed the restore again,
cold booted, and only then removed the file.

Built, the provider half (2026-12-06). A `vz-macos` PROVIDERS row (cloud, not hub-routable, no DinD, no
checkpoints, sizes `4x8`/`8x16`/`6x12`) with `box.imageVzMacos`, `box.sizeVzMacos` and
`box.defaultCheckpointVzMacos`, loaded from `@agentbox/sandbox-vz` (`vzMacosProviderModule`). The bake is
`macos-prepare.ts` (§6.2 flow, darwin scripts in `packages/sandbox-vz/scripts/macos/`); create is
`macos-backend.ts` (clonefile disk + `aux.img`, copy `hardware-model`, no `machine-id`/`mac`, a seed ISO the
`sh.agent-box.seed` LaunchDaemon reads for the key, host names and instance id); slots are `macos-slots.ts` (a
mkdir lock, `vzm-*` boxes plus macOS bakes counted, "N of 2 macOS slots in use (...)"). `doctor` refuses a host
older than 27. The first create logs the licence note once. Live on 27.2.1 [T]: bake 486 s with the IPSW
cached (install 204 s, provisioned boot to SSH 22 s, `install-macos.sh` 225 s, reboot check 26 s), base 33 GB on
disk; create 22-24 s; ctl bootstrap 5 s (launchd job, `vnc=up`); `/workspace`, `/home/vscode`, `/run` and
`/var/lib/agentbox` present and writable; CLT, Node 24.23, git; Screen Sharing passes VNC auth on 5900 with
the per-box password (1920x1200); noVNC 200 through `previewUrl(6080)`; LocalHostName and the instance id from
the seed; fresh SSH host keys; stop 6-7 s, start 7 s; with one real box and a second running holder, a third
create refused in 50 ms and left no box dir.

### Phase 6: macOS box runtime

ctl on darwin (`bootstrap`, PORTS through `lsof`, the resource sampler, a launchd job), platform-aware agent
recipes, Screen Sharing VNC through noVNC. Paths come from `synthetic.conf` (Phase 5), and claude's login from
the credentials file as on Linux, so neither is in this phase any more. Declaring the box user's home instead
of the literal is later cleanup. Done when `agentbox claude --provider vz-macos` runs a turn and pushes, and
`xcodebuild` works in the box.

Built (2026-12-06), `docs/cloud-providers.md` §3f. The base stays agentless: `install-macos.sh` now adds a
`vscode` group (the shared recipes say `chown vscode:vscode`), tmux 3.5a built from pinned, checksummed
source (static libevent + utf8proc), corepack, the git/gh/host-tool shims in `/usr/local/bin`, the agent
config files with `/Library/Application Support/ClaudeCode` symlinked to `/etc/claude-code` (where Claude
Code on macOS reads managed settings), `/etc/profile.d/agentbox.sh` hooked from `/etc/profile` and
`/etc/zprofile`, and an sshd `SetEnv PATH` so the attach's non-login `zsh -c` finds tmux and the shims. The
reboot check also wants tmux and the git shim. Agent recipes run unchanged: claude (native installer), codex,
opencode and pi; any other agent is refused at create (`assertVzMacosAgents`). BSD fixes in the shared box
scripts, Linux behaviour unchanged: credential placement `mv -fh` on darwin (`-fT` elsewhere), carry's
default chown is `vscode:` (no `--reference` on BSD), the workspace wipe uses `find -H` (`/workspace` is a
symlink), and the detached-agent probe clock falls back to whole seconds without `%N`. Xcode: the host's
Xcode.app, named by the global-only `box.vzMacosXcode`, is shared read-only over virtiofs, mounted at
`/Applications/Xcode.app` at every boot, `xcode-select`ed, given the host's licence keys (never accepted on
the user's behalf) and `-runFirstLaunch` once per version (`macos-xcode.ts`); no Apple ID in the box.
Live [T] on a Phase 5 box with the new script applied: install 58 s incremental (tmux build included); all
four agents install in 5-23 s and run `--version`; ctl bootstrap 4-6 s; a detached claude tmux session over
raw SSH renders claude's welcome screen; the git shim takes `git push`; the share mounts and re-mounts after
stop/start (fake Xcode stub, so `xcode-select` refused it as expected). Full rebake on 27.2.1 [T]: 505 s
with the IPSW cached (`install-macos.sh` 240 s, tmux build 34 s, reboot check 27 s), base 35.8 GB on disk; a
box from it is up in 22.5 s and a non-login SSH command finds tmux, the shims, node and pnpm. Not verified here: real
`xcodebuild` (no Xcode on this Mac) and the full CLI/hub turn plus push (a script for that run is kept out of
the repo). Open: Git LFS, checkpoints, openclaw on darwin, and adding an agent to a live box is not gated by
the allowlist.

### Phase 7: Omarchy

`prepare --provider vz-omarchy` from the pinned ISO (4.6.0) through Omarchy's cidata autoinstall, the LUKS
keyfile step from the live ISO (§7), the Arch install script, the first-boot seed unit, wayvnc with its ufw
rule, Command as Super in the native window. Ships labelled "preview" while Omarchy calls aarch64 experimental.

Built (2026-12-06). `packages/sandbox-vz/src/omarchy/` plus a `VzFlavor` seam in the shared backend
(`src/flavor.ts`); the shape is in `docs/cloud-providers.md` (vz-omarchy). Live on 27.2.1, M3 Max [T]: a bake
from the cached ISO takes about 70 s (install 22 s, keyfile 25 s, first unattended boot to SSH 4 s, install
script 16 s); a box is ready in 4.3 s; stop and start keep its identity and unlock with nobody at the keyboard
(start 4 s); in the box `vscode` with sudo, `agentbox-ctl bootstrap` brings dockerd, ctl and the VNC stack up,
`docker run hello-world` works, `wayvnc` answers RFB 003.008 from the host and noVNC serves on 6080, Hyprland
runs. Command as Super needs no helper change: VZ maps a Command `flagsChanged` carrying the left-command device
bit (as a real keyboard sends) to `KEY_LEFTMETA`, and a Command-Return synthesized into the window opened
Omarchy's terminal [T]. Not checked: a screenshot of the window (the screen was locked), the web VNC route from
the hub, a full `agentbox vz-omarchy claude` through the CLI and hub. Omarchy's first-boot LUKS re-key
("Deferring LUKS Argon2id keyslot") leaves our keyfile slot and drop-ins in place.

### Phase 8: release gate

An e2e scenario for `vz` on the owner's Mac (CI runners cannot run VZ guests), the public provider page, the
tray release that shows `vz*` boxes, the changelog line.

Built (2026-12-06, `feat/vz-phase8`), nothing run live.

- **e2e.** Three targets in `pnpm e2e` (`e2e/src/lib/targets.ts`), all in `--targets all`: `vz` (S1-S5, S9,
  S12), `vz-omarchy` (S1-S5, S12; checkpoint steps skip) and `vz-macos` (S1-S3, S5, S12; no S4 because its
  postgres runs in docker, no checkpoints, no restore check because `stop` is a guest shutdown). Each skips,
  with the reason, off an Apple silicon Mac, and `vz-macos` also off macOS < 27 or when two macOS VMs already
  run outside the e2e home (`e2e/src/lib/vz.ts`, from the `agentbox-vz` helper processes). `vz-macos` holds at
  most two boxes, less the user's own running macOS VMs. S1 runs `doctor -p <provider> --json` in place of a
  login. New S12 (`s12-vz-screen.ts`): `nativeScreen` in the payload, `screen --native` open/focus/hide (and
  the headless refusal on `vz`), `--screenshot` PNG + judge, web VNC from the Mac's LAN address through a
  screen ticket (302, sandboxed noVNC page, RFB greeting over the proxied WebSocket, the macOS noVNC patch),
  and a headless-Chrome picture of that viewer + judge. S3 gains "stop saved the VM and start restored it"
  from the box's `lifecycle.log`; a cold boot passes only on a locked screen. Steps that need an unlocked
  screen skip on a locked one, and window steps wait for a locked screen or a minute without input. The
  e2e home now keeps `~/.agentbox/vz/{images,ipsw,bin}` across runs (bases too on `--reuse-bake`), seeds an
  empty cache from the user's own with APFS clones, stops every e2e helper before wiping the home, and the
  sweep removes leaked vz box dirs. `pnpm e2e --plan` prints the matrix with every skip and runs nothing.
  The gate: `pnpm e2e --targets vz,vz-omarchy,vz-macos --no-tray`, with the screen unlocked and the Mac idle.
- **Docs.** `vz.mdx` reordered (Linux, macOS, Omarchy, then the screen for all three), a three-way comparison
  table at the top, the stale "macOS and Omarchy come later" callout and the Omarchy checkpoint key removed;
  the three providers added to core concepts, the DinD table, the CLI provider paragraph, `box.size` and the
  bench page list.
- **Changelog.** Five `[Unreleased]` bullets (the three providers, web VNC from another device, `screen
  --native`), all marked preview.
- **Tray** (`feat/vz-screen`): provider labels, settings icons and setup cards for the three providers.

Found while doing it, left as is: bench rows from a vz box cannot be posted. `BENCH_PROVIDER_IDS` lists the
three vz pages, but `PROVIDER_IDS` in `packages/usage-view/src/schema.ts` (and so the `BENCH_PROVIDERS`
enum the receiver validates) does not include them.

**Still unverified live across Phases 2-7** (the e2e gate covers the starred ones on an unlocked, idle Mac):

- A logged-in agent turn that pushes through the CLI, hub and relay, on every kind: `agentbox claude
  --provider vz` (Phase 2), `vz-macos` (Phase 6) and `vz-omarchy` (Phase 7) (*, S2).
- A successful restore after `stop` on an unlocked screen, through the helper (Phases 1, 3) (*, S3), and
  save/restore across a real host reboot (Phase 3, not in the gate).
- A window screenshot PNG with the screen unlocked, for `vz-macos` and `vz-omarchy` (Phase 4) (*, S12), and
  whether a closed window leaves the window server's list.
- A macOS picture over web VNC with the screen unlocked (Phase 4) (*, S12), and remote web VNC for docker
  and hetzner boxes through the same proxy (not in the gate).
- The Omarchy web VNC route from the hub and a full `agentbox vz-omarchy claude` (Phase 7) (*, S12 and S2).
- `xcodebuild` in a `vz-macos` box from a shared real Xcode (Phase 6; this Mac has no Xcode; not in the gate).
- Git LFS, openclaw and adding an agent to a live box on `vz-macos` (Phase 6, open).
- A tray build that shows `vz*` boxes, not yet released (no tray release in this phase).

### Phase 9: CI-built bases, downloaded by fingerprint

Only after the local bakes work. CI builds the `vz` and `vz-omarchy` bases and publishes them to GHCR as OCI
artifacts tagged by the bake's fingerprint (the install script and runtime assets, plus the Ubuntu image or the
pinned Omarchy ISO). `prepare` and a create that finds no base pull the artifact for the current fingerprint and
bake locally only on a pull miss, the same order the docker box image follows (`pullOrBuild` in
`packages/sandbox-docker/src/image.ts`, `registryRefForSha` in `packages/sandbox-core/src/box-registry.ts`),
and `box.imageRegistry=""` forces the local bake as it does for docker. The disks are compressed sparse raw,
split into resumable parts.

CI cannot run VZ guests, so it builds the disks differently from the local bake: on an arm64 Linux runner, in
a privileged container or a nested VM, with the same install script for Ubuntu and Omarchy's own installer
(the ISO's orchestrator, or `pacstrap`) for Omarchy [I].
Phase 9 starts by proving that a CI-built disk boots under VZ on the Mac and passes the same checks as a local
bake.

**macOS bases stay local.** Apple's licence lets a user run macOS in a VM on their own Mac; it does not let
AgentBox distribute a macOS disk image. `vz-macos` is always baked on the user's Mac from Apple's IPSW.

PoC (2026-12-06), `vz` (Ubuntu): **passes** [T]. Built in a privileged `node:24-bookworm` arm64 container
on Docker Desktop, which has no `/dev/kvm`, so no KVM and no VZ were involved; GitHub's `ubuntu-24.04-arm`
runners have no KVM either, and the method needs only `sudo`, loop devices and a chroot. The method
(`packages/sandbox-vz/scripts/ci/build-vz-base.sh`):
- loop-mount Ubuntu's noble arm64 cloud image (checked against `SHA256SUMS`, converted to raw) by partition
  offset, because a container has no udev for `losetup -P`;
- grow it to 32 GB (`sfdisk --relocate gpt-bak-std`, grow partition 1, `resize2fs`);
- mount `/boot` and `/boot/efi` by label, bind `/dev`, `/proc` and `/sys`, mount a tmpfs on `/run`, and run
  the unchanged `install-box.sh` in a chroot. Shims stand in for `cloud-init status` and `sysctl`, a
  `policy-rc.d` blocks service starts, and the host's `resolv.conf` is copied in;
- generalise: `cloud-init clean --logs`, `/etc/machine-id` set to `uninitialized`, then remove the netplan
  file, host keys and caches, run `fstrim` and `e2fsck -fn`.

One trap: `cloud-init clean --machine-id` in a chroot deletes `/etc/machine-id` (it sees no systemd), and the
guest then boots with no network and no SSH.

Numbers, on an M3 Max:
- Build: 97-102 s with the Ubuntu download. The local bake took 96 s in Phase 3.
- Disk: 3.5 GB allocated of 32 GB. The local base is 3.0 GB.
- Pack: 92 non-zero 64 MiB parts.

| zstd level | Packed size | Pack time (4 workers) | Ratio on a disk part | Compress speed | Decompress speed |
| --- | --- | --- | --- | --- | --- |
| 19 (chosen) | 1002 MiB | 218 s | 0.176 | 8 MB/s | 2.9 GB/s |
| 12 | 1105 MiB | 28 s | 0.190 | 79 MB/s | 2.9 GB/s |
| 3 | about 1.2 GB | 9 s | 0.206 | 658 MB/s | 3.7 GB/s |

For comparison, `gzip -9` reaches 0.221 at 35 MB/s.

Pulled from a local `registry:2` by `prepareVz` into a scratch HOME in 11 s: about 3 s of download for 85
unique parts and 8 s to write the sparse disk (3.5 GB allocated). A box from the pulled base was ready in
6.3 s and passed the local bake's checks:
- SSH as `vscode` with the box key, and that key alone in `authorized_keys`
- the runtime assets byte-equal to the fingerprint manifest (`agentbox-ctl`, `install-box.sh`, ...)
- node 24.23 with `cap_net_bind_service`, and the userns sysctl applied
- `agentbox-ctl bootstrap` in 1.6 s
- dockerd 29.1.3 on overlay2, and `docker run hello-world` worked
- noVNC 200 (Xvnc on 5901)
- `systemctl is-system-running` reported `running`
- destroy in 0.3 s

A box from a local bake of the same fingerprint passed the same checks (create 11.9 s).

PoC, `vz-omarchy`: its installer **runs** without VZ, but publishing the base is **not worth it**, so
Omarchy stays local-only [T]. The setup: a privileged arm64 container with qemu 7.2 under TCG (8 vCPU, 8 GB,
AAVMF firmware) booted the pinned 4.6.0 ISO, APFS-cloned with `cp -c`, together with the bake's cidata seed.
Omarchy's own installer exited with status 0, but it took **686 s**, against 22 s under VZ (31x slower). The
ESP holds the removable-media fallback `EFI/BOOT/BOOTAA64.EFI`, so the disk would likely boot under VZ even
though qemu's EFI variables stay behind. The remaining bake steps were not run under qemu: the LUKS keyfile
from the live ISO, the first unattended boot and `install-box-arch.sh`. They would need the orchestration
rewritten for qemu, and each boot is minutes under TCG. A CI build is estimated at 30-60 minutes on a
4-vCPU runner. Why it stays local:
- **The artifact would not be smaller than the ISO.** The disk is LUKS ciphertext, which does not compress:
  a 64 MiB part at 2 GB gzips to 57% (holes and ciphertext), and 4.8 GB is allocated. So the artifact would
  be about 4.5 GB, against the 6 GB ISO the local bake downloads once and caches.
- **The local bake takes 70 s** after that download.
- **Every user would share one LUKS master key and its keyfile.** A published encrypted disk with the key
  inside offers nobody any protection.

`PUBLISHED_VZ_BASES` is `['vz']`.

Deviations from the text above:
- **The fingerprint is the vz bake's own** (the hetzner runtime assets), so an artifact matches exactly the
  base `prepare` would bake from the same CLI. The Ubuntu image is not in it, the same as the local bake,
  which takes the current noble image. Its sha256 is recorded in the artifact's config instead.
- **The tag lives in the box image's repo**: `<box.imageRegistry>:vz-<fp16>`, beside `sha-<fp16>`. One
  `box.imageRegistry` then names every prebuilt base, and the package that is already public needs no new
  visibility step.

Built (2026-12-06). The pieces:
- **Artifact** (`src/base-artifact.ts`). An OCI image manifest with artifactType
  `application/vnd.agentbox.vz-base.v1`. The disk is cut into 64 MiB parts and all-zero parts are omitted.
  Each remaining part is zstd-compressed (level 19) as one layer
  (`application/vnd.agentbox.vz-disk.chunk.v1+zstd`), and identical parts share one blob. The config blob
  (`application/vnd.agentbox.vz-base.config.v1+json`) holds the part map (offset, length, raw sha256,
  digest) and the fingerprint with its file manifest.
- **Why zstd at 19, and 64 MiB parts.** Level 19 is 10% smaller than level 12, and only CI pays its pack
  time. Decompression runs at about 3 GB/s at every level, so the download remains the bottleneck. zstd
  ships in `node:zlib`, which adds no dependency. 64 MiB is small enough that a dropped connection loses
  little and the zero parts drop out, and large enough that a 32 GB disk is about 90 layers.
- **Client** (`src/registry.ts`). A minimal OCI distribution client over `fetch`: the bearer and basic token
  dance, Range reads, and monolithic upload. oras was not used, because it would add a Go binary to the CLI
  and the hub, and the protocol surface needed is four endpoints.
- **Pull** (`src/base-pull.ts`). It runs in the hub worker's prepare and in a create that finds no base
  (`VzFlavor.fetchBase`, Ubuntu only). The steps:
  - fetch each unique blob into `~/.agentbox/vz/pulls/<provider>-<fp16>/`; a partial `.part` is resumed with
    Range, and a blob that fails its sha256 is fetched again;
  - write every part at its offset, skipping all-zero 4 KiB blocks so the file stays sparse on APFS, and
    check each part's raw sha256;
  - write the disk into `<base>.pull/`, then rename it into place and record the base with `pulledFrom`.

  A lock directory holding a pid serializes pulls across hub job processes. A missing tag, an anonymous
  401/403, or a node without zstd (below 22.15) is a miss, and the bake follows. `--build` and
  `box.imageRegistry=""` skip the pull.
- **CI** (`.github/workflows/vz-base.yml`, `scripts/ci/vz-base.mjs`). It runs on `ubuntu-24.04-arm`, probes
  whether the tag exists, and builds, packs and pushes only when it does not; like `box-image.yml`, it has
  no path filter. It has never run: the first run, which publishes the first `vz-*` tag to GHCR, waits for
  the owner.
- **`vz-macos`** has no code path that pulls or publishes. `vzBaseRefFor` throws for any kind not in
  `PUBLISHED_VZ_BASES` (`['vz']`), and only the Ubuntu flavor has `fetchBase`.

Live [T]: the CI-built disk was packed, pushed to a local `registry:2`, pulled by `prepareVz` from a node
script with a scratch HOME (the CLI and hub were not involved), and booted as a box. The resumable,
checksum, fallback and `imageRegistry=""` paths are unit-tested against an in-memory registry. Not run: the
workflow itself, a pull from GHCR, and a create through the CLI and hub that pulls.

## 11. Later, not in these phases

- **`vz-macos` on macOS 26 hosts.** The offline Data-volume patch Lima and Lume use (§2, §6.2), for users who
  cannot move to 27.
- **`vz` as the default provider** on Macs without Docker. Not now (D5); revisit once `vz` has shipped a
  release.
- **A virtiofs workspace mode for `vz`.** Host `.git` at the same path, in-VM worktree, docker's create flow.
  Not for speed (the guest disk already matches Docker Desktop, §3.2); only if commits landing on the host at once
  are worth it and a hooks policy makes it safe.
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

- **Linux path assumptions** make macOS boxes the largest phase by far (§6.3). `synthetic.conf` removes the path
  part for now; if Phase 6 still grows past a session, split it (ctl, then agents).
- **The macOS 27 provisioning API is new** and has reported bugs (§2), none seen on 27.2.1; a host on 26 gets no
  `vz-macos` until §11's offline patch lands.
- **virtio-blk corruption reports.** Not reproduced under a monorepo build or a forced stop (§3.2); the helper
  keeps NVMe as a config value in case a user hits one.
- **Omarchy's installer is moving.** The cidata format, the mandatory LUKS and the `encrypt` hook are what 4.6.0
  does; a new pin can change any of them, so a pin bump reruns the Phase 7 checks.
- **Save/restore is fragile by design** (per user, per Mac, screen lock, OS updates): every restore failure falls
  back to a cold boot, never to a lost box.
- **The two-slot limit and its leak** are outside our control; the UI must say when another app holds a slot.
- **Omarchy aarch64 is experimental upstream**; a broken ISO blocks only `vz-omarchy`.
- **Licence.** A company using macOS boxes for its own development fits §2B(iii); offering them to others does
  not. AgentBox never hosts macOS VMs for anyone.
- **Testing** happens only on a real Mac (this one); nothing in CI covers the helper beyond compiling it.
