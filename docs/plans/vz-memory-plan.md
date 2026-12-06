# vz memory: admit by real use, balloon idle boxes

Status: **Phase 0 done (2026-12-06): the balloon does not give memory back, so Phase 3 is off.**
**Phase 2 dropped (owner decision 2026-12-06):** without a working balloon, admitting by real use risks
an OOM, since a box only grows and nothing takes memory back but `stop`. What remains is honest
accounting (Phase 1, reduced): each running vz box's real use shown against its size. Admission keeps
counting configured sizes. Findings and the go / no-go per phase are in
[Phase 0 results](#phase-0-results-2026-12-06).
Target guests: **vz-macos and vz-omarchy** first (the desktop boxes, which are the big ones); Ubuntu `vz`
comes along for free where the Linux path covers it. Open items as they come:
[`vz-memory-backlog.md`](./vz-memory-backlog.md).

## The problem

A vz box's memory is fixed at boot (`--size <cpus>x<memGB>`, default 8 GB for every vz kind) and the hub
admits a create or start only when this Mac's RAM, minus a reserve (20%, at least 4 GB), minus the
**configured** size of every running VM and bake builder, still holds it
(`admit()` / `runningVms()` in `packages/sandbox-vz/src/backend.ts`, plan §5.6 of
[`apple-vz-provider-plan.md`](./apple-vz-provider-plan.md)). On a 96 GB Mac that is about nine 8 GB boxes,
however little they use.

What the VM really costs the Mac is different:

- VZ commits guest memory lazily: the helper process's footprint grows as the guest touches pages, so a
  freshly booted box costs far less than its size.
- It only grows. Linux fills spare memory with page cache (a build, `pnpm install`, a browser), macOS
  with its own caches, and VZ has no free-page reporting: memory the guest frees is not handed back.
  A busy box ends near its full size and stays there.
- `stop` saves the VM's memory to disk and frees all of it; `pause` keeps all of it.

Every VM is already created with a `VZVirtioTraditionalMemoryBalloonDeviceConfiguration`
(`native/vz-helper/Helper.swift`), but nothing ever sets its target.

## Goal

Run more desktop boxes on one Mac than their configured sizes add up to, without the Mac swapping and
without a box hitting an out-of-memory kill:

1. Admit by what the running VMs **really** hold, with a cap on how far the configured sizes may exceed RAM.
2. Squeeze idle boxes with the balloon, so what they hold drops back to what they use plus a margin.
3. Give the memory back before a box needs it: when its agent starts a turn, its screen opens, or the
   guest itself runs low.

Not a goal: changing a box's configured size while it runs (VZ fixes it at boot; a resize stays
stop, edit, start), or memory-state forks.

## What must be measured first (Phase 0)

Apple documents the balloon API but not its effect. Each item below decides the design, so each gets a
number in this doc before Phase 1 starts. Measure on this Mac, on a **vz-omarchy** and a **vz-macos** box
(and Ubuntu `vz` if it costs nothing extra), with a scratch `HOME` and relay port (never the owner's
`~/.agentbox` or 8787 hub).

| # | Question | How |
|---|---|---|
| M1 | What does an idle box cost the Mac right after boot, and after a realistic workload? | The helper's `phys_footprint` (`footprint <pid>`, or `task_info` `TASK_VM_INFO` in the helper), sampled after boot, after a heavy job in the guest (a `pnpm install` + build in `/workspace`, a browser with a few tabs on the desktop), and 10 minutes after it ends. Also the guest's own view (Linux `/proc/meminfo` `MemAvailable`; macOS `vm_stat` / `memory_pressure`). |
| M2 | Does inflating the balloon actually lower the helper's footprint? | Set `targetVirtualMachineMemorySize` from the helper (a test-only op on `helper.sock`) to the guest's used memory plus 1 GB; re-measure `phys_footprint` over the next 60 s. This is the whole point: if VZ keeps the pages mapped after the guest gives them up, the balloon is useless for us. |
| M3 | Does a macOS guest honor the balloon at all? Does Omarchy's kernel load `virtio_balloon`? | macOS: same as M2 on a vz-macos box. Omarchy: `lsmod`, `/sys/bus/virtio/drivers/virtio_balloon`; if missing, whether the bake can load it. |
| M4 | How fast does it give memory back? | From a squeezed box, set the target back to the full size and time how long until the guest's `MemTotal` / free memory recovers; then run the heavy job right after a deflate and note any stall. Decides the margin and whether deflating on "turn starts" is soon enough. |
| M5 | What does squeezing too far do? | Target below the guest's working set: does the guest swap (Omarchy has a swapfile?), stall, or OOM-kill? Which process does Linux kill first (the agent? the compositor?), and what does macOS do? Decides the floor per guest kind. |
| M6 | Does a balloon target survive `stop`/`start` (save/restore) and `pause`/`resume`? | Squeeze, save, restore, read the device's target and the footprint. |
| M7 | What does macOS itself do under pressure with several big VMs? | Optional, only if M2 fails: oversubscribe on purpose (configured sizes 1.5x RAM) and watch the memory compressor and swap with `memory_pressure` / `vm_stat`. The fallback design (admit by footprint without a balloon) depends on it. |

