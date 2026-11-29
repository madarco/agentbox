# Sandbox benchmark: backlog

Bugs and gaps found while running the benchmark work ([plan](./sandbox-benchmark-plan.md)). Not
benchmark features; each needs its own fix.

## Found in Phase 0 (2026-11-28)

- ~~**DigitalOcean create fails: "422 invalid image for Droplet creation"**~~ Fixed: the cause was
  a stale `box.imageDigitalocean` pin (an old base a hub bake replaced); a missing `agentbox-base-*`
  pin now boots the current base with a warning, and an unknown ref or deleted prepared base fails
  naming it (same fix for hetzner and daytona; vercel/e2b never read the pin).
- **Vercel bake fails on the control box: "No credentials for vercel".** The control box has
  `VERCEL_PROJECT_ID`/`VERCEL_TEAM_ID` but no token. Owner step (`agentbox vercel login` against the
  control box), or the deploy should carry the token. Blocks the Vercel row.
- ~~**E2B exec hangs after the box idles.**~~ Fixed. The cause was not idling: the box ran out of
  memory (4 GB, no swap) on its own `agentbox.yaml` boot tasks (`install` + `pnpm build`) and the
  OOM killer took `agentbox-ctl daemon`; `getInfo` still said `running`. E2B and Vercel boxes now
  get the same `box.swap` swapfile as Hetzner/DigitalOcean (root exec after create, re-activated on
  start), and exec fails in about a minute with a message that reads `/proc/meminfo` and says
  whether the box is out of memory.
- ~~**Daytona one-shot shell runs sudo against itself**~~ Fixed: the hub payload and adopted
  records now carry `sandboxClass`, exec/attach only sudo when the user differs, and `cp` fails
  unless the box confirms the file landed.
- **`agentbox status` shows "(provider default)" for the size of hub-created boxes.** Already in
  `docs/box-location-backlog.md`.
- **`hub update --ref <branch>` cannot switch an npm-installed control box** to a branch build.
  The workaround is `npm pack` + `npm install -g` inside the container, which the next
  `hub update --package` reverts.
- **A DigitalOcean box created by the control box hub is unreachable from the PC** until
  `agentbox recover <box>`: SSH to port 22 times out (seen 2026-11-28, `live-digitalocean`), so the
  firewall likely admits only the hub's egress IP. `recover` re-syncs it. Hetzner boxes created the
  same way were reachable. The PC should be admitted when it adopts the box, as `recover` does.
- **A stale pin resolves, then fails on region**: with `box.digitaloceanRegion: ams3` the current
  base (in `nyc3` only) fails with a clear "does not exist in region" error. Correct, but a create
  could offer to copy the snapshot (or name the region that has it).

## Found in Phase 2 (2026-11-29)

- **Daytona boot build OOM-killed under the box's memory limit.** On the cloud check of this repo's
  `agentbox.yaml`, the `pnpm build` boot task was SIGKILLed (exit 137) with PSI memory `full` at
  3.8, most likely the OOM killer under the cgroup memory limit (the first Phase 2 sampler read the
  host's 773 GB from `/proc/meminfo`; the follow-up reads `memory.max`). Every sample after that
  reads `tasks: failed`. The work
  score was blocked too, until Phase 2's follow-up treated a failed task as settled for its gate. The
  same class as the E2B Phase 0 OOM: this repo's full turbo build needs more memory than a default
  Daytona box has. Options: a larger default Daytona size for heavy projects, swap where Daytona
  allows it, or the create flagging a boot task that died with 137 as "out of memory" (the PSI and
  `memSrc: cgroup` samples now show it).

## Found in Phase 3 (2026-11-29)

- **No real API error sample yet for claude `system/api_error`, codex `stream_error`, opencode
  `retry` parts or pi.** The parsers read the shapes Phase 0 and the credentials work measured, plus
  the documented codex `CodexErrorInfo` variants; the claude `system/api_error` error object is read
  defensively (status, nested `error.type`, `cause.code`, message). The live check's own transcripts
  had none, so the error path was checked with two synthetic lines. Check the categories against the
  owner's hub once it has back-filled (`GET /api/v1/perf/turns?since=7d`): many `unknown` would mean
  a shape the classifier misses.
- **Codex time to first token is the turn's, put on its first response.** codex records it once per
  turn (`task_complete.time_to_first_token_ms`), and its responses have no start time of their own:
  a response is timed from the turn start, the last tool output or the previous response, whichever
  is latest. A response that starts while a parallel tool is still running reads slower than it is.
- **Claude, opencode and pi have no time to first token.** None of them records the first token's
  time (claude's first content-block line lands when that block is complete, not when it starts).
- **opencode and pi timings were not checked on real transcripts.** opencode is timed
  `time.created` → `time.completed` of each assistant message, pi `message.timestamp` (stream start)
  → the entry's `timestamp`, both from the fixtures and the agents' source shapes; no box ran either
  during the live check.
- **Host sessions carry no location.** A PC's own sessions are provider `host` with a null location;
  the egress comparison needs the PC's region (or at least country) to compare with a cloud box's.
- **Sessions older than `perf.retentionDays` keep the old claude usage count.** The scoped back-fill
  (PR #544 review) stamps them current without a re-parse, so their `history_usage` still has the
  first line's output tokens. Only transcripts from Claude before 2.1.326 undercount (later versions
  write the final count on every line); purged sessions were never fixable. A one-off usage-only
  pass over those sessions could fix it if the undercount matters for the usage dashboard.
- **Recent sessions still re-parse in full.** A session inside the window rebuilds its turns and
  search rows too, though only usage and perf rows changed. A perf-only re-derive would be cheaper;
  with a 7-day window it has not looked necessary.

## Found in Phase 4 (2026-11-29)

- **Tray slow-box hint not built.** The tray needs nothing from Phase 4. A hint would read the
  `flags` of `GET /api/v1/perf/boxes` (steal, throttled, I/O stall, memory pressure on the latest
  minute) and show a badge on the box row. Wait until the flags have fired on real slow cloud boxes
  and stayed quiet on healthy ones; the thresholds (`PERF_FLAG_THRESHOLDS` in
  `apps/hub/lib/perf-flags.ts`) come from Phase 0/2 single runs.
- **Boot rows written before #541 have no size or location; boxes made without `--size` before this
  PR have no size.** They group as `unknown location` / no size on the page and in `perf/boot`, and
  their sessions' turns as location `null` (on the owner's control box most hetzner turns in the
  7-day window: boxes destroyed before #541, whose placement comes from the ledger). Nothing to
  back-fill them from: the box records are gone. New boxes record `landedSize` (hetzner, DigitalOcean,
  vercel) and the ledger uses it when no size was asked for.
- **Daytona and E2B record no default size.** Both size at bake time (snapshot / template), so a
  box made without `--size` still has none; the prepared state knows the baked size, but a box booted
  from a checkpoint may not match it.
- **No hour-of-day aggregate.** `perf/throughput` gives hourly series in the window; a comparison
  over many days at the same hour of day (UTC 0-23, all days folded) is not a route yet.
- **`perf/boxes` reads every bucket of every box in the window.** Fine at the default hour; a 7-day
  window on a hub with many boxes reads ~10k rows per box. A per-box flag counter kept at fold time
  would make it cheap if that gets slow.
- **The boot chart's `image` step includes a local base build.** A first create on a fresh hub (or
  `--build`) times the image build into boot time; such boots are outliers, kept in the counts. A
  later phase could mark a create that built its image and leave it out of the comparison.
