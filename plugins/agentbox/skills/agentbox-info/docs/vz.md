# Apple VZ (preview)

Run your agents in Linux, macOS or Omarchy VMs on your own Mac, through Apple's Virtualization framework

> **PREVIEW**
>
> The vz providers are in preview. `vz` (Linux) works end to end; `vz-macos` and `vz-omarchy` are
> earlier previews, with the limits listed in their sections.

Run each box in its own Linux virtual machine on your Mac, through Apple's Virtualization framework (the same one Docker Desktop and Apple's `container` use). Every box is a real VM with its own kernel, its own Docker engine, and full root, with no Docker Desktop, no account and no bill. A box boots in a few seconds from a base disk prepared once.

```bash
agentbox prepare --provider vz   # once: download the base (or bake it, about 3-5 minutes)
agentbox vz claude               # a box with Claude in it
```

Pick vz when you want a VM's isolation without a cloud: an agent that runs `docker`, changes kernel settings, or should simply not share a kernel with your Mac. Comparing options? See [local-docker](local-docker.md), [remote-docker](remote-docker.md) and [hetzner](hetzner.md).

Three providers share the same helper and the same commands:

| Provider                            | Guest                                  | In-box Docker | Checkpoints | `stop`                | Running at once   |
| ----------------------------------- | -------------------------------------- | ------------- | ----------- | --------------------- | ----------------- |
| `vz`                                | Ubuntu 24.04 arm64, headless           | yes           | yes         | saves the VM's memory | as memory allows  |
| [`vz-macos`](#macos-boxes-vz-macos) | macOS, with Xcode shared from your Mac | no            | no          | shuts the guest down  | 2 (macOS's limit) |
| [`vz-omarchy`](#omarchy-boxes)      | Omarchy (Arch Linux with Hyprland)     | yes           | no          | saves the VM's memory | as memory allows  |

Every box has a desktop you can open in the browser, and `vz-macos` and `vz-omarchy` boxes also have a window of their own on the Mac (see [The screen](#the-screen)). The sections below describe `vz` first; the macOS and Omarchy sections say what differs.

## Requirements

- A Mac with Apple silicon, on macOS 14 or later.
- The Xcode Command Line Tools (`xcode-select --install`). AgentBox compiles its small VM helper, `agentbox-vz`, from source on your Mac the first time it is needed.
- Free disk for the base (about 3 GB) and for each box. Boxes are copy-on-write clones of the base, so a new box costs almost nothing until it writes.

`agentbox doctor` checks all three.

## Set up

There is no login. Bake the base once:

```bash
agentbox prepare --provider vz
```

`prepare` first looks for a prebuilt base. AgentBox publishes one for each runtime version, built on GitHub's arm64 runners from the same install script, and the first `prepare` downloads it (about 1 GB compressed, resumable, every part checked against its SHA-256) and writes it out as a sparse disk under `~/.agentbox/vz/bases/`, which takes about as long as the download. A create that finds no base downloads it the same way.

When no prebuilt base matches your AgentBox version (a version built from source, or a download that fails), `prepare` bakes it on this Mac instead: it downloads Ubuntu 24.04's arm64 cloud image (checked against Ubuntu's published checksums, then cached under `~/.agentbox/vz/images/`), boots it in a builder VM, installs the AgentBox runtime with the same script the Hetzner provider uses (`agentbox-ctl`, tmux, Docker, Node, the browser stack), and powers it off. To always bake locally, pass `--build` or turn the download off:

```bash
agentbox prepare --provider vz --build              # bake this once
agentbox config set --global box.imageRegistry ""   # never download a prebuilt base
```

Running `prepare` again is instant when nothing changed; after an AgentBox upgrade that changes the runtime it fetches or bakes the new base and removes the old one. Omarchy and macOS bases are never downloaded: both are always baked on your Mac.

The base carries no agent. Each box installs its agent when it is created (Claude takes about 10 seconds), and your agent settings, skills and login are copied in the same way as for the other providers.

The bake always runs on **this Mac's** hub, even when a [control box](deployed-hub.md) is configured: a vz base is a file on this Mac, and only this Mac can run its boxes. For the same reason vz boxes are always created here, never on a control box. They are not registered on the control box either: their pushes and host requests go through this Mac's hub.

## Use it

```bash
agentbox vz claude                    # create a box and attach Claude
agentbox create --provider vz         # just the box
agentbox create --provider vz --size 8x16   # 8 vCPUs, 16 GB of memory
```

Or make it the default for a project with `box.provider: vz` in [`agentbox.yaml`](agentbox-yaml.md).

Everything else works as for any box: `agentbox list`, `attach`, `agentbox git push` through the relay, `url`, `pause` and `resume`, `stop` and `start`, checkpoints, `destroy`.

## How it works

Each box is a directory under `~/.agentbox/vz/boxes/<id>/` holding the VM's disk (an APFS clone of the base), its cloud-init seed, its configuration, and an SSH key minted for that box. One `agentbox-vz` helper process per box owns the VM; it outlives the CLI and the hub, so a hub restart leaves your boxes running.

The VMs sit on macOS's private NAT network. AgentBox reaches each one over a single SSH connection (the same model as [Hetzner](hetzner.md)), which carries every command, file copy and port forward. Box web apps get a local forward and, with [Portless](web-apps-and-tunnels.md#same-url-inside--out), the same `https://<box>.localhost` address inside and outside the box.

Every box boots with its own MAC address, machine id and cloud-init instance, so boxes never share an address or an identity.

| Action           | What happens                                                        | Typical time |
| ---------------- | ------------------------------------------------------------------- | ------------ |
| create           | clone the base, boot, wait for SSH                                  | 6-8 s        |
| `pause`/`resume` | the VM is frozen in memory (it keeps its RAM)                       | instant      |
| `stop`           | the guest flushes its disk, then the VM's memory is saved to a file | 1-2 s        |
| `start`          | the saved memory is restored, so processes carry on where they were | about 1 s    |
| `checkpoint`     | the guest flushes, pauses for an instant, its disk is cloned        | under 0.1 s  |
| `destroy`        | the VM is stopped and the box directory deleted                     | under 1 s    |

### Stop and start

`agentbox stop` saves the box rather than shutting it down: its memory goes to a file in the box directory (about 200 MB for an idle box) and the VM's RAM is freed. `agentbox start` restores it, and the agent, its tmux session and anything you left running come back as they were.

When macOS refuses the restore, the box cold boots from its disk instead (6-8 s): your files are there, running processes are not. macOS refuses it while the screen is locked, after a macOS update, and for another user. AgentBox notes it in the box's `lifecycle.log` and in the hub log, and `agentbox doctor` lists boxes whose last start came back cold. A box that cannot be saved (the guest did not answer over SSH) is shut down cleanly instead.

### After a hub restart or a reboot

The VMs outlive the hub: after a hub restart, `agentbox recover` (or the next command on the box) finds each running box by its helper's pid file and socket and reconnects, with no restart. A reboot of the Mac stops every VM; the boxes then read as stopped, and `agentbox start` (or `agentbox recover`, or the persistent-box loop for `--persistent` boxes) brings each one back, from its saved memory where it was stopped with `agentbox stop`.

## Checkpoints

```bash
agentbox checkpoint create warm --set-default   # from inside the project
agentbox vz claude                              # new boxes start from it
```

A checkpoint is an APFS clone of the box's disk under `~/.agentbox/vz/checkpoints/`, taken in milliseconds with the guest flushed and paused for an instant; the box keeps running. A stopped box is cloned as it is, without starting it. It shares blocks with the box, so it costs only what changes afterwards. A box created from a checkpoint (`--snapshot <name>`, or the default set with `--set-default` / `box.defaultCheckpointVz`) is a new machine: it gets its own MAC address, SSH key, host name and machine id. The checkpoint holds the disk only, not the memory: the new box cold boots. `agentbox checkpoint rm` deletes the clone.

## Sizes

`--size <cpus>x<memory GB>[x<disk GB>]` (or `box.sizeVz`). The default is `4x8` with a 64 GB disk; `--size 8x16x128` gives a 128 GB disk. The disk is a sparse file, so only what the box writes takes space. CPU and memory are fixed while the box runs.

Before a box starts, AgentBox checks that the Mac can hold it: its memory, minus what running vz boxes hold, minus 20% of RAM (at least 4 GB) kept for macOS. A start that does not fit is refused with the numbers rather than letting the Mac swap.

## Memory

A box's memory is reserved by its size but taken from the Mac only as the guest touches it, and nothing is given back while the box runs:

- An **Omarchy** box costs about 3.5 GB after boot. Once it has run a build (or anything that fills the page cache) it holds its full size, and keeps it.
- A **macOS** box holds its full size from boot.
- A box started from its saved memory (`agentbox start` after `agentbox stop`) holds its full size at once.

Only `agentbox stop` gives the memory back (a paused box keeps it). See what each running box uses and holds with `agentbox status <box>` (`memory  0.9 GB in use, 2.8 / 8 GB held on this Mac`), the MEM column of `agentbox ls` (`0.9/8G (Mac 2.8)`: in use against the size, then what the Mac holds; and `memory` in `ls --json`, with `guestUsedMiB` for the guest's own use), `agentbox top` (memory, CPU% of the VM's process and the disk's allocated size, refreshed live), the box's page in the hub, or the menu-bar app. `agentbox doctor` lists every running vz VM and their total against your Mac's RAM and the reserve kept for macOS. A box holding its whole size while it uses little is normal: the guest touched that memory once (a build, a browser) and VZ does not take it back. A box restored from its saved memory is counted at its size plus VZ's overhead (about 600 MB), as macOS reads it high after a restore.

## Disk and cleanup

`agentbox doctor` shows what vz keeps on disk (bases, boxes and their save files, checkpoints, downloaded images) and how many of macOS's NAT addresses are in use. A clone's size counts the blocks it shares with its base, so the free space on the volume is the honest number.

`agentbox prune --provider vz` lists box directories that no box record owns (left by a crash, or a half-made box) and deletes them on confirmation.

## Caveats

- **The VMs live on your Mac.** They use its memory while they run (a paused box keeps it; a stopped one does not). See [Memory](#memory).
- **A refused restore costs processes, not files.** See [Stop and start](#stop-and-start).
- **Arm64 only.** The guest is arm64 Linux, so images and binaries must have an arm64 build. Google Chrome has none; the in-box browser is Chromium, fetched on first use.

## macOS boxes (vz-macos)

> **PREVIEW**
>
> macOS boxes are an early preview. Claude Code, Codex, OpenCode and Pi run in them; there are no
> checkpoints yet.

The `vz-macos` provider runs each box in its own **macOS** virtual machine on your Mac, for agents that need Xcode, Swift, or anything else that only runs on macOS.

```bash
agentbox prepare --provider vz-macos   # once: bake the macOS base (about 10 minutes, plus the download)
agentbox vz-macos claude               # a macOS box with Claude in it
```

### Requirements

- A Mac with Apple silicon on **macOS 27 or later**. The first boot of a new guest uses a provisioning API that macOS 27 added; on an older Mac `agentbox doctor` and `prepare` refuse `vz-macos` and say why.
- About 70 GB of free disk: Apple's restore image (about 26 GB, downloaded once into `~/.agentbox/vz/ipsw/`) plus the base (about 35 GB). Boxes are APFS clones of the base, so each costs only what it writes.
- At most **two macOS VMs running at once** on one Mac. This limit comes from Apple's licence and Virtualization framework, and VMs from other apps (UTM, Parallels, tart) count toward it. Stopped boxes hold no slot, so you can keep more than two.

> **Licence**
>
> Apple's macOS licence (section 2B(iii)) allows up to two macOS virtual machines on a Mac you own,
> for software development, testing during development, or personal non-commercial use. It does not
> allow offering them to others. AgentBox always bakes the macOS base on your Mac from Apple's own
> restore image, never shares or uploads it, and never creates a macOS box on a control box. Using
> macOS boxes within those terms is up to you.

### Bake the base

```bash
agentbox prepare --provider vz-macos
```

The bake asks Apple's catalog for the latest restore image this Mac supports, downloads it (resumable, kept for the next bake), installs macOS into a new VM, and boots it once with a provisioned `vscode` admin user and Remote Login turned on, so no Setup Assistant appears. Over SSH it then installs, without any window:

- the Xcode Command Line Tools (clang, git, make, python3) and Node 24, with pnpm and yarn through corepack;
- tmux (built from source), so `agentbox shell` and agent attach work as on Linux;
- the `/workspace`, `/home` and `/run` paths the other providers use (through `synthetic.conf`), and the Mac's time zone;
- the same `git`, `gh` and host-tool shims as the Linux boxes, so `git push` and `gh pr create` in the box go through your Mac's relay;
- Screen Sharing, for a VNC view of the box's desktop (see [The screen](#the-screen)). macOS keeps its permissions database read-only inside the VM, so the bake shuts the VM down once and grants Screen Sharing its Screen Recording and input permissions from your Mac, on the stopped disk;
- `agentbox-ctl`, the in-box supervisor.

Like the Linux base it carries no agent: `agentbox vz-macos claude` installs Claude Code in the box on first use (Anthropic's native installer, which has a macOS build), and the same goes for `codex`, `opencode` and `pi` (from npm). It shuts the VM down and keeps its disk under `~/.agentbox/vz/bases/vz-macos/`. With the restore image already downloaded the bake takes about 10 minutes (3-4 to install macOS, the rest for the tools). Like the Linux base, it always runs on this Mac and is reused until AgentBox changes what goes into it.

### Use it

```bash
agentbox vz-macos claude                          # also: codex, opencode, pi
agentbox create --provider vz-macos --size 8x16   # 8 vCPUs, 16 GB (default 4x8)
agentbox shell <box>                              # a shell in the box, in tmux
```

Each box clones the base's disk, gets a new machine identity (serial number, hardware UUID and MAC address), its own SSH key and its own host name, and boots. The first create prints the licence note above once.

| Action    | What happens                                    | Typical time |
| --------- | ----------------------------------------------- | ------------ |
| create    | clone the base, boot macOS, wait for SSH        | 22-24 s      |
| `stop`    | the guest shuts down; the disk stays            | 6-7 s        |
| `start`   | cold boot from the box's disk                   | 7 s          |
| `destroy` | the VM is stopped and the box directory deleted | under 1 s    |

When both slots are taken, a create or start refuses and names the boxes holding them:

```
vz-macos: 2 of 2 macOS slots in use (ios-build (vzm-...), docs (vzm-...)). ...
Stop one of them (`agentbox stop <box>`) and try again.
```

Claude Code in a macOS box reads its login from `~/.claude/.credentials.json`, which AgentBox writes as on Linux (an SSH session cannot use the box's Keychain). Git pushes go through the relay on your Mac like any cloud box's.

### Xcode

The base has the Command Line Tools, which have no `xcodebuild`. To build with full Xcode in a box, share the Xcode installed on your Mac:

```bash
sudo xcodebuild -license                                       # once, on your Mac, if you have not accepted it yet
agentbox config set --global box.vzMacosXcode /Applications/Xcode.app
agentbox vz-macos claude
```

A new box mounts that Xcode read-only at `/Applications/Xcode.app` (a virtiofs share of your Mac's copy, so it takes no space in the box), selects it with `xcode-select`, copies over your Mac's acceptance of the Xcode licence, and runs Xcode's first-launch setup once. No Apple ID is used in the box, and nothing is downloaded. The key is read from your global config only: a project config or `agentbox.yaml` cannot share a folder of your Mac into a box. It applies to boxes created after you set it.

The box's macOS must be one that Xcode supports, which holds while the base is the same macOS as your Mac. If your Mac has not accepted the licence, the box still gets the mount and the create says what to run. A box created with Xcode shared needs it at the same path to start: if you move or delete that Xcode, recreate the box.

### A clean Mac, for testing a first install

A macOS box normally has Node on the PATH and tells Claude Code it runs in an AgentBox box. To test how a first install behaves on a Mac nobody has set up, turn both off for new boxes:

```bash
agentbox config set --global box.vzMacosClean true
agentbox vz-macos claude
```

In such a box `node`, `npm` and `npx` are not found (AgentBox's own supervisor keeps a private copy of Node), and Claude Code gets no AgentBox instructions, so it does not know it runs in a sandbox. `sudo` still needs no password. Codex, OpenCode and Pi still get the box instructions. The setting is read from your global config and applies to boxes created after you set it; unset it with `agentbox config unset --global box.vzMacosClean`.

### Caveats

- **Only Claude Code, Codex, OpenCode and Pi.** Other agents (OpenClaw, plugin agents) are refused at create; use `vz` for them.
- **No Git LFS.** The Command Line Tools have no `git lfs`.
- **No in-box Docker.** macOS guests get no nested virtualization.
- **No checkpoints.** `agentbox checkpoint` and `--snapshot` refuse a `vz-macos` box.
- **`stop` is a guest shutdown.** The box's files survive; its processes do not.
- **Bigger than a Linux box**: 8 GB of memory by default while it runs, and a 64 GB disk that grows as the box writes.

## Omarchy boxes

> **PREVIEW**
>
> `vz-omarchy` is a preview on top of the vz preview, while Omarchy itself calls its aarch64 build
> experimental.

`vz-omarchy` runs each box as an [Omarchy](https://omarchy.org) desktop (Arch Linux with the Hyprland compositor) instead of a headless Ubuntu. Everything said for `vz` applies: the same helper, the same SSH connection, the same sizes, and `stop` saves the VM as on `vz`. There are no checkpoints yet. What it adds is a screen your agent can use and you can watch.

```bash
agentbox prepare --provider vz-omarchy   # once: install Omarchy and bake the base (a few minutes)
agentbox vz-omarchy claude               # an Omarchy box with Claude in it
```

The bake downloads Omarchy's pinned 4.6.0 aarch64 ISO (about 6 GB, checked against a pinned SHA-256, cached under `~/.agentbox/vz/images/`) and installs it unattended with Omarchy's own installer. The disk is encrypted with LUKS, as every Omarchy install is; the base unlocks itself at boot with a keyfile inside the encrypted disk, so a box never stops at a password prompt and no passphrase is kept anywhere. The bake then adds the AgentBox runtime (`vscode` with passwordless sudo, `agentbox-ctl`, Docker, Node, the browser tools) and a VNC server. Its config keys are `box.sizeVzOmarchy` and `box.imageVzOmarchy`.

**The screen.** Hyprland runs logged in as `vscode` from the first boot. The box's VNC screen is `wayvnc`, behind noVNC on the box's loopback, reached over the box's SSH connection like any vz box's screen. The native window of the `agentbox-vz` helper shows it too, with your keyboard captured: the Command key arrives in the guest as Super, so Omarchy's own shortcuts (Command-Return opens a terminal) work as on an Omarchy machine.

**Caveats.**

- **No idle lock.** The screen is reached through the VM window or your own VNC session, and the box user has a random password nobody knows, so the bake turns hypridle's lock off and every boot turns on Omarchy's own "stay awake" setting, which keeps the Omarchy shell from locking after 5 idle minutes.
- **Terminals open in the project.** A terminal that would open in the home folder opens in `/workspace`, and Omarchy's agent launcher, which starts in `~/Work`, lands there too (`~/Work` is a link to `/workspace`), so `claude` starts in a folder it already trusts. Omarchy's first-run invitations (agent setup, themes, Wi-Fi) are left out of the base, since AgentBox has already set up the agent.
- **No checkpoints.** `agentbox checkpoint` and `--snapshot` refuse a `vz-omarchy` box.
- **Omarchy's own shortcuts.** Omarchy's tmux configuration binds some keys (for example Alt-Return) at the top level, which an agent's TUI under tmux may expect for itself.
- **Pinned packages.** The base keeps the ISO's packages. A few tools Omarchy does not ship (npm, git-lfs, wayvnc) come from the Arch Linux ARM mirror at bake time, and noVNC and websockify from their pinned releases.

## The screen

Every vz box has a desktop you open in the browser, and the desktop kinds (`vz-macos`, `vz-omarchy`) also have a window of their own on the Mac.

```bash
agentbox screen <box>                   # the box's desktop over noVNC, in your browser
agentbox screen <box> --native          # the VM's own window, on the Mac that runs the hub
agentbox screen <box> --native --hide   # close that window; the box keeps running
agentbox screen <box> --screenshot shot.png   # a PNG of the VM's window
```

**In the browser.** `agentbox screen`, the hub web UI's Screen button and the tray's Open Screen all open the box's noVNC viewer. A `vz` box shows its Xvnc desktop, a `vz-omarchy` box its Hyprland screen, a `vz-macos` box macOS through Screen Sharing (signed in with the box's VNC password; nothing to type), showing the logged-in desktop, with your mouse and keyboard. A `vz-macos` box made from a base baked before AgentBox granted Screen Sharing its permissions shows a black screen: run `agentbox prepare --provider vz-macos` and create the box again.

**From another device.** The viewer lives on the box's loopback on your Mac, so a phone or another computer cannot open its address. When you open a box's screen from the hub web UI on another device (over your LAN, or through `agentbox hub expose --tunnel cloudflare`), the hub serves the viewer itself, under `/screen/<ticket>/` on the hub's own address. The signed-in Screen button mints the ticket; it expires after 15 idle minutes and after 12 hours at most. The proxied page runs sandboxed: it never sees your hub sign-in, and the box's page cannot call the hub. This works only through the hub on the Mac that runs the box: a [control box](deployed-hub.md) cannot show a vz box's screen yet.

**The native window.** `--native` opens the window of the box's `agentbox-vz` helper on the Mac that runs the hub, or brings it to the front; the tray's **Show Screen** does the same. It shows in the Dock and the app switcher as **AgentBox Screen**, with the box's name as the window title. Its icon is a screen in the guest's color: orange for `vz`, dark navy for `vz-omarchy`, light gray for `vz-macos`. Your keyboard is captured while the window has focus. Closing the window never stops the box.

The window's toolbar:

- **Control / View only.** Control sends your keyboard and mouse to the box. View only lets you watch: nothing you type or click reaches the box, and the clipboard is not shared.
- **Fit / 100%.** Fit scales the screen to the window. 100% shows one box pixel per point, and scrolls when the screen is larger than the window. The status bar shows the box's display size and the current scale.
- **Copy** puts a screenshot of the box's screen on the clipboard. **Camera** saves one to your Desktop, named after the box.
- **Command key** sends system shortcuts (Command-Tab, Command-Space) to the box while the window has focus. It is on by default; turn it off to keep them on your Mac.
- **Full screen** toggles full screen.
- **Open Web** opens the box's web URL in your browser. It shows only when the hub resolved one.

With the box holding your keyboard, press Control-Command together to take the keyboard back; click the screen to give it to the box again.

**Paste in the browser.** In the noVNC viewer of a `vz` or `vz-omarchy` box, Command-V pastes your Mac's clipboard into the box: the page reads it from the browser, sends it to the box's clipboard, then presses Shift-Insert in the box, which pastes in Chromium, GTK apps, xterm, foot and alacritty. Control-V (the key to use from a Windows or Linux computer) sends the clipboard first, then Control-V as typed. Text only, and only toward the box: text copied in the box stays in the box (the noVNC side panel's Clipboard field shows it). AgentBox writes this into the box's noVNC at every boot, so older boxes get it on their next start; a viewer tab opened before needs a reload. The hub's Screen button and the tray's Open Screen load the same page. A `vz-macos` box does not get it.

**Clipboard.** On a `vz-omarchy` box, text you copy on the Mac pastes in the box's window, and text copied in the box pastes on the Mac, in Wayland and X11 apps alike. The clipboard is shared only while the box's window has focus: with the window closed or in the background, the box can neither read nor replace your Mac's clipboard. Text only; files and images do not cross. A `vz-macos` box shares nothing: Apple's Virtualization framework has no clipboard channel for a macOS guest. A box created before clipboard sharing has no clipboard device, and a base baked before it has no guest agent: run `agentbox prepare --provider vz-omarchy` and create the box again. A `vz` box is headless (it has no screen device), so `--native` and `--screenshot` refuse it and point at `agentbox screen`. The hub routes are `POST /api/v1/boxes/{id}/display` and `GET /api/v1/boxes/{id}/screenshot` (see the [API](api.md)).

`--screenshot` captures the box's screen as the window shows it, without the toolbar (at 100%, the part in view), opening the window for a moment when it is closed. macOS refuses the capture while the Mac's screen is locked; the command says so.