Record each result with the date, macOS version, guest version and the exact numbers. If M2 fails on both
guests, stop: the plan becomes "admit by footprint with a conservative cap" (Phase 2 alone) and the rest
moves to the backlog.

## Phase 0 results (2026-12-06)

Host: Mac15,10 (Apple M3 Max, 96 GB), macOS 27.2.1 (26B131), Docker Desktop and the owner's own vz box
running alongside. Guests, 4 CPUs / 8 GB each, booted from `cp -c` clones of the owner's current bases
under a scratch `HOME` (no hub; the `makeVzBackend` / `makeVzMacosBackend` backends driven by a script):
**vz-omarchy** Omarchy 4.6.0, kernel `7.3.6-29-omarchy`; **vz-macos** macOS 27.2.1 (26B131). Ubuntu `vz` was
not run: every failure below is on the host side of VZ, which Ubuntu shares with Omarchy. Helper built from
this branch (the `memory` op below). MiB throughout.

### Where the memory is, and how to read it

- **The guest's memory is not in the helper.** VZ runs each VM in its own XPC service process,
  `com.apple.Virtualization.VirtualMachine`, a child of launchd. The helper's own footprint is 22 MiB
  whatever the guest does. `footprint <helper pid>` (what this plan first proposed) measures nothing useful.
- The helper finds its service process by the box disk it holds open (same device and inode; the
  `responsible pid` of the service is whoever spawned the helper, so it cannot tell two boxes apart) and
  reads `proc_pid_rusage` (`ri_phys_footprint`, no entitlement needed for a process of the same user).
  This is the `memory` op on `helper.sock` (`HelperClient.memory()`), kept from this phase.
- **The ledger is honest for a cold-booted VM and high after a restore.** Checked against the host:
  read `phys_footprint`, force-stop the VM, and see how much `vm_stat` free memory comes back.

  | VM | `phys_footprint` | Freed by a force stop |
  |---|---|---|
  | Omarchy, cold boot, idle 40 s | 3710 | 3741 |
  | macOS, cold boot, 15 s | 8340 | 8408 |
  | Omarchy, restored from a save, no balloon | 10097 | 8595 |
  | Omarchy, restored, after balloon cycles | 15834 | 8330 |

  `footprint <pid>`'s own total (dirty regions) stayed near the real number (8327 for the last row);
  the kernel ledger is what drifts. Admission must cap what it counts at the configured size plus overhead.

### M1: what a box costs

- **Omarchy** costs 3.4 to 3.8 GB after boot (3380 at 20 s, 3770 at 40 s; the guest uses about 2.2 GB:
  `MemTotal` 7910, `MemAvailable` 5690). A `pnpm install` (11 s) and full `pnpm build` of this repo
  (63 s, 29 turbo tasks) in `/workspace` took it to 8129 within 30 s of the job starting and 8251 at the
  end, and it was **still 8251 nine minutes later** with 5926 MiB available in the guest. So one build
  leaves a box at its full size (8192 + about 60) for good. A browser on the desktop was not measured
  separately: the box was already at its ceiling.
