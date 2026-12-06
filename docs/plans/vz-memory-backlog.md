# vz memory backlog

Open items for [`vz-memory-plan.md`](./vz-memory-plan.md). Add as they come up during each phase.

- Remote hub: vz boxes only run on the hub's own Mac today; nothing here changes that.
- **M7, run it in a quiet window** (Phase 0 could not: the Mac is in daily use). Protocol: owner's OK and
  nothing else important open; scratch `HOME`; start Omarchy boxes and fill each (`pnpm build` or a 6 GB
  random allocation) until the configured sizes reach 1.5x RAM; sample host `memory_pressure`, `vm_stat`
  (compressor, swapins/swapouts) and each VM's `memory` every 10 s; then run a build in one box and time
  it against an unpressured run. Answers: does macOS compress or swap guest memory gracefully, how well
  guest memory compresses, and whether a restored box's balloon-hidden pages are reclaimed for free.
  Gates Phase 2.
- **Re-run M2/M3 on each macOS major** (and when Omarchy's kernel or VZ changes): VZ free page reporting,
  VZ releasing ballooned pages on cold-booted VMs, or a fixed `AppleVirtIOBalloon` (it takes 4x the
  target and never deflates on 27.2.1) would reopen Phase 3. The `balloon` op to measure with is in
  commit `07ef26c16` (removed in the next).
- Not measured in Phase 0: Ubuntu `vz` (same host side as Omarchy), a desktop-only workload (browser,
  no build) on Omarchy, save/restore of a vz-macos VM (its `stop` is a guest shutdown).
- Possible reclaim without a balloon, if it matters later: stop an idle Omarchy box with a guest shutdown
  and cold-start it on demand (8.2 back to about 3.5 GB, the session is lost), or smaller default sizes
  for desktop boxes.
