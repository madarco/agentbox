# vz memory: admit by real use, balloon idle boxes

Status: plan, Phase 0 not started. Target guests: **vz-macos and vz-omarchy** first (the desktop boxes,
which are the big ones); Ubuntu `vz` comes along for free where the Linux path covers it. Open items as
they come: [`vz-memory-backlog.md`](./vz-memory-backlog.md).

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

## Design (provisional, confirmed or changed by Phase 0)

### Helper: two new ops

On `helper.sock` (`packages/sandbox-vz/src/helper-client.ts` is the only caller):

- `memory` returns `{ configuredMiB, footprintMiB, balloonTargetMiB }`: the helper's own
  `phys_footprint` (it is the VM's memory owner, so no `ps` or `footprint` spawn is needed) and the
  balloon device's current target.
- `balloon { targetMiB }` sets `targetVirtualMachineMemorySize` on the main queue, clamped to
  `[floor, configured]`, and returns the new state.

Both are cheap and safe to call every few seconds.

### Guest signal

The controller needs to know what the guest really uses, so it never squeezes below it.

- Linux (Omarchy, Ubuntu): `MemTotal - MemAvailable` from `/proc/meminfo` over the box's existing SSH
  ControlMaster.
- macOS: the equivalent from `vm_stat` (app + wired + compressed pages) or `memory_pressure -Q`, same channel.

One SSH read per box per controller tick (Phase 0 picks the interval; 15-30 s is the starting guess).
No new in-guest daemon unless the SSH read proves too slow.

### Admission (Phase 2)

`runningVms()` counts `max(footprint, balloon target if squeezed) + per-box headroom` instead of the
configured size, and a new config key caps oversubscription:

- `vz.memoryOvercommit` (number, default decided by Phase 0, starting guess `1.5`): the configured sizes
  of all running vz VMs may add up to this many times the RAM left after the reserve. `1` keeps today's
  behaviour exactly.

The refusal message keeps naming the numbers (real use, configured, cap) so the user knows what to stop.

### Balloon controller (Phase 3)

A loop in the hub's vz backend, one tick per running vz box:

- **Squeeze when idle.** A box whose agent has been idle (the hub's `agentStatus`) for N minutes, whose
  screen window is not open, with no exec running: target = guest used + margin, floored per kind.
- **Release first, ahead of need.** Deflate to the full size when a turn starts, the screen opens, an
  exec or `agentbox shell` starts, or the guest's free memory drops under the margin. Deflate is the
  safe direction and never waits for anything.
- **Never fight the user.** A per-box opt-out (`agentbox` flag or config key, decided in Phase 3), and no
  squeeze during a bake builder.

Margin and floors come from M4/M5; starting guesses: margin 1.5 GB, floor 3 GB for Omarchy (Hyprland +
a browser), 4 GB for macOS.

### Surfaces (Phase 4)

`agentbox status` / `ls --json`, the hub's box page and the tray show *used / size* for vz boxes (and
"squeezed" when the balloon holds memory back), and `doctor` reports the overcommit and the reserve.
Public docs: `apps/web/content/docs/vz.mdx` gets a "Memory" section.

## Phases

Each phase is one session and one PR into `feat/vz-memory`.

0. **Measure.** The M1-M7 table above, filled in with numbers, using a test-only helper op for the
   balloon. Output: this doc updated with the findings and a go / no-go for each later phase; no product
   code merged except what the measurement needed (the test op may stay if it is the Phase 1 op).
1. **Helper ops + client.** `memory` and `balloon` on `helper.sock`, `helper-client.ts` methods, unit
   tests with the fake helper, `doctor` showing real use per box.
2. **Admission by real use.** `runningVms()` on footprints, `vz.memoryOvercommit` (schema, docs), the
   refusal message, tests.
3. **Balloon controller.** The loop, idle/active signals, guest reads, floors and margin from Phase 0,
   the opt-out, live check with three desktop boxes on one Mac.
4. **Surfaces + docs.** CLI, hub web, tray (`../agentbox-tray`), `vz.mdx`.

## Risks

- **M2 fails** (VZ keeps ballooned pages mapped): the balloon brings nothing; fall back to footprint
  admission with a cap and rely on `stop` for real reclaim.
- **macOS guests ignore the balloon** (M3): Omarchy and Ubuntu get the controller, macOS boxes only the
  footprint admission.
- **Squeezing stalls the next turn**: if M4 shows a slow deflate, the controller squeezes only boxes idle
  much longer, or deflates on the first keystroke of an attach.
- **Footprint lies under compression**: `phys_footprint` counts compressed pages at their compressed
  size; admission must not mistake a compressed box for a small one. Phase 0 checks this under M7.