- **macOS** fills its whole size on its own within about 15 s of boot (5350, 7906, 8210 at 3, 9 and 15 s;
  guest `vm_stat`: free 64, active 3.6 GB, inactive 3.5 GB, wired 0.8 GB, nothing compressed). An idle
  vz-macos box costs its configured size from the moment it boots.
- **A restore commits the full size at once.** The same Omarchy box held 6202 after a 4 GB job; after
  `stop` (save, 805 MB file in 1.96 s) and `start` (restore, 1.45 s) it held 8595 real, before the guest did
  anything. A cold boot is the only way back to 3.5 GB.

### M2: does inflating the balloon lower what the Mac holds? No.

- **Omarchy, cold-booted:** target 3584 of 8192. The guest inflated all of it (`nr_balloon_pages`
  1179648 = 4608 MiB, in 1.4 s), and the host footprint **rose** from 3770 to 7678 and stayed there for
  60 s: the guest zeroes each page before handing it over (`CONFIG_INIT_ON_ALLOC_DEFAULT_ON=y`), which
  commits it on the host, and VZ never takes it back. Deflating and inflating again over pages already
  committed: 7682, unchanged for 100 s. `footprint` shows the guest region (`App-Specific Tag 1`) with
  0 B reclaimable.
- **Omarchy, restored from a save:** here the ledger follows the balloon (9255 to 4080 at target 3072;
  8712 to 7076 at 6144), but **host free memory does not move** (16890 to 16871 MiB) and a force stop
  right after still frees 8212. The pages stay resident; only the ledger stops counting them, and when the
  guest touches them again the ledger counts them twice (the 15834 row above). Whether macOS can reclaim
  those pages cheaply under pressure is part of M7 and was not measured.
- **macOS, cold-booted:** ledger 8210 to 8216, no change (and see M3).

### M3: do the guests honour the balloon?

- **Omarchy:** yes. `virtio_balloon` is built in (`CONFIG_VIRTIO_BALLOON=y`), bound as `virtio7`; it
  negotiates `MUST_TELL_HOST` and `DEFLATE_ON_OOM`. VZ offers no free page reporting (feature bit 5 off),
  though the kernel has `CONFIG_PAGE_REPORTING=y`. Nothing to change in the bake.
- **macOS:** the driver exists (`AppleVirtIOBalloon` in `com.apple.driver.AppleVirtIO`, matched at boot)
  but is unusable. It takes **four times** what it is asked (target 7936, that is -256 MiB: guest wired
  memory 815 to 1915; -1 GB: wired 828 to 5195), which looks like 4 KiB balloon page numbers read as the
  guest's 16 KiB pages. It **never gives memory back** (wired stayed 1912 for 25 s after the target went
  back to 8192, and further targets did nothing). A -4 GB target **hung the guest** within 15 s: no
  network, 0.3% CPU, no panic report, the unified log stops, until a force stop.

### M4: how fast does it give memory back? (Omarchy)

Inflating 4 GB took 1.4 s, starting 0.4 s after the op; deflating 4 GB took 4.1 s (about 1 GB/s), starting
0.36 s after. Fast enough for "deflate when a turn starts", had M2 passed.

### M5: what does squeezing too far do? (Omarchy)

At target 2048 the guest is left with 165 MiB available. Omarchy's swap is a 7.7 GB **zram** device (no
disk swap), so a compressible 4 GB allocation still succeeded, all in zram. An incompressible one
**stalled**: 500 MiB allocated in 25 s, `kswapd` page-allocation failures, **no OOM kill**, and
`DEFLATE_ON_OOM` released 14 MiB. Hyprland survived. Squeezing below the working set stalls the box rather
than killing anything, so a stuck box is the failure, not a dead agent. macOS: the hang in M3.

### M6: does a target survive save/restore and pause/resume? (Omarchy)

- **pause/resume** (7 ms / 20 ms): target and the guest's inflated balloon both kept.
- **save/restore:** the host side forgets the target (the device reads 8192 after the restore) while the
  guest keeps its balloon inflated (524288 pages) until the host sets a target again, even the same value.
  A controller would have to re-assert its target after every restore.
- vz-macos boxes do not save: their `stop` is a guest shutdown, so M6 does not apply.

### M7: macOS under pressure with several big VMs

**Not run.** It needs real host memory pressure (configured sizes about 1.5x RAM, all touched), and this
Mac is in daily use with the hub on it. It no longer gates anything: Phase 2 is dropped.

### Go / no-go

| Phase | Decision | Why |
|---|---|---|
| 1. Helper ops + client | **Go, reduced.** The `memory` op and `HelperClient.memory()` are in (this PR); `doctor` showing real use per box is what is left. No `balloon` op: it was built to measure, then removed, because nothing should set a target (and a macOS target can hang the guest). | The footprint is the one number worth surfacing. |
| 2. Admission by real use | **Dropped** (owner, 2026-12-06: without a balloon the OOM risk is too high). Was: **no-go until M7 runs.** With an overcommit of 1 it changes nothing; above 1 it admits boxes that later grow to their full size with no way to take memory back but `stop`, and what macOS then does (compress, swap) is exactly M7. The win is also small: vz-macos boxes are full from boot, and an Omarchy box is full after its first build. | M1, M2 |
| 3. Balloon controller | **No-go.** VZ never releases ballooned pages on a cold-booted VM (it even commits them), only hides them from the ledger after a restore, and the macOS guest driver over-inflates 4x and hangs. | M2, M3 |
| 4. Surfaces + docs | **Fold into Phase 1:** *used / size* in `status`, the hub and the tray, from `memory`. No "squeezed" state. | |

### Design changes

- The `memory` op reads the VM's XPC service, not the helper; the design section below is updated.
- Anything that counts real use (doctor, a future admission) counts
  `min(footprintMiB, configuredMiB + 600)` for a cold-booted box and `configuredMiB + 600` for a box whose
  helper reports `bootedFrom: "restore"` (it committed everything, and its ledger reads high). 600 MiB
  covers the largest overhead seen (8723 - 8192 on a restored box).
- Ways to really get memory back, for a later plan if they matter: a guest shutdown and a **cold** start
  (an idle Omarchy box drops from 8.2 to about 3.5 GB, at the cost of its session), or smaller default
  sizes for desktop boxes. A save/restore does not help: it commits the full size again.
- Re-run M2 and M3 on each new macOS: free page reporting in VZ, or a fixed macOS guest driver, would
  reopen Phase 3.

## Design (provisional, confirmed or changed by Phase 0)

### Helper: the `memory` op (done in Phase 0)

On `helper.sock` (`packages/sandbox-vz/src/helper-client.ts` is the only caller), `memory` returns
`{ configuredMiB, balloonTargetMiB, vmPid, footprintMiB, residentMiB, peakFootprintMiB,
helperFootprintMiB }`. The VM fields come from VZ's per-VM XPC service process, found by the box disk it
holds open (`native/vz-helper/Memory.swift`), and are absent until the VM has started. Cheap enough to call
every few seconds. A `balloon` op was built for Phase 0 and removed (M2, M3). The balloon device itself
stays in every VM's configuration: it is part of the device set a save file records.

### Guest signal (dropped with Phase 3)

The controller needed to know what the guest really uses, so it never squeezes below it.

- Linux (Omarchy, Ubuntu): `MemTotal - MemAvailable` from `/proc/meminfo` over the box's existing SSH
  ControlMaster.
- macOS: the equivalent from `vm_stat` (app + wired + compressed pages) or `memory_pressure -Q`, same channel.

One SSH read per box per controller tick (Phase 0 picks the interval; 15-30 s is the starting guess).
No new in-guest daemon unless the SSH read proves too slow.

### Admission (Phase 2, dropped)

`runningVms()` counts real use instead of the configured size (`min(footprint, configured + 600 MiB)` for a
cold-booted box, `configured + 600 MiB` for a restored one, see the Phase 0 design changes), and a new
config key caps oversubscription:

- `vz.memoryOvercommit` (number, default `1` until M7 says otherwise): the configured sizes
  of all running vz VMs may add up to this many times the RAM left after the reserve. `1` keeps today's
  behaviour exactly.

The refusal message keeps naming the numbers (real use, configured, cap) so the user knows what to stop.

### Balloon controller (Phase 3, dropped: M2 and M3 failed)

Kept for the record, should a later macOS make the balloon work. A loop in the hub's vz backend, one tick per running vz box:

- **Squeeze when idle.** A box whose agent has been idle (the hub's `agentStatus`) for N minutes, whose
  screen window is not open, with no exec running: target = guest used + margin, floored per kind.
- **Release first, ahead of need.** Deflate to the full size when a turn starts, the screen opens, an
  exec or `agentbox shell` starts, or the guest's free memory drops under the margin. Deflate is the
  safe direction and never waits for anything.
- **Never fight the user.** A per-box opt-out (`agentbox` flag or config key, decided in Phase 3), and no
  squeeze during a bake builder.

Margin and floors come from M4/M5; starting guesses: margin 1.5 GB, floor 3 GB for Omarchy (Hyprland +
a browser), 4 GB for macOS.

### Surfaces (Phase 1)

- **Hub payload.** A running vz box (vz, vz-omarchy, vz-macos) carries
  `memory: { usedMiB, sizeMiB }` on `/api/v1/boxes` and `/boxes/{id}`: `usedMiB` counted as in the
  Phase 0 design changes, `sizeMiB` the configured size. Absent for every other box, a paused or
  stopped one, and when the helper does not answer. The hub reads it from the helper while it builds the
  list (`vzBoxMemory()`, 1.5 s timeout per request), keeps a reading 5 s and a miss 30 s, so a polled
  list never waits on a dead helper twice in a row.
- **`agentbox status <box>`**: a `memory  3.6 / 8 GB` line; `status --json` carries `memory`.
- **`agentbox ls`**: a `MEM` column (`3.6/8G`), shown only when some box in the listing has a reading;
  `ls --json` carries the payload field as is.
- **`agentbox doctor`**, in the `vz` group: one `memory` row with the total of every running vz VM
  (all three kinds and bake builders) against the RAM left after the admission reserve, with the
  configured total beside it, then one row per VM.
- **Hub web box page**: a Memory row (used / size and a bar) in the Details card.
- **Tray**: built in parallel against the same payload field (its own repo).
- Public docs: `apps/web/content/docs/vz.mdx` "Memory" section, `api.mdx`, the CLI reference.

## Phases

Each phase is one session and one PR into `feat/vz-memory`.

0. **Measure.** Done 2026-12-06 ([results](#phase-0-results-2026-12-06)); the `memory` op and
   `HelperClient.memory()` landed with it.
1. **Real use, shown.** Final scope (2026-12-06): the hub payload field `memory: { usedMiB, sizeMiB }`
   on running vz boxes, `status` / `ls` / `ls --json`, `doctor` (per VM, and the total against RAM and
   the reserve), the hub's box page, and the tray (separately, against the same field), as listed under
   [Surfaces](#surfaces-phase-1). `vz.mdx` gets a "Memory" section saying what a box really costs
   (macOS: its size from boot; Omarchy: about 3.5 GB until its first build, then its size; nothing comes
   back until `stop`). Admission is unchanged: it still counts configured sizes.
2. ~~Admission by real use.~~ Dropped (owner, 2026-12-06): without a balloon, a box admitted on its
   current use grows to its full size with no way back but `stop`, so overcommitting risks an OOM.
3. ~~Balloon controller.~~ Dropped (M2, M3).
4. ~~Surfaces + docs.~~ Folded into Phase 1.

## Risks

- **M2 fails** (VZ keeps ballooned pages mapped): **happened.** The balloon brings nothing; admission
  stays on configured sizes and `stop` is the only real reclaim.
- **macOS guests ignore the balloon** (M3): **worse, they over-inflate 4x and can hang.** Nothing may set a
  balloon target on a macOS guest.
- **Squeezing stalls the next turn**: if M4 shows a slow deflate, the controller squeezes only boxes idle
  much longer, or deflates on the first keystroke of an attach.
- **Footprint lies under compression**: `phys_footprint` counts compressed pages at their compressed
  size; a compressed box reads smaller than what it would take back. Moot for admission (Phase 2 is dropped); the surfaces show it as is.
- **Footprint lies after a restore**: it reads up to 1.5 GB high, and double counts after balloon cycles
  (Phase 0). Count a restored box at its configured size.
