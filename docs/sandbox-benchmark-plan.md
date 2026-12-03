# Sandbox benchmark: performance metrics from real use (plan)

Status: Phases 0 to 6 and 6b done (2026-11-29); results below.

## Goal

Measure how sandboxes actually perform while people use them, and publish an anonymous, opt-in,
live benchmark of dev sandboxes on agent-box.sh. The questions it must answer:

- How long does a box take to boot, by provider, size and location?
- How often does each lifecycle step fail, and why (capacity, auth, network, timeout)?
- How fast does the agent run there: output tokens/s, and how often the model API throttles or
  errors (429, overloaded, 5xx). Does a provider's egress IP get throttled more (for example
  Anthropic slowing down datacenter IPs)?
- Where does the time go when a box is slow on the same task: CPU (load, steal, cgroup
  throttling), disk I/O, memory pressure, or waiting on the model?
- How much compute the work used, in a unit comparable across CPUs.

Not a goal: profiling AgentBox itself, or per-user tracking.

## What exists today

Measured by a code survey on 2026-11-28.

| Need | Exists | Gap |
|---|---|---|
| Opt-in anonymous upload | `usage-share.ts`: preview, POST to `agent-box.sh/api/share`, Neon `shares` table, HMAC'd IP, delete secret, per-share `/s/<id>` page | One-shot and manual; no aggregate across shares |
| Boot timing | Job `createdAt/startedAt/finishedAt` (`relay/src/store/store.ts:204`, `queue.ts:140`); activity ledger `box.created/ready/failed` with `at`, `provider`, `agent` | No per-step durations (`CommandLog.step()` exists but create never calls it); the ledger has no size/location |
| Placement | `CloudBoxFields.size/location/landedLocation` (#533) | Docker boxes have neither; no ready timestamp on the box record |
| Error categories | Per-provider error classes (`HetznerApiError`, `classifyPullFailure`, …) | Lifecycle failures reach the job as free strings only |
| Tokens and timing | `history_usage` per message with tokens and `ts_ms`; `history_spans` active intervals | No generation duration: claude needs the gap from the previous record, opencode drops `time.created`, codex/pi have only `ts` |
| API throttling | Auth failures and codex `limits.reached` are parsed | 429/overloaded/5xx are not parsed (raw transcripts are archived, so they can be reparsed) |
| In-box resources | Docker-only host-side `docker stats` (`sandbox-docker/src/stats.ts`) | Nothing inside the box reads `/proc/stat` steal, PSI, cgroup `cpu.stat` or `/proc/diskstats` |
| Box→hub channel | ctl `box-status` every 15 s, additive fields allowed (`ctl/src/status-reporter.ts`) | Carries no resource data |
| Public page | apps/web has server routes + Neon | No aggregate/stats page |

## Design in one paragraph

Each hub collects its own perf records: boot step durations and error categories from the create
worker, resource samples from ctl over the existing `box-status` channel, and throughput and
API-error events from the history it already ingests. The hub keeps them locally, shows them on a
Performance page, and, only if the user opts in, periodically uploads an aggregate (histograms
keyed by provider, size, location, agent and model: never box, project, repo or session names) to
agent-box.sh, which merges every submission into a public live benchmark. Everything runs behind
`/api/v1`, so the CLI, web UI and tray share it, and it works for every provider, docker included.

## Phases

### Phase 0: measurements (PoC, gates the rest)

On a live box of each provider (docker on Mac, docker on Linux, hetzner, digitalocean, daytona,
vercel, e2b, remote-docker), record which signals are readable from inside the box and what they
cost:

- CPU: `/proc/stat` (including `steal`), `/sys/fs/cgroup/cpu.stat` (`nr_throttled`,
  `throttled_usec`), `/proc/pressure/{cpu,io,memory}`, `nproc` vs the cgroup quota. Firecracker
  (vercel, e2b) and Daytona may hide some of these.
- Disk: `/proc/diskstats` deltas on the workspace device; a short `fio`-free probe (write and
  fsync 64 MB, read it back) and its cost in seconds.
- Compute unit: whether `perf_event_open` instruction counters work anywhere (they rarely do in
  VMs). If not, define a calibrated work score: a fixed single-thread kernel (for example sha256 over
  a fixed buffer) timed once at boot, giving "work units per CPU-second" so CPU-seconds used can be
  converted to a comparable figure. This is the answer to "MIPS used per minute".
- Throughput: from the stored transcripts, compute output tokens/s for claude and codex turns and
  check it against wall clock; find the 429/overloaded/5xx records in raw claude and codex
  transcripts and how they look.
- Overhead: the sampler's CPU and memory cost at a 15 s cadence.

Output: a table in this doc, per provider, of signal x {readable, cost, quirks}. Drop any metric no
provider exposes.

#### Phase 0 results (2026-11-28)

One probe script per box (`/proc/stat` over 5 s, cgroup v2 `cpu.stat`, PSI, `/proc/diskstats`, a
64 MB `dd conv=fsync` write and an `iflag=direct` read, sha256 over 256 MB from `/dev/zero`). One
run per provider, so the numbers show what is readable and the rough scale, not a ranking.

| Target | virt | nproc | cgroup quota | steal | cgroup throttling | PSI | 64 MB write+fsync | 64 MB direct read | work score |
|---|---|---|---|---|---|---|---|---|---|
| docker on Mac (Docker Desktop) | linuxkit | 14 | none | 0 | 0 | host + cgroup | 59 ms | cache-hot (3 ms) | 1651 |
| docker on Linux (cx23 VPS) | docker in kvm | 2 | none | 0 | 0 | host + cgroup | 110 ms | 67 ms | 927 |
| hetzner cx23 (booting / idle) | kvm | 2 | none | 0 | none | yes | 54 / 68 ms | 81 / 73 ms | 775 / 1028 |
| daytona | docker | 48 visible | 2 CPUs (`200000 100000`) | 0 | 3859 periods, 1057 s | host 18%, cgroup 42% | 87 ms | 98 ms | 261 |
| e2b (busy at boot) | kvm (Firecracker) | 2 | none | 0 | none | **absent** | 679 ms | 428 ms | 66 |
| vercel (busy at boot / idle) | Firecracker (`container-other`) | 2 | none (`max`) | 0 | 0 | yes | 67 / 28 ms | 49 / 33 ms | 175 / 220 |
| digitalocean s-2vcpu-4gb (busy / idle) | kvm (`DO-Regular`) | 2 | none | 0 / 2% | none | yes | 140 / 265 ms | 122 / 186 ms | 196 / 75 |

Work score = 256000 / ms for the sha256 run (single thread; about 1000 = one modern server core).

**Caveat: none of these boxes was idle at boot.** They were created from this repo, whose
`agentbox.yaml` runs `install` and `pnpm build` (a full turbo build) on boot. That build is the
"busy at boot" load, and on E2B (4 GB, no swap) it ran the box out of memory about 32 minutes in;
the OOM killer took `agentbox-ctl`, which is what looked like an exec hang after idle. Phase 2's
numbers must come from a project with no boot tasks (`examples/`), and the sampler must record the
supervisor's task state beside each sample, so a benchmark never compares a building box with an
idle one.

What this decides:

- **Every signal is readable everywhere except PSI on E2B.** `/proc/stat`, `cpu.stat` and
  `/proc/diskstats` read on all five. The sampler treats PSI as optional.
- **`nproc` lies in containers.** Daytona shows the host's 48 cores while the cgroup allows 2, and
  it was throttled for 1057 s in total, with cgroup CPU pressure at 42%. Report the cgroup quota
  (`cpu.max`) as the box's CPU count, and `nr_throttled`/`throttled_usec` deltas as the stall signal.
  On a VM (hetzner, e2b) steal is the equivalent signal; it read 0 on every run.
- **Instruction counters are out.** `perf_event_paranoid` is 4 on hetzner, the Linux VPS and
  daytona, 2 on Docker Desktop and e2b, and no box ships `perf`. The work score is the compute unit:
  run once at boot (and again when idle, since a booting box scores up to 25% lower: hetzner 775
  vs 1028), then CPU-seconds used x score = comparable work.
- **E2B is the outlier**: 66 work units and a 94 MB/s fsync write, sampled during the boot build.
  The idle rerun found the box out of memory (see the caveat), so the E2B row is provisional.
- **DigitalOcean got slower when idle** (work score 196 during the build, 75 idle, 2% steal): the
  shared `DO-Regular` vCPU looks limited after its boot burst. One sample each; Phase 2 will show
  whether this holds over time.
- **Vercel has the fastest disk** of the clouds (28 ms for 64 MB with fsync idle) and exposes PSI
  and cgroup stats.
- **Disk direct I/O works everywhere** (Docker Desktop's read was cache-hot regardless). Dropping
  the page cache needs root and works only on the VMs, so the read probe uses `iflag=direct`.
- **Cost.** The 15 s sampler reads five small proc/sys files: well under 1 ms of CPU, no
  allocation worth counting, so it can ride every `box-status` report. The disk and CPU probes cost
  0.1 to 4 s and run once per boot, never on the 15 s cadence.
- Vercel and DigitalOcean were measured after PR #540 (team-scoped Vercel tokens) and PR #539
  (stale image pins) fixed their blockers.

Boot time (create with no carry, seen during the probes): daytona 48 to 62 s, vercel 64 s, e2b 140 to
145 s, hetzner 204 s. DigitalOcean's create failed before #539 and was not timed cleanly after it.

Throughput, from the archived raw transcripts (not `history_usage`, whose `ts_ms` alone cannot give
a duration):

- **claude**: group records by `(message.id, requestRef)`; output tokens = the max `output_tokens`
  in the group (the hub parser keeps the first record, which undercounts on older Claude versions,
  fix in Phase 3); start = the linked `api-request` timestamp, falling back to the previous
  `type:user` record; end = the last record's timestamp. Count turns with 200+ output tokens and a
  real model (not `<synthetic>`). Opus 5.5: p50 96 tok/s on the host (p10 74, p90 120), 102 in
  hetzner boxes, 97 in docker boxes. No sign of IP-based throttling at this sample size.
- **claude errors**: `system` records with `subtype: api_error` (mostly connection errors), and
  `assistant` records with `isApiErrorMessage` (`rate_limit` = a 429 `usage_limit_reached`, the plan
  limit, not throttling; `server_error`). No 529/overloaded samples yet.
- **codex**: tokens/s from the `token_usage_record` delta over the turn; `task_complete` carries
  `duration_ms` and `time_to_first_token_ms` (p50 2.8 s); gpt-6-astra p50 22 tok/s. Errors are in
  `task_complete.error.codex_error_info` (`server_overloaded` seen).

### Phase 1: lifecycle timing and errors (hub-local)

- Call `CommandLog.step()` around each create step in every provider path and the hub worker, and
  record `{step, ms, ok}` on the job.
- Record `readyAt` on the box record and size/location on the activity ledger rows.
- An error classifier at the worker boundary maps provider errors to an enum (`capacity`,
  `quota`, `auth`, `network`, `timeout`, `image`, `provider-5xx`, `agent-login`, `unknown`),
  stored beside the existing message.
- Covers create, start, resume, stop, checkpoint and push.

#### Phase 1 implementation plan

What is recorded, where, and the shared vocabulary. Nothing personal: step names, durations,
provider, size, location and an error category. The free-text error stays where it already is (the
job), never on the ledger.

**Step vocabulary** (`LIFECYCLE_STEPS` in `@agentbox/core`, `lifecycle-metrics.ts`). One list for
every provider so a chart can compare them step by step; a provider skips the steps it has no
equivalent for, and a step that only one provider has gets its own name rather than a forced fit.

| Step | docker | cloud (daytona, hetzner, vercel, e2b, digitalocean, remote-docker) | worker |
|---|---|---|---|
| `preflight` | workspace + `agentbox.yaml` check, docker daemon | workspace check | |
| `image` | checkpoint resolve + `ensureImage` (pull or build) | `provisionImage` (resolve or bake the base) | |
| `prepare-workspace` | host worktrees, snapshot clone, volumes (docker only) | | |
| `provision` | `docker run` | relay up, checkpoint lookup, credential volumes, then `backend.provision` (incl. the expired-checkpoint fallback) | |
| `seed-workspace` | in-container worktree seed / rebind | git bundle + stash + untracked tar (or in-box clone) | |
| `install-agents` | | agent binaries + static agent config (cloud only) | |
| `push-credentials` | agent config volumes + credentials + git identity | credentials, agent config, git identity | |
| `carry` | env files + `carry:` entries | env files + `carry:` + direct-git credentials | |
| `bootstrap` | dockerd, ctl, VNC, sshd, portless, final record | in-box bootstrap (dockerd + ctl + VNC), agent env file | |
| `register` | | portless aliases, preview URLs, relay registration, record | |
| `clone-repo` | | | control-box worker: account preflight, lease, clone, custody seed |
| `agent-login` | | | queue worker: the claude login freshness check |
| `agent-relogin` | | | queue worker: a browser re-login the check started (mostly a human's wait: leave it out of boot time) |
| `restore` | | | queue worker: a service agent's identity restore (`--restore`) |
| `finalize` | | | either worker: only as the failing step of a job that threw with no step open |
| `agent-start` | | | the agent session / detached agent start |

Lifecycle ops (`start`, `stop`, `pause`, `resume`, `checkpoint`, `push`) are timed as one step
each at the hub boundary (`withBoxActivity`, which already wraps every hub route for every
provider, and which the CLI, web UI and tray all reach through `/api/v1`); their in-provider sub-steps are not split in this phase.

`{step, ms, ok}` per step, in order; a failed create ends with the failing step `ok: false` and
no steps after it. Providers emit through a new optional `onStep` on `CreateBoxRequest` /
docker's `CreateBoxOptions` (and `CommandLog.step()` collects too), so the BEGIN/END markers in the
create log and the recorded steps come from the same clock.

**Where it lands**

- Local queue job (`QueueJob`, `~/.agentbox/queue/<id>.json`): `steps`, `errorCategory`.
- Control-box create job (`CreateJobRow.result`, JSON column, no schema change): `steps`,
  `errorCategory`.
- Box record (`BoxRecord.readyAt`): when the create finished, agent included.
- Activity ledger (`packages/relay/src/activity/`), new nullable columns added by `migrate()`:
  `size`, `location` (requested), `landed_location`, `duration_ms`, `error_category`, `op`,
  `steps` (JSON). `box.created/ready/failed` carry provider, size and location (docker: `local`,
  no size); `box.ready/failed` carry `durationMs` (job start to finish) and the steps; lifecycle
  rows carry `durationMs`. New types: `box.checkpointed`, and `box.op-failed` (with `op`,
  `durationMs`, `errorCategory`) for a failed start/stop/pause/resume/checkpoint/push.
- `/api/v1`: the job payload gains `startedAt`, `finishedAt`, `steps`, `errorCategory`; the Box
  payload gains `readyAt`; `/api/v1/activity` returns the new row fields as they are. All
  additive.

**Error categories** (`LIFECYCLE_ERROR_CATEGORIES`): `capacity`, `config`, `quota`, `auth`,
`network`, `timeout`, `image`, `provider-5xx`, `agent-login`, `oom`, `unknown`. `capacity` is a valid
request with none available (or a real location that does not sell that size); `config` is the
user's own configuration (a size or location that does not exist, an invalid `agentbox.yaml`, a bad
option), which a provider failure-rate chart leaves out. One classifier
(`classifyLifecycleError`) runs at the worker boundaries (the queue worker's catch, the control-box
drain, the hub lifecycle wrapper). It reads the error's name, status code and code where the object
is still at hand (`HetznerApiError`, `DigitalOceanApiError`, the Daytona/E2B SDK error classes,
Vercel's `APIError`), walks `cause`, and falls back to the message text, because the providers wrap
their errors in `UserFacingError` with the original text kept and the hub lifecycle path only has
the string. The context's step decides `agent-login` vs `auth` (a 401 during `agent-start` is the
agent's login, during `provision` the provider token) and `image` vs `auth` (a 403 during `image`
is a registry, CDN or installer refusing the download).

#### Phase 1 results (2026-11-28)

Landed as planned above, with these adjustments:

- The cloud create's `preflight` is only the workspace check; the relay, checkpoint lookup and
  credential volumes time with `provision` (volumes attach in the same SDK call).
- Providers only announce "step X began" (`CreateBoxRequest.onStep(step)`); the worker owns the
  clock (`createStepClock`), so a provider throw marks the open step `ok: false` without a
  try/catch per phase.
- A refusal at the hub boundary (unknown box, a box mid account switch, an op the provider lacks,
  a refused option) is not a `box.op-failed` row. The hub flags it where it returns it
  (`refused: true` on the result); text is never matched, which would also swallow an ssh
  "Connection refused" or docker's "is not running".
- A missing or expired checkpoint classifies as `image` (it is the box's boot image).
- `readyAt` on the box record is stamped when the job finishes. The record's `createdAt` is
  minted after the image step, so `readyAt - createdAt` is the post-image boot; the full boot is the
  ledger's `durationMs` (job start to finish), with `steps` for the split. Known race, left as is:
  `recordBox` (a provider re-recording the box) can rewrite the record from a copy read before the
  stamp and drop `readyAt`; the window is small and the ledger keeps the duration regardless.

Live check (docker, in-box hub, `examples/express-ready` as its own repo, `agent: none`): steps
`preflight 70 ms, image 133.7 s (a local base rebuild), prepare-workspace 281, push-credentials 15,
provision 299, seed-workspace 848, carry 0, bootstrap 1418`; `box.ready` with `location: local`,
`durationMs: 137824`; a create from a missing checkpoint failed at `image` (`ok: false`) with
`errorCategory: image`; stop 774 ms and start 2467 ms on `box.stopped`/`box.started`.

Still `unknown`, by design or for later: errors with no recognizable text (a git worktree failure,
a disk-full `no space left on device`, a tmux session that never came up), and Vercel SDK errors
that carry neither a status nor a known message.

Moved to later phases:

- Sub-steps inside start/resume/stop/checkpoint (cloud resume = provider resume + bootstrap kick):
  timed as one step at the hub boundary for now. A checkpoint's duration includes making sure the
  box is running first.

Follow-up (PR #541 review and the cloud live check, 2026-11-28):

- Cloud live check on the control box: a Daytona create recorded every step (clone-repo 6760,
  image 0, provision 999, seed-workspace 20653, install-agents 0, push-credentials 2905, carry 9579,
  bootstrap 3072, register 1460 ms). A Hetzner create with `--location xyz9` failed at `provision`
  (`ok: false`) but classified `unknown`. That led to the `config` category. The Hetzner preflight now
  says "location ... does not exist" for a place its live catalog never names (`config`) and keeps
  "is not offered in" for a real location without that type (`capacity`). DigitalOcean's sizes
  catalog lists only where a size is offered today, so a sold-out region and a typo look the same:
  its message says so and classifies as `capacity`.
- `agent-login` now covers only the freshness check; a re-login is `agent-relogin`. Before, the step
  stayed open until the provider's first step, so engine resolution and a cloud missing-workspace
  error were booked as login.
- A failed job always ends on an `ok: false` step: a restore is its own step, the gap between the
  login check and the provider's first step is `preflight` (the clock continues a step that is
  begun again), and a throw with no step open records `finalize` (or `preflight` before any step).
- Refusals thrown inside an op (a cloud backend without snapshots, a box with no project root) use
  `RefusalError`, which the hub turns into `refused: true`. Docker's "container ... is not running"
  is recorded as a failure, as the review asked; an idempotent stop/pause on a stopped box is a
  candidate for a state probe later.
- An agent step's failure is `agent-login` only on an auth or login signal, no longer as the
  fallback for anything unexplained.
- The ledger's `provider` is canonical: `docker:<alias>` and docker with a remote host are stored as
  `remote-docker`, never the alias (the alias on `box.created` predates Phase 1).
- The postgres migration reads `information_schema.columns` first, so a role that writes the table
  without owning it can still open the ledger.

### Phase 2: in-box resource sampler (ctl)

- ctl samples the Phase 0 signals every 15 s and adds a compact `resources` field to `box-status`
  (additive, schema stays 1): CPU busy %, steal %, throttled ms, PSI some/full for cpu/io/memory,
  disk read/write bytes and ops, load, memory and swap use.
- The hub folds samples into per-box minute buckets in a new store slice
  (`apps/hub/lib/backend/perf.ts`, not `hub-backend.ts`), with a retention cap.
- Every provider gets it for free because ctl runs in every box. Docker's host-side `docker stats`
  stays as a cross-check.

#### Phase 2 design (2026-11-28)

**Wire format** (`@agentbox/core` `box-resources.ts`, shared by ctl and the hub). `box-status`
gains an optional `resources` object, schema stays 1, numbers and short keys only:

| Key | Meaning |
|---|---|
| `v` | format version, `1` |
| `t`, `dt` | sample time (epoch ms) and the window the deltas cover (ms) |
| `cpus`, `cpuSrc` | effective CPU count and where it came from: `quota` (cgroup `cpu.max`) or `nproc` |
| `busy`, `steal`, `iow` | `/proc/stat` deltas, % of all visible CPUs (on a container this is the host's view) |
| `use` | the box's own CPU from cgroup `cpu.stat` `usage_usec`, % of one CPU (the `docker stats` scale: 200 = two full cores); absent without cgroup v2 |
| `cpuMs` | CPU time the box used in the window (cgroup usage, else `/proc/stat` busy jiffies): times the work score, the comparable "work done" |
| `periods`, `thr`, `thrMs` | cgroup `nr_periods`, `nr_throttled` and `throttled_usec` deltas; absent without the fields. Compare `thr / periods`: `thrMs` sums the throttled time of every CPU run queue, so it can exceed `dt` (follow-up below) |
| `psi` | `{cpu, io, mem}`, each `[some, full]` avg10; absent where PSI is (E2B) |
| `disk` | `{dev, rB, wB, rOps, wOps}` deltas; `dev` is the workspace device name (`sda1`, `vdb`, ...), or `null` when `/workspace` sits on a device with no `/proc/diskstats` row (overlay, virtiofs) and the numbers are whole-disk totals |
| `load` | `/proc/loadavg` 1/5/15 |
| `mem`, `memSrc` | `{total, avail, swapT, swapU}` in MiB; `memSrc: cgroup` under a cgroup memory limit, else `meminfo` (follow-up below) |
| `st` | task state beside the sample: `tasks` = `boot` (a supervisor task pending or running, or a service still starting), `idle`, or `failed`; `agent` = `working` (any agent working or compacting), `idle`, or `none`; `score: true` when the work score ran in this window |
| `work` | the latest work score `{s, ms, at}`, carried on every sample once known so a hub restart or a lost post does not lose it |
| `costUs` | what reading the files cost this sample, in microseconds |

**Sampler** (`packages/ctl/src/resource-sampler.ts`). Reads the files synchronously (they are
kernel-generated, a few hundred bytes each) through an injectable reader, so the unit tests run on
fixtures. The status reporter asks it for a sample on every snapshot; it reads the files only when
the last sample is at least 10 s old and otherwise returns the cached one, so the 15 s heartbeat
gets fresh numbers and a debounced push in between resends the same sample (the hub drops a
sample whose `t` it has already folded). The first window starts when the daemon starts.

- CPU count: the cgroup quota (`cpu.max` quota / period, rounded to 0.01) when set, else
  `os.availableParallelism()` (which follows the CPU affinity mask). The cgroup is read at
  `/sys/fs/cgroup` (the container's own in a cgroup namespace; the root on a VM, where it has no
  quota and no throttling, which is the truth there).
- Workspace device: the longest `/proc/self/mountinfo` mount point covering `/workspace` gives
  `major:minor`, matched against `/proc/diskstats` (this also maps `/dev/root`). A device with no
  row (major 0: overlay, tmpfs, virtiofs) falls back to the sum of whole disks (`sd*`, `vd*`, `xvd*`,
  `nvme*n*`, `mmcblk*`, no partitions, loops or device-mapper) with `dev: null`.
- Work score: the Phase 0 kernel (sha256 over 256 MiB, score = 256000 / ms) in a child `node`
  process with `os.setPriority(child, 19)`, never in the daemon's own thread. It runs once the boot
  tasks have settled, no agent is working, and the last window's own CPU (`use`) was under 25% of
  one core, then again at most hourly under the same conditions; a rerun replaces the reported
  score only when it differs by more than 20%. Node's sha256 is OpenSSL's, which uses SHA-NI where
  the CPU has it, so the absolute numbers differ from the Phase 0 `sha256sum` pipeline: compare
  scores from this sampler with each other, not with the Phase 0 table.

**Hub** (`apps/hub/lib/backend/perf.ts`, plus `apps/hub/lib/perf-sqlite.ts`). The relay gets one
new optional hook, `onBoxStatus(boxId, snapshot)`, called where it stores a snapshot (a direct
`POST /events` and the cloud poller's `onStatus`); the hub wires it to the perf service. The service
validates `resources`, drops a sample already seen (same or older `t` for that box), and folds it
into the box's bucket for that UTC minute: `n`, `dtMs`, min/sum/max for the rates and gauges, sums
for `cpuMs`, throttling and disk, a count per task and agent state (so a reader keeps only fully idle
minutes), and the latest `cpus`/`dev`/`work`. Buckets live in a `perf_buckets` table of the hub's
sqlite history database (own connection, as agent memory does), work scores in `perf_scores`.
An hourly sweep deletes buckets older than `perf.retentionDays` (default 7, read by the hub).

**API**: `GET /api/v1/boxes/{id}/perf?since=&until=` (ISO-8601 or a duration, default the last
hour, at most the retention) returns `{boxId, since, until, retentionDays, buckets, scores}` with
each bucket as `{minute, n, ...}` and min/avg/max views. Read-only, additive; `503` when the store
is off. No UI or CLI command (Phase 4).

Not wired in this phase: the stateless hosted control-plane handler (`relay/src/core/handler.ts`)
stores `box-status` without the hook, since no hub runs beside it. The tray needs nothing.

#### Phase 2 results (2026-11-29)

Landed as designed above, with these adjustments from the review:

- A resent sample is dropped against the bucket's stored `lastT`, not only an in-memory map, so a
  hub restart never folds the same sample twice. The hub keeps each box's open minute in memory
  and still writes the bucket on every sample; the sqlite connection's busy timeout is 250 ms, since
  the write runs on the relay's heartbeat path.
- `tasks` is `failed` also while a service is crashing, backing off or unhealthy (a crash loop
  rebuilds on every restart, so it is not idle), and `agent` is `none` unless an agent session is
  running.
- The sampler keeps each file open and re-reads it with `pread`, and reads each workspace device's
  one-line `/sys/dev/block/<maj:min>/stat` (or each whole disk's) instead of the whole
  `/proc/diskstats`; a file that fails to read is retried at the next minute's refresh, not never.
- The route includes the minute holding `since`, and flags the minute still filling (`open: true`).
- Scores are kept per box, not per minute: a box's scores go when its last bucket does.

Live check (docker on this Linux VPS: 4 vCPU Skylake without SHA-NI, in-box hub, a copy of
`examples/express-ready` as its own repo, `agent: none`):

- `box-status` carried `resources` from the first heartbeat after the first window. One idle
  sample: `{"v":1,"dt":15014,"cpus":4,"cpuSrc":"nproc","busy":7.1,"steal":0,"iow":0,"use":3.8,"cpuMs":578,"thr":0,"thrMs":0,"psi":{"cpu":[0,0],"io":[0,0],"mem":[0,0]},"load":[0.24,0.7,1.69],"mem":{"total":7751,"avail":6454,"swapT":7751,"swapU":130},"st":{"tasks":"idle","agent":"none"},"work":{"s":231,"ms":1110,"at":...},"costUs":322,"disk":{"dev":null,"rB":8192,"wB":581632,"rOps":2,"wOps":72}}`.
  `dev: null` because a docker box's `/workspace` is on the overlay root: the disk numbers are the
  host's whole-disk totals there.
- Minute buckets: 4 samples a minute; the boot minute read `tasks: {boot: 1, idle: 3}` and every
  later one `idle: 4`. Idle, the box used 3.6 to 4.1% of one CPU (`use` avg).
- Work score: ran once, 61 s after ctl started and the boot tasks settled: 231 (1110 ms), its window
  flagged `scoreSamples`. On the same VM node's kernel scored 209 to 237 and the Phase 0
  `dd | sha256sum` pipeline 210, so on a CPU without SHA-NI the two agree within 10%.
- Cross-check against `docker stats` (the source `sandbox-docker/src/stats.ts` reads) during a
  45 s two-worker busy loop: the sampler's `use` read 202.9% and 203.7% over the two full 15 s
  windows inside the loop, `docker stats` 202 to 212%. The windows that straddled the start and the
  end read 95.8% and 114.1%.
- Cost per sample, in the daemon on the 15 s cadence: 0.32 to 0.92 ms typical (per-minute averages
  0.42 to 0.86 ms), 1.8 ms max after boot (6.4 ms during the boot minute). Warm, back to back, it is
  0.13 ms. Almost all of it is the kernel generating `/proc/stat` (0.14 to 0.63 ms cold for that one
  file, against 0.01 to 0.05 ms for each other file), which is also the only source of steal. So
  "well under 1 ms" holds on average, not for every sample; either way it is about 0.004% of one CPU.
  A box that sees many host CPUs pays more for `/proc/stat`: see the cloud check below.

Cloud check (the coordinator, on the control box running this branch's hub, with this branch's
ctl swapped into a Daytona and a Hetzner box; both in this repo's boot build, then Hetzner idle):

- **Daytona**: `cpus: 2`, `cpuSrc: quota` (correct, not the 64 host CPUs), `use` 199.2; `thr` 157
  and `thrMs` 280694 in a 16 s window; PSI present; `disk.dev: null` (overlay); `costUs` 1613.
  Memory read `memTotalMiB` 773338, `memAvailMiB` 639318, `swapTotalMiB` 0: the host's
  `/proc/meminfo`, fixed in the follow-up below. The boot build was then SIGKILLed (exit 137, PSI
  memory `full` 3.8, likely the OOM killer under the box's memory limit), so every later sample read
  `tasks: failed` and the work score never ran (backlog: Daytona boot-build OOM).
- **Hetzner cx23**: `cpus: 2`, `cpuSrc: nproc`, `disk.dev: "sda1"`, memory 3820 MiB, swap
  3819 MiB, `costUs` 2354 during the build; once idle, work score 264 (970 ms) and `costUs` 0.47 to
  0.93 ms.
- So `costUs` was 1.6 to 2.4 ms during a boot build on Daytona and Hetzner, and under 1 ms idle.

Follow-up (PR #543 review and the cloud check, 2026-11-29):

- **Memory from the cgroup.** Under a memory limit (`memory.max` set) total = the limit (capped by
  the machine's RAM), used = `memory.current` minus `inactive_file` (the `docker stats` formula,
  chosen so the two compare directly), avail = total - used, swap from `memory.swap.max` (capped by
  the swap that exists) and `memory.swap.current`, or the host's swap without swap accounting. New
  field `memSrc: cgroup | meminfo`; `/proc/meminfo` stays the source without a limit.
- **`thrMs` is not wall time.** The kernel adds each CPU run queue's throttled time into
  `throttled_usec` when it unthrottles, so it sums across every CPU the cgroup ran on: Daytona's
  280 s in 16 s fits a cgroup spread over its 64 host CPUs. New field `periods` (`nr_periods`); the
  stall signal to compare is `thr / periods`, which the hub shows only when every sample of the
  minute carried `periods`.
- **`boot` no longer sticks.** The supervisor decides (`Supervisor.bootState`, which knows the
  dependency graph): `failed` first (a failed task, a crashing, backing-off or unhealthy service),
  then `boot` (a running task, a starting service, a probed service still warming up, a pending task
  that can still run). An `autostart: false` service and anything behind a failed or never-started
  dependency no longer hold the box in `boot`.
- **Work score on a failed box.** A failed task counts as settled (the boot tasks are over, nothing
  runs): the score runs once the CPU gate passes, unless a service is crash-looping.
- **Pauses.** A window over 60 s (`MAX_SAMPLE_WINDOW_MS`: docker pause, a cloud pause/resume, host
  sleep) becomes a new baseline and emits nothing; the hub drops one too.
- **Writes.** The bucket is written before the score, each on its own; a minute whose last write
  failed is re-put when the next minute starts and by a once-a-minute flush.
- **Store RPC.** A PC relay writing its boxes' status to a control box through `RemoteStore`
  (`/admin/store` `setStatus`) now feeds the hook, validated and normalized like a box's own post.

Follow-up live check (the same docker box with the new ctl swapped in, then restarted):

- No memory limit: `"mem":{"total":7751,"avail":6470,"swapT":7751,"swapU":137},"memSrc":"meminfo"`,
  with `"periods":0,"thr":0,"thrMs":0`.
- After `docker update --memory 2g --memory-swap 3g`, within a minute:
  `"mem":{"total":2048,"avail":1592,"swapT":1024,"swapU":0},"memSrc":"cgroup"`. The box used
  456 MiB by that formula; `docker stats` read 456.1 MiB.
- `docker pause` for 91 s: the first post after the unpause carried no `resources`, the next one
  `dt` 14975; the hub has no bucket for the paused minute and a normal one after it.
- The restarted ctl ran its work score once idle: 279 (917 ms).

Moved to later phases:

- The stateless hosted control-plane handler (`relay/src/core/handler.ts`) stores `box-status`
  without the hook; no hub runs beside it.
- The disk on docker boxes is the host's whole-disk total; mapping the overlay's upper dir to its
  host device is not possible from inside the box.
- E2B and Vercel (no PSI on E2B, Firecracker steal) are still to check with a re-baked ctl.

### Phase 3: agent throughput and model throttling

- Per turn: output tokens, generation duration, tokens/s, time to first token where the agent
  records it. claude: the gap from the previous record; opencode: keep `time.created`; codex/pi:
  whatever Phase 0 found.
- Parse API error events (429, overloaded/529, 5xx, timeouts) for every agent, and count them per
  model, provider and location.
- Busy vs idle per box: agent working, waiting on the model, waiting on tools, idle, from the
  status timeline plus spans.
- Throttling by egress IP: compare tokens/s and API error rate per provider/location for the same
  model and hour of day. That is the evidence for "Anthropic throttles some IPs".

#### Phase 3 design (2026-11-29)

**Where it is derived.** In each agent's history parser, hub-side, as two new `HistoryRecord`
kinds; the edge tailers do not change. Every record is numbers, a model id and an enum: no prompt
text, paths or project names.

- `throughput`: `{turnId, model?, outputTokens, startMs, endMs, ttftMs?}`, one per model turn. A
  parser may emit the same `turnId` more than once as a turn streams in over several lines or
  chunks (claude); the hub merges them (output tokens = max, start = min, end = max), so no parser
  has to know when a turn is over.
- `api-error`: `{category, fatal, status?, model?}`. `fatal: false` is a retry the agent recovered
  from (claude `system/api_error`, codex `stream_error`, opencode `retry` parts); `fatal: true`
  ended the turn. Categories (`API_ERROR_CATEGORIES` in `@agentbox/core`): `plan-limit` (the
  subscription's usage limit, a 429 that is not throttling), `rate-limit` (a 429 that is),
  `overloaded` (529, `overloaded_error`, codex `server_overloaded`), `server-error` (other 5xx),
  `connection`, `timeout`, `auth`, `invalid-request`, `unknown`. The message text is read only to
  classify, never stored.

Per agent:

| Agent | Turn | Output tokens | Start / end | TTFT | Errors |
|---|---|---|---|---|---|
| claude | `(message.id, requestRef)` | max `output_tokens` in the group | the linked `api-request` line's time, else the previous `type:user` line; end = the group's last line | not recorded | `system/api_error` (retry), `assistant` + `isApiErrorMessage` (fatal; `error: rate_limit` = `plan-limit`) |
| codex | one response (`token_usage_record.response_id`) | its `output_tokens` | the latest of the turn start, the last tool output and the previous response → its `token_usage_record` | the turn's `time_to_first_token_ms`, on its first response | `task_complete.error.codex_error_info` (fatal), `stream_error` (retry) |
| opencode | a completed assistant `message` row | `tokens.output + tokens.reasoning` | `time.created` → `time.completed` | not recorded | the message's `error` (fatal; `MessageAbortedError` skipped), `retry` parts |
| pi | an assistant `message` entry | `usage.output` | `message.timestamp` (stream start, epoch ms) → the entry's `timestamp` | not recorded | `stopReason: error` + `errorMessage` (fatal; `aborted` skipped) |

`<synthetic>` models, lines copied from another session (claude `forkedFrom`/foreign ids, codex
and pi lines older than the session start) and turns with no positive duration emit nothing.

**Claude usage fix.** `history_usage` keeps the first line of a message (`INSERT OR IGNORE`), and
older Claude versions write a small `output_tokens` on the first content-block line. The insert
becomes an upsert that keeps the max of each token count, which also fixes it live. The claude
parser version goes to 7, codex to 4, opencode to 3, pi to 3.

**Backfill = the existing re-parse job.** The parser bumps make the history service's re-parse
(Phase 3 of the history plan) re-derive every stored session from the raw archive: one session at
a time inside the ingest queue, 50 keys per batch, in the background at hub start, stamping each
session's `parser_version` as it finishes. That stamp is the watermark: a session done is never
redone, and a hub stopped halfway resumes where it was. Records older than `perf.retentionDays`
are not written. Scoped (PR #544 review): each module declares `recentReparseFrom`, the version
from which its bumps only add those recent-window records. A stale session already at that
version is re-parsed only if it was active within `perf.retentionDays`; an older one is stamped
current without a re-parse. A session projected before that version is still re-parsed in full.

**Store.** Two tables in the hub's history sqlite, written by the history repo in the same
transaction as the rest of a frame's projection (so a file reset, a re-parse and a purge clear
them like the other derived rows):

- `perf_turns` `(session_key, turn_id)`: `file_id`, `box_id`, `agent`, `model`, `provider`,
  `size`, `location`, `output_tokens`, `start_ms`, `end_ms`, `ttft_ms`, `minute` (UTC minute of
  the start).
- `perf_api_errors` `(file_id, at)`: `session_key`, `box_id`, `agent`, `model`, `provider`,
  `size`, `location`, `category`, `fatal`, `status`, `ts_ms`, `minute`.

**Placement at write time.** `history_sessions` gains `size` and `location`, stamped when a box
session is first seen through a new `placementOf(boxId)` dep (like `accountOf`): the box record
(`provider`, `size`, `landedLocation ?? location`; docker `local`), else the newest
`box.ready`/`box.created` ledger row of that box, so a destroyed box still resolves. Host sessions
are provider `host`. Rows copy the session's placement when written; a start-up pass stamps older
sessions (before the re-parse, so the backfilled rows carry it) and fills their rows.

**Busy vs idle.** Derived at read time on `GET /api/v1/boxes/{id}/perf`: each Phase 2 bucket gains
`agentShare: {working, model, tools, idle}` (shares of the minute). `working` is the bucket's
`agent.working` sample count over its samples, `model` the part of the minute covered by the box's
turn generation spans (`perf_turns`), `tools = working - model` (the agent busy but not waiting on
the model). Nothing new is stored.

**Read route.** `GET /api/v1/perf/turns?since=&until=&agent=&model=&provider=&location=&minTokens=`
→ `{since, until, retentionDays, minTokens, groups: [{agent, model, provider, location, turns,
outputTokens, tps: {p10, p50, p90}, ttftMs: {p50}, errors: {<category>: n}, fatalErrors}]}` grouped
by agent, model, provider, location. Percentiles are over turns with at least `minTokens` output
tokens (default 200, as Phase 0 counted; shorter turns measure the first-token wait, not
generation). The box route also gains `throughput` (the same aggregate for that box) and `turns`
(its last 200 turns: model, output tokens, duration, tokens/s, TTFT, minute). An hourly sweep by
the perf service drops rows past `perf.retentionDays`.

#### Phase 3 results (2026-11-29)

Landed as designed above, with these changes from the review:

- **Codex is timed per response, not per turn.** The first cut used `task_complete.duration_ms`,
  which includes tool time and every model call of the turn: it understated codex's tokens/s against
  the other agents and booked tool minutes as `model` in the busy split. A response now starts at the
  latest of the turn start, the last tool output and the previous response, and ends at its
  `token_usage_record`; the turn's time to first token rides on its first response (merged in when
  `task_complete` arrives).
- `limit reached` no longer reads as `plan-limit`: OpenAI's throttling text says "Rate limit
  reached".
- The placement backfill also runs hourly, so a session whose box did not resolve when it was first
  seen is stamped later; stamping rewrites the session's rows.
- `perf-placement.ts` holds the placement lookups (it loads `@agentbox/relay`, which a Next route must
  not bundle); the turns store is opened only when the history store is.
- The box route's `turns` is its own bounded query (newest 200), not a slice of every turn.

Live check (the in-box hub on this Hetzner box, its own claude transcripts shipped through the host
session watcher, `agentbox sessions host on`):

- 353 claude turns from two sessions over the last day, 231 of them with 200+ output tokens. Opus 5.5:
  **p10 67.4, p50 88.8, p90 128.2 tok/s**, in the Phase 0 range (host p50 96, hetzner boxes 102).
  Sample rows: `{turn_id: "msg_…:4f97…", model: claude-opus-5-5, provider: host, output_tokens: 724,
  dur_ms: 7083, tps: 102.2, ttft_ms: null, minute: 07:25}`.
- Usage fix: Claude 2.1.326 writes the final `output_tokens` on every line of a message, so no turn of
  the live transcripts changed (322 messages, 0 with differing counts). An older-format copy of one
  session (each multi-line message's first line set to 3 output tokens, 116 messages) gave
  `history_sessions.output_tokens` 149,177 with the fix, against 39,748 by the old keep-the-first
  rule; e.g. `msg_011ChWAbtTZ6c5GBMpZKQ2SK` stored 95 (first line 3).
- Errors: the live transcripts had none. Two synthetic lines appended to the copy (a
  `system/api_error` with a 529 `overloaded_error`, an `isApiErrorMessage` with `error: rate_limit`)
  came back as `{category: overloaded, fatal: 0, status: 529}` and `{category: plan-limit, fatal: 1}`,
  model `claude-opus-5-5` (the session's, not `<synthetic>`), and in the route as
  `errors: {overloaded: 1, plan-limit: 1}, fatalErrors: 1`.

Moved to later phases (see the backlog): a location for host sessions, time to first token for
claude/opencode/pi (not recorded), real error samples for every agent, and a check of opencode and pi
timings on real transcripts. The throttling-by-egress comparison (same model, same hour of day) is a
query over these rows: Phase 4's page.

Follow-up (PR #544 review, 2026-11-29):

- **The back-fill is scoped to the perf window.** Re-parsing every session kept by
  `history.retentionDays` (90 days) re-read every archive chunk and rebuilt turns and the search
  index to keep about 7 days of perf rows. Now only sessions active within `perf.retentionDays`
  are re-parsed (`recentReparseFrom`: claude 6, codex 3, opencode 2, pi 2); older ones are stamped
  current. Their `history_usage` keeps the old first-line output count, as purged sessions do;
  Claude 2.1.326 and later write the final count on every line, so only sessions from older Claude
  versions undercount.
- **Usage survives a crash mid re-parse.** The rows a re-parse clears are copied to
  `history_usage_backup` on disk first (a backup left by a failed run is kept, not overwritten); a
  repo opened with a backup left over puts them back, and the session stays stale for the next run.
  The backup is dropped before the session is stamped current. It was held in memory before.
- **Claude `error: rate_limit` is `plan-limit` only with the plan's limit text** ("hit your limit",
  "usage limit reached", "5-hour / weekly / session limit reached"); otherwise it is `rate-limit`
  (a 429 whose retries ran out, as on an API-key login, which has no plan limit). The claude parser
  goes to 8 for it (still `recentReparseFrom: 6`).
- **A placement lookup that finds nothing marks the session unplaceable** (`perf_placed = 2`), so
  the hourly backfill stops re-walking boxes that predate the ledger; purged sessions are skipped. A
  lookup that fails (a box list that cannot be read, no activity ledger) marks nothing and is asked
  again at the next pass.
- **An error with no model of its own takes a turn's**: the session's turn nearest in time when it is
  written, and a later turn fills the errors before it still without one (the request being
  retried). A session that never names a model (an error-only session) stays `model: null`.
- `since` is clamped to `until` on both routes, so a window wholly past retention reads empty.

Re-check (the in-box hub on the live check's `history.db`, three claude sessions set back by hand):
the recent session at 6 was re-parsed, a 30-day-old one at 6 was stamped 8 without a re-parse, and a
30-day-old one at 5 was still re-parsed in full (`history: stamped 1 older session(s) current
without a re-parse`, `history: re-parsed 2 session(s)`); `history_usage_backup` was empty after.

The tray needs nothing: no Box payload, SSE or CLI change.

### Phase 4: local Performance view

- `/api/v1/perf/*` routes; a hub Performance page (boot time by provider/size/location, failure
  rates, tokens/s per agent/model, per-box resource timeline that marks steal, throttling and I/O
  stalls); `agentbox perf` in the CLI. Tray: a slow-box indicator, if Phase 2 shows it is useful.

#### Phase 4 design (2026-11-29)

**One aggregate module** (`apps/hub/lib/backend/perf-report.ts`, pure, no store access): the routes
call it, and Phase 5's daily submission builds its payload from the same functions. It never
returns a box, project, repo or session name; the route that lists boxes joins names in itself.

- `aggregateBoot(events)`: over the ledger's `box.ready` and `box.failed` rows, grouped by
  provider, size and location (`landedLocation ?? location`; docker `local`, no size). Per group:
  `ready`, `failed`, `configFailed` (category `config`, left out of the rate: it is the user's own
  configuration), `failureRate = failed / (ready + failed)` without `config`, failures per category,
  the total boot (`durationMs` minus any `agent-relogin` step, a human's wait) and each step as
  `{n, p50, p90}` over ready rows, plus the count of failures that ended on each step.
- `aggregateOps(events)`: start/stop/pause/resume/checkpoint/push durations (`box.started`, ...,
  `box.checkpointed`, `git.push` carries none) and `box.op-failed` counts, per provider and op.
- `throughputSeries(turns, errors, bucketMs)`: one series per provider and location for one
  model: per hour, turns, measured turns, p50 tokens/s, API errors (all, and `plan-limit` apart,
  since a plan limit is not throttling) and the error rate per 100 turns. That is the "throttling by
  egress IP" comparison: the same model at the same hour, side by side.
- `MIN_SAMPLES = 5`: every percentile is `null` below it and every aggregate carries its `n`, so a
  reader never sees a p90 of two boots.
- `bucketFlags(bucket)` (`apps/hub/lib/perf-flags.ts`, no imports, shared with the page): marks a
  minute `steal` (avg steal >= 10%), `throttled` (`thr / periods` >= 20%), `io-stall` (PSI io some
  avg >= 20) or `mem-pressure` (PSI memory some avg >= 10), and reads its state as `boot`, `failed`,
  `agent` (working) or `idle` from the sample counts, so a building box is labelled as building.

**Routes** (read-only, additive, OpenAPI + `api.mdx`):

- `GET /api/v1/perf/boot?since=&until=&provider=` (default 7 days; the ledger has no perf
  retention) → `{since, until, minSamples, groups, ops}`; `503` without the activity ledger.
- `GET /api/v1/perf/throughput?model=&agent=&since=&until=&minTokens=` (default 24 hours) →
  `{since, until, model, models, bucketMs, minTokens, series}`. With no `model` it picks the one
  with the most turns in the window and says so (`models` lists the window's models by turns).
- `GET /api/v1/perf/boxes?since=` (default 1 hour) → every box with buckets in the window: id, name
  (when the hub still knows it), provider, the latest minute's `cpus`, own CPU use, steal, throttled
  share, PSI, memory used, its state and flags, the minutes flagged in the window and the latest
  work score. The page's box picker, the CLI summary, and what a tray hint would read.
- `GET /api/v1/perf/turns` and `GET /api/v1/boxes/{id}/perf` stay as they are.

The stores gain two reads: `PerfRepo.listBoxes(sinceMs)` (each box's newest bucket in the window
and its flagged-minute count is computed from the listed buckets) and `PerfTurnsRepo.listErrors(f)`
(error rows with their time, for the hourly series).

**Hub page** `/performance`, in the sidebar's Platform group under Usage. A REST client of the
routes above, like the usage page: one row of filters (window; a model `Select` for the placement
charts; a box `Select` for the timeline, also `?box=` in the URL so a box page can link to it).

- *Boot time*: a ranked horizontal bar per provider/size/location (p50, p90 as a tick, `n` beside
  it; one hue, since the bars are ranked, not identified), a failure-rate meter list with the
  categories, and a table view with every step's p50/p90.
- *Agent throughput*: the `/perf/turns` groups as a table (agent, model, placement, turns, p10/p50/p90
  tokens/s, errors by category). Below it, for the chosen model, two charts with one axis each:
  p50 tokens/s per hour and API errors per 100 turns per hour, one line per provider/location.
- *Box timeline*: small multiples on one shared minute axis with one crosshair: own CPU (% of one
  CPU, with the box's CPU count as the ceiling), steal %, throttled %, PSI some (cpu, io, memory),
  memory used %, disk MB/s (read, write). Above them a state band per minute (boot / failed / agent
  working / idle, each with its label in the tooltip and legend) and the flagged minutes shaded
  across every chart in the status colours with a label. The work score is a stat tile beside it.
- Colours: the existing categorical `--series-*` order, which `dataviz`'s validator passes on the
  light card; dark mode gets its own steps (the reference palette's dark column, validated against
  the dark card), which the usage page picks up too. Every chart has hover tooltips and a table
  view (three light slots sit under 3:1 contrast, so the table is the relief).
- Empty states say how to get data: create a box (boot), run an agent turn in a box or turn on
  `agentbox sessions host on` (throughput), start a box and wait a minute (timeline).

**CLI** `agentbox perf` (a hub client, like `agentbox sessions`): by default three tables (boot by
placement, throughput by agent/model/placement, boxes with their latest minute and flags) over
`--since` (default 7d for boot, 24h for throughput, 1h for boxes unless given); `--box <ref>` prints
that box's latest minutes and its work score; `--json` prints what the routes returned.

**Tray**: nothing in this phase. The slow-box hint would read `GET /api/v1/perf/boxes` flags; it
goes to the backlog until Phase 2 data shows the flags fire on real slow boxes and stay quiet
otherwise.

#### Phase 4 results (2026-11-29)

Landed as designed above, with these changes from the review:

- **Failure rates are per provider, not per placement.** A failed create often never got a server,
  so it has no landed size or location (and, before this phase, a box made without `--size` had no
  size at all): a placement split filed failures apart from the successes they belong with.
  `GET /perf/boot` returns `groups` (boot time of the creates that came up, per provider, size and
  location) and `failures` (per provider: rate, categories, the step each failure ended on).
- **The resolved default size is recorded** (the coordinator's note). New `landedSize` on the cloud
  handle and box record, like `landedLocation`: hetzner's server type, DigitalOcean's slug, vercel's
  vCPUs, set on a box made without `--size`. The ledger and the Box payload use it when no size was
  asked for; a clone still replays only the asked-for `size`. Daytona and e2b size at bake time and
  record nothing (backlog).
- **Hetzner turns with `location: null`** (the note's 2666 of about 3100 on the control box) are
  sessions of boxes destroyed before #541: a live hetzner box always records where it landed (the
  backend returns it), so a null comes from the ledger fallback for a destroyed box whose rows
  predate location recording, or a record from before #533. Not re-checked on the control box's own
  data from here. They show as "unknown location" on the page and in the CLI, not hidden.
- The page drops a response for a selection it has moved off (range, model, box), and a `?box=`
  link to a box outside the 24-hour list still opens it.
- The `/perf/turns` and box perf routes share the new window and `minTokens` parsing
  (`api/v1/perf/_window.ts`).
- Charts size their viewBox to their pixel width (11px text in half-width charts), and the CPU
  axis follows the data with one CPU as the floor (a 4-CPU ceiling flattened a 100% minute).
- Dark mode gets its own `--series-*` steps (the dataviz reference's dark column, validated against
  the dark card `#191c1f`: all checks pass); light already passed with a contrast warning, so every
  chart has a table view.

Live check (docker on this Linux VPS, in-box hub on the standalone build, four boxes from a copy of
`examples/express-ready` as its own repo, this session's own claude turns as the throughput data):

- `GET /perf/boot?since=7d`: docker local, 5 ready (one from an earlier day on this hub), boot
  p50 14.7 s, p90 2.9 min (a five-sample p90 sits on the slowest create);
  `failures: [{provider: docker, ready: 5, failed: 0, failureRate: 0}]`; ops start/stop n=1 each
  (no percentile below 5).
- `GET /perf/throughput?since=12h`: model `claude-opus-5-5` (572 turns, 378 measured), one series
  `host`/null: p50 88 tok/s, hourly p50 91.6, 84.9, 78.4 for 07-09 UTC, 0 errors.
- A 30 s two-worker busy loop in perf1 (09:16:22-52): its 09:16 minute averaged `use` 104.7% of
  one CPU, against 3.5-4% idle around it; the boot minute 09:15 read `tasks: {boot: 1, idle: 3}`.
- perf2 capped with `docker update --cpus 0.5` under a 75 s two-worker loop: `cpus: 0.5`
  (`quota`), CPU 50%, throttled 99.1% and 100% of periods; `GET /perf/boxes` gave
  `flagged: {throttled: 2}, stalledMinutes: 2`, and the page shaded both minutes on the CPU charts.
- `agentbox perf` printed the three tables; `agentbox perf --box perf1 --json` the minutes and the
  work score (202, 1270 ms). Screenshots in light and dark mode showed the boot band on fresh
  boxes (perf3: one boot minute, then idle), the busy loop, the throttled shading and the shared
  crosshair.

Moved later (see the backlog): the tray's slow-box hint, an hour-of-day aggregate, a cheaper
`/perf/boxes` for wide windows, marking creates that built their image, and default sizes for
daytona and e2b.

Follow-up (PR #546 review, 2026-11-29):

- **`/perf/boxes` is one bounded read.** Each bucket now stores its minute's flags as bits
  (`perf_buckets.flags`, written with the bucket; buckets from before the column get theirs once
  when the hub opens the store). The route reads per box only the newest bucket and the newest
  score, with the minute counts (`minutes`, `stalledMinutes`, per flag) from one `GROUP BY` over
  the bits, all in one statement, and clamps its window to 24 hours (`clamped: true` says so). It
  used to parse every bucket of every box in the window plus every score, on the event loop, every
  30 s per open page. The bits are versioned with `PERF_FLAG_THRESHOLDS` (`perf_meta`): a hub with
  other thresholds recomputes them at open, in batches, and a row with no bits in the window being
  read (an older hub binary writing the same file) gets them on that read; a row that does not
  parse counts as unflagged rather than failing the store.
- **`/perf/throughput` reads one model.** The model goes into the SQL; the model list is a
  `GROUP BY`, and lists a model that only has API errors in the window (0 turns).
- The page keeps the model list while a new model loads and falls back to the window's top model
  when the picked one has no turn in a new window; hour labels show each bucket's local start
  (`14:30` in a half-hour time zone, not `14h`).
- `agentbox perf` exits 1 when the hub answers none of the routes (`--json` too); `--box --json`
  prints the route's answer as it is.
- **A failed create with an empty provider spec** (the project's default) and no box record
  wrote no `provider` on the relay path, so early failures landed in `unknown`. The relay now
  resolves the default from the project's config as the queue worker does (same machine, same
  `workspace` path), so the row names the provider the worker actually used.

### Phase 5: opt-in anonymous submission

- Config key `bench.share` (`off` by default), with a read-only preview of the exact JSON.
- Payload: aggregates only, per day: histograms and counts keyed by provider, size, location
  (region), agent, model, CPU work score bucket. No box/project/repo/branch/session names, no host
  names, no timestamps finer than the day. A random submitter id that rotates monthly, kept only
  to de-duplicate retries.
- Cadence: daily, skipped when unchanged; the user can delete their submissions (delete secret, as
  for shares).
- Receiver: `apps/web` `POST /api/bench` + Neon tables (raw submissions + rolled-up aggregates),
  rate limit by HMAC'd IP, strict schema with enums.

#### Phase 5 design (2026-11-29)

**Owner decisions** (open questions 1 and 2): `bench.share` defaults to `off`, and how the opt-in is
offered in the tray and the CLI is decided later, so this phase ships no wizard ask, tray notice or
CLI prompt: the config key, and `GET /api/v1/perf/share/preview` returning the exact JSON a run would
send, so any front-end can show it later. Submissions include tokens/s and the model API error rate
per provider and location.

**Shared schema** (`@agentbox/usage-view` `bench.ts`: `apps/web` already imports that package and
nothing else from the workspace, and it depends only on zod). `BenchSubmission`:

- `{v: 1, submitter, days: BenchDay[1..8]}`. `submitter` is 22 random base64url characters.
- `BenchDay`: `{day: YYYY-MM-DD, boot: BootRow[], turns: TurnRow[], resources: ResourceRow[]}`, each
  row list capped (300) and unique by its key.
- Every row is keyed by `provider` (enum, the usage share's ids), `size` and `location` (short
  lowercase catalog ids, `[a-z0-9][a-z0-9._-]*`, or null), `agent` (enum + `none`) and `work` (the
  work score bucket: `unknown`, `0-99`, `100-199`, `200-399`, `400-799`, `800+`); turns add `model`
  (a public model family's id with no routing prefix or fine-tune suffix, else `other`: a custom model name can carry an organization's name), resources add `state` (`boot`, `agent`, `idle`: what the
  box was doing that minute, so a benchmark never compares a building box with an idle one).
- Docker and remote-docker rows also carry the machine label as `size` (docker only) and the
  optional `runtime` and `host`: see "Privacy: what a docker row says about its machine" below.
- `BootRow`: `ok` and `failed` counts, `failedBy` (lifecycle error category → n), `failedAt` (step →
  n), `total` (boot time histogram over successful creates: the sum of the steps, minus
  `agent-relogin`, which is a human's wait) and `steps` (step → histogram).
- `TurnRow`: `turns`, `measured` (turns of 200+ output tokens), `tps` and `ttft` histograms,
  `errors` (API error category → n) and `fatal`.
- `ResourceRow`: `minutes`, and histograms over minutes of the minute's average steal %, cgroup
  throttled-period share % (only minutes whose samples all carried `periods`), PSI some avg10 for
  cpu, io and memory (absent on E2B) and iowait %.
- Histograms are counts over fixed bucket edges defined in the module (durations in ms, tokens/s,
  percent), so the receiver merges by adding and the page reads approximate percentiles.
- Enums are copied from `@agentbox/core` (`LIFECYCLE_STEPS`, the error categories); a hub test
  pins the copies equal. Strict objects: an unknown key, a `__proto__` key or a body over 256 KiB
  is refused.

**Hub sender** (`apps/hub/lib/backend/bench-share.ts`, its SQL in `lib/bench-share-sqlite.ts`). It
reads the stored tables directly (Phase 4's aggregate module did not exist yet):

- boot and failures: the activity ledger's live `box.ready`/`box.failed` rows (placement and agent
  are on the row);
- turns and API errors: `perf_turns` / `perf_api_errors` (placement and model on the row);
- resources: `perf_buckets`, placed through the box record, else the box's ledger create row;
- work bucket: the median of the box's `perf_scores`, `unknown` without one.

A run builds every complete UTC day still wholly inside `perf.retentionDays` (at most 7, ending
yesterday), drops empty days and days whose canonical JSON hash matches what was last sent, groups
the rest by month and posts one submission per month to `bench.endpoint` (default
`https://agent-box.sh/api/bench`; https, or http to localhost, for testing). The submitter id
belongs to the **day's** month, not today's, so a late change to November 30 sent in December
replaces November's row instead of counting it twice. Each month id has its own delete secret,
minted on the hub with the id; the secret goes out only as the `Authorization` bearer of that id's
posts and delete, and the site keeps only its hash. State lives in `~/.agentbox/hub/bench-share.json`
(0600): month ids and secrets, the hash sent per day, the last run and its error.

The scheduler reads `bench.share` from the hub machine's global config on every tick (no restart
needed): a run 2 minutes after the hub starts and then hourly ticks that run at most once per
24 h, retrying hourly after a failure.

Routes (`/api/v1/perf/share/*`, beside Phase 4's `/perf/*`):

- `GET /perf/share/preview`: `{share, endpoint, endpointError?, retentionDays, lastRunAt,
  lastError, sentDays, submissions, bytes}`: what a run now would post, the same bytes.
- `POST /perf/share/send` (`{force?}`): run now, ignoring the 24 h gate; refused (`409`) while
  `bench.share` is `off`. `force` resends unchanged days too (the receiver de-duplicates them).
- `DELETE /perf/share`: deletes every submission this hub made, month id by month id, then forgets
  the ids and stops resending any day before today.

**Receiver** (`apps/web`): `POST /api/bench` and `DELETE /api/bench/<submitter>`.

- Validates with the shared schema; refuses days older than 35 days or not yet complete.
- Rate limit: 12 posts an hour per HMAC'd IP (`SHARE_IP_SALT`, the IPv6 /64 rule of shares).
- First post of a submitter registers its secret hash; a later post or delete must present the
  same secret (`403` otherwise; `410` once deleted).
- `bench_submissions (submitter, day)` keeps the parsed (re-serialized) day: a retry of the same
  day replaces the row (`unchanged` when identical, which does nothing else).
- `bench_rollup (day, section, key)` is recomputed for each changed day from that day's raw rows,
  under a per-day advisory lock, holding the merged row and the submitter ids that contributed.
- DDL in `db/schema.mjs` (`BENCH_DDL`), applied lazily and by `pnpm db:migrate`.

### Phase 6: public benchmark page

- `agent-box.sh/bench`: boot time, failure rate, tokens/s and API error rate, and resource
  pressure, by provider/size/location/agent/model, with sample counts and a minimum-sample
  threshold before a cell is shown. Methodology section: what is measured, how, and the opt-in.
- Revalidated on new data (ISR), as the share pages are.

#### Phase 6 design (2026-11-29)

- Reads the rollup for the last 30 days, merges rows with the same key across days and drops, on
  the server, every row with fewer than 3 distinct submitters. Ids rotate monthly, so distinct
  submitters are counted within each calendar month and the row's count is the largest month's:
  one hub across a month boundary never counts as two.
- Sections: boot time (p50/p90 total, and a per-step bar split), create failure rate by category
  (excluding `config`, the user's own mistakes), tokens/s (p10/p50/p90) and TTFT by model and
  placement, API error rate by category, resource pressure (steal, throttling, PSI) by placement
  and state; each row shows its samples and submitters.
- Methodology: what is measured and how, the opt-in, exactly what a submission contains, the
  threshold.
- ISR: `revalidatePath('/bench')` on every stored or deleted submission, plus `revalidate = 3600`
  so the 30-day window moves without new data. An empty state while nothing passes the threshold.

#### Phase 5 results (2026-11-29)

Landed as designed above, with these changes from the review:

- **Sends and deletes are serialized** (one lock for `send`, `DELETE` and the scheduler's tick), so a
  delete never interleaves with a send that planned its bodies, or minted an id, before it. Ids are
  minted and saved before the first post.
- **The preview writes nothing.** It plans on a copy of the state: a month never sent shows a fresh
  random `submitter`, and the first send mints the real one.
- **A submitter the site refuses (403/410) is dropped** and a new one minted next run; the other
  months of the run still go out. A 429 stops the run.
- **Model ids go through a public-family allowlist** (`claude`, `gpt`, `o1`-`o9`, `codex`, `gemini`,
  `grok`, `deepseek`, `qwen`, `llama`, `mistral`, `kimi`, `glm`, ...), the routing prefix
  (`anthropic/`, `openrouter/openai/`) dropped and any `:` (a fine-tune) refused: everything else is
  `other`. The schema's model rule is now `[a-z0-9][a-z0-9.-]*` (no `/` or `:`).
- A minute with a failed task but a working agent is `agent`, not `boot` (a task that stays failed
  for a whole session would otherwise turn every agent minute into boot).
- Over the row cap a day keeps its heaviest rows; an oversized day (`fitDay`) drops its smallest.
- `parseShareEndpoint` and `parseBenchEndpoint` share one URL check (`siteUrlProblem`).
- Site failures are all `502 upstream_error` from the hub; `503` only when the hub runs no sender.

Found in the live check: the route's error mapping used `instanceof BenchShareError`, but the
service is built by the custom server while the route's Next bundle has its own copy of the class,
so a rate limit came back as `500 internal`. It now matches the error by name and code.

Live check (in-box hub on this branch, `apps/web` on `next dev` against postgres 16 in the box's
docker, `bench.endpoint: http://localhost:3000/api/bench`, a docker box from a copy of
`examples/express-ready`, `agent: none`, and this session's own claude transcripts shipped as host
sessions):

- A create (`box.ready`, 153 s, the base image rebuilt) and a create from a missing checkpoint
  (`box.failed`, `image`, failed at `image`); 166 host claude turns; 4 resource minutes. A run only
  covers complete UTC days, so these rows were copied into the day before with every timestamp
  shifted back 24 h (test data).
- The preview (1413 bytes): one boot row per work bucket (`docker`, `local`, `agent: none`, work
  `800+` for the box with a score, `unknown` for the failed one), steps as histograms, the failure as
  `failedBy: {image: 1}, failedAt: {image: 1}`; one turn row (`host`, `claude-opus-5-5`, 166 turns,
  99 measured); one resource row (`idle`, 4 minutes, steal/iow/PSI histograms, no throttle: the box
  reported no cgroup quota periods). No box id or name, project, branch, path or host.
- Send: `stored: ["2026-11-28"]`, one raw row, four rollup rows. A plain resend was skipped by the
  hub (hash unchanged); a forced one came back `unchanged` from the site with no new row.
- Rate limit: the 13th post from the address in the hour got `429` with `Retry-After: 3467`, passed
  through by the hub as `429 rate_limited` with `details.retryAfter`.
- Delete: `{deleted: ["2026-11 (localhost:3000)"], failed: []}`; the hub's raw row gone, its id a
  tombstone, the rollup rebuilt without it; a forced send afterwards posted nothing (`notBefore`).

Moved to later phases: an opt-in surface (the owner decides how the tray and the CLI show it);
lifecycle ops (start/resume/stop/checkpoint) in the submission; switching the day build to Phase 4's
aggregate module once it lands.

#### Phase 6 results (2026-11-29)

Landed as designed. `/bench` is a server page (no client script): tables with a thin p10-p90 range
and a p50 tick in the accent token, values always printed beside the mark and repeated on hover.
Prerendered with `revalidate = 3600` and revalidated by every stored or deleted submission.

Live check: the empty state with no data; then three synthetic submitters (test data: docker,
Hetzner, Daytona and Vercel rows) beside the hub's real one. Every cell showed "3 hubs" (docker "4
hubs") and the hub's host-turn row, seen from one hub only, was hidden ("1 more row hidden until 3
hubs contribute"). Screenshots in light and dark, from headless chromium in the box.


### Phase 6b: ranking hero, disk probe and list prices (2026-11-29)

The owner: "an overall bar chart ranking for sandboxes, on horizontal the various sandboxes
providers, left the top, with a filter to switch to boot time, i/o/cpu speed, cost", then "add it to
the top like the main hero".

**The hero** (`apps/web/components/bench-ranking.tsx`): under the title and a one-line subtitle, one
bar per provider (every size and location merged), the best on the left, and a segmented control
above it for Boot time, CPU speed, I/O speed and Cost. The winner is named above the chart and its
bar is the full accent; the others are lighter. Each bar has its value on top, a p10-p90 whisker
(not for Cost), the provider under it and, in small text, the size and location most of its samples
came from. Hover or focus fills a readout line above the bars (median, p10-p90, samples, hubs, the
read rate or the idle price): a fixed line rather than a floating tooltip, which the chart's
sideways scroll at phone width would clip. A "show as table" switch gives the same numbers as a
table. Under 3 hubs a provider is left out of that metric with an "N more hidden" note.

| Metric | Bar | Best |
|---|---|---|
| Boot time | median successful create, whisker p10-p90 | lowest |
| CPU speed | median box work score | highest |
| I/O speed | median write+fsync MB/s; O_DIRECT read in the readout | highest |
| Cost | list price per hour, fully busy, at the provider's most-used size; per 1000 work score in the readout | lowest |

Host sessions and provider `other` are never ranked. Docker and remote Docker have no price.

**CPU and I/O in the payload.** The work-score bucket on every row could not give a median, so a new
`machines` section carries, per provider, size and location, the number of boxes and one sample per
box per day: histograms of its median work score (`score` edges 50 to 2000) and of its latest disk
probe (`mbps` edges 10 to 5000, write and read).

**The disk probe** (ctl, beside the work score, under its gate: boot tasks done, no agent working,
under a quarter of a CPU, lowest priority, at most hourly, never while the score runs, the first
after the first score). A niced child `node` writes 64 MiB of random bytes in 1 MiB blocks to a
file and fsyncs it (random, so a compressing store cannot shortcut it), then `dd iflag=direct`
reads it back, and the file is deleted. Phase 0's probe used `dd conv=fsync` from `/dev/zero`; the
write moved into node with random data, the read stayed on `dd` (node cannot allocate an aligned
buffer for `O_DIRECT`). Where `O_DIRECT` is refused (tmpfs) the read is left out, never measured
through the cache. The file goes to the first of `/var/tmp`, the temp dir and home that shares the
workspace's device, so nothing appears in the repo. `box-status` `resources` gains `io: {w, r?, at}`
(MB/s), carried on every sample like `work`; the hub stores it in `perf_io` (pruned with the box's
last bucket) and the box perf route returns it as `io`.

**Prices** (`apps/web/lib/bench/prices.ts`, checked 2026-11-29, with source URLs): Hetzner from the
Cloud API's net hourly prices (EUR at the ECB rate of 2026-11-27, 1.0957), DigitalOcean Basic
Droplets, Daytona and E2B per vCPU and GiB, Vercel Pro active CPU plus provisioned memory in iad1
(the ranked price is a busy box; the idle price is in the readout). A size the data does not name
is priced at the size AgentBox creates by default.

#### Phase 6b results (2026-11-29)

Live check (in-box hub on this branch, `apps/web` on `next dev` against postgres 16, a docker box
from a copy of `examples/express-ready` with this branch's ctl):

- The box's `box-status` `resources`, once idle:
  `{"v":1,"dt":15004,"cpus":2,"cpuSrc":"nproc","busy":10.3,"steal":0,"iow":0.1,"use":1.6,...,"st":{"tasks":"idle","agent":"none"},"work":{"s":1430,"ms":179,...},"io":{"w":827.5,"r":1134,"at":...},"costUs":378,...}`:
  the probe ran about 15 s after the work score (its first quiet window after it), 827.5 MB/s
  write+fsync and 1134 MB/s `O_DIRECT` read; the hub stored it in `perf_io` and the box route
  returns it.
- The preview (after copying the box's rows into the previous day, test data) carried the new
  `machines` row: `{provider: docker, location: local, boxes: 2, score: [...2 in 1300-1600],
  ioW: [...1 in 800-1000], ioR: [...1 in 1000-1500]}` (the earlier box predates the probe); the send
  landed one raw row with `received_on` a date and its IP hash.
- Synthetic hubs (test data): three ids from three addresses posting six providers for seven days,
  and a sybil batch, three fresh ids from one address for `remote-docker`. Its rollup cell held 3
  contributors with 1 distinct IP hash and stayed off the page ("1 more provider hidden"); every
  other provider ranked with 3 hubs. The rollup days were then moved back a week so they fall in
  the closed window the page reads.
- Screenshots of the hero for the four metrics in light and dark, and at 390 px (the bars scroll
  inside the chart; the page's `scrollWidth` equals the viewport).
- Found and fixed while checking: a `#boot` link scrolled to the boot table (now `#rank-boot`),
  the axis labels sat 39 px off their grid lines, and the metric buttons were caught mid colour
  transition in a capture (the transition is gone).

#### Phase 5 and 6 follow-up: receiver hardening (PR #545 review, 2026-11-29)

The review found nothing leaking from an honest hub; the receiver was the problem, since a fake
submitter costs nothing.

- **Sybil and defacement.** The threshold counts, per day, distinct submitter ids AND distinct IP
  hashes, so ids minted from one address do not unlock a cell. Each hub's row is capped per cell
  and day before it counts (`BENCH_WEIGHT`: 50 creates, 2000 turns, 1440 resource minutes, 20
  boxes), and the schema refuses implausible rows (per-row maxima, histograms larger than the count
  they describe). What the page shows is allowlisted (`lib/bench/catalog.ts`: providers' public
  sizes and locations; models through `canonicalModel`); anything else is "other".
- **Differencing.** The site takes days at most 8 days old; the page reads only the 30 newest
  closed days, rebuilt once a day (`revalidate = 86400`, no revalidation on a post). The threshold
  applies per cell per day, so a day without 3 hubs never mixes into one with them, and month
  mixing is gone (no merged-window count).
- **Linking across months.** `BENCH_IP_SALT` (bench only, required). The rate limit hashes the
  address under a key for the current day and its rows are purged after the hour; contributions
  hash it under a key for the data day, so two days of one hub do not share a hash. Stored dates
  are days only (`created_on`, `received_on`, `deleted_on`). The hub posts one month per scheduled
  run (`pending` sends the next month on the next hourly tick).
- **Rollup cost.** The rollup moves by delta (the old capped rows out, the new in, only the cells
  they key, under the day's lock); rows per section per day are capped at 100; `loadRollup` reads
  at most 50000 rows.
- **Leaks.** `canonicalModel` (shared) cuts a model id to family, tiers and version, so
  `gpt-4o-acme-prod` is `gpt-4o`; provider `other` carries no size or location (sender and schema).
- **Minor.** `sameHash` from the share store; DELETE is rate limited and answers 403 for an unknown
  id and a wrong secret alike (the hub forgets an id no post landed under); a 410 (deleted on the
  site) re-mints the month's id and resends all its days, a 403 blocks the month (a new id would
  count its days twice); a 400/413 stamps `lastRunAt`, so it is retried the next day, not hourly.
- What is left: an attacker with 2 addresses and 2 fake hubs beside one real hub can still read
  that hub's day; enough fake hubs from enough addresses can move a row within the caps. Said on
  the page and in the backlog.

Review of the follow-up (`/code-review medium`), all fixed:

- The page read rollup cells (sums over hubs) with one hub's row schema, whose maxima a busy cell
  passes: it now reads them with `BENCH_ROLLUP_ROWS` (shape and non-negative integers only).
- `capRow` rounded every bin on its own, so a capped row could break its own invariants
  (`histCount(total) > ok`): weight counts round, everything they bound floors.
- Each submission stores its capped contribution (`bench_submissions.contrib`), and the delta
  takes out exactly that, so changing the caps or the edges later cannot make the rollup drift.
- The first bench tables (84c51e6f, never in production) are replaced by `pnpm db:migrate`
  (`BENCH_MIGRATION`, refused when they hold rows); the lazy DDL stays create-only.
- A scheduled run takes a month not tried in the last day (`monthTried`), so a month that keeps
  failing neither starves the other nor turns the daily run hourly.
- Deletes have their own rate budget; the hub stops on a 429 and reports when to retry.
- The disk probe: the windows it overlaps are flagged `st.score` like the work score's; the
  parent removes the file if the child was killed; every 4 KiB page of the data differs, so
  dedup and compression cannot shortcut the write.
- Cost: the bar prices the most-used size that has a list price (Hetzner per location, every
  catalog size); only when none has one is the default size priced, and the readout says so.

#### Second re-review of PR #545 (30f00533, 2026-11-29)

- **One address weighs one capped hub per displayed cell.** The rollup is keyed by what the page
  shows (`displayRow`: allowlisted sizes and locations, public model ids, the unshown agent and
  work bucket dropped), and each cell keeps every submitter's part (`parts`: its address hash and
  its row, capped per id). The cell's data is recomputed on every change: per address, its ids'
  parts summed and capped again, then summed (`cellData`). Before, the cap was per raw row, so one
  id could send 100 rows (sizes off the allowlist all folding into `other`) worth 100 caps. The
  caps are now set so an honest busy hub is not cut and an address counts as at most one such hub:
  100 creates, 5000 turns, 14400 resource minutes (ten box-days), 20 boxes.
- **One address cannot fill the rollup.** Keying by display values bounds the cells per provider;
  `bench_ip_cells` caps the distinct cells one address feeds per data day at 200, over all its ids
  (each submitter's claim is replaced on a re-post and released on a delete; a day past the cap is
  left out of the post as `refused`, the rest is stored, and the hub retries that day later); `loadRollup` reads newest days first, so a cut never drops them.
- **The ranking is one cell per bar.** Each bar is the provider's busiest size and location that
  passed the threshold, so its boot time, score, disk speed and price are the same size's. The
  price per 1000 work score is gone (a whole box's price over a single-thread score made bigger
  boxes look worse). Only allowlisted sizes are priced (Daytona and E2B sizes are bounded, E2B
  fractional memory accepted, no leading zeros); a Hetzner type priced per location gets a price
  only at a location that has one (no location recorded is AgentBox's default, nbg1).
- **The disk probe runs once per boot**, plus once more when a re-run work score moves by more than
  20%. It runs under `ionice -t -c3` where available, is killed when the box gets busy (agent,
  boot tasks, a restarting service; then it backs off 15 minutes), uses
  one fixed file name (a leftover is removed when the sampler starts) and is skipped when no
  writable scratch directory shares the workspace's disk; it never writes into the workspace.
- **Deploy.** `loadRollup` also reads a missing column (42703) as empty, so `/bench` shows its empty
  state before `pnpm db:migrate`; the migration replaces the earlier shapes when empty.
  `BENCH_IP_SALT` must be set (503 without it).
- **IPv6 per /48** in the bench path only (`benchIpBucket`); shares still count /64s.
- Left as documented: two or three addresses can still unlock a cell or run n-1; a real hub's
  delete changes closed days.
- Live re-check (local `apps/web` on postgres 16, test data): three real hubs from three addresses,
  then one address with five ids sending 100 boot rows each, sizes `fake-0` to `fake-99`, 1000 ok
  and 1000 failed creates per row at 10 minutes (1,000,000 creates). The day held 7 boot cells (six
  providers and one `vercel · other`), not 500; `other` weighed one capped hub (50 ok + 50 failed),
  and the real `vercel · 2` cell kept its 12 ok and 3 failed. The same address then posted 100
  distinct model ids three times: 200 turn cells, and the third post answered
  `{"stored":[],"refused":["2026-11-26"]}`.
- Live re-check of the probe on a fresh docker box with this branch's ctl: one probe per boot (1188.5
  MB/s write, 1263.1 MB/s read on the first; none more during the boot; one more after a restart),
  caught while running as `nice 19`, I/O class `idle`, writing `/var/tmp/.agentbox-disk-probe`
  (`/var/tmp` shares the workspace's device in a docker box); no file left in `/var/tmp` or the
  workspace afterwards.
- Its review (`/code-review medium`) found 10 more, all fixed: the cell claims were never released
  (now per submitter), a 413 told the user to update agentbox (now a per-day `refused` the hub
  retries), `ionice` without `-t` failed where I/O classes are refused, the probe waited for a
  successful score (now an attempted one), an aborted probe restarted in every quiet gap (now a
  15-minute backoff), it was not stopped by boot tasks or a restarting service, a null Hetzner
  location lost its price, sizes with leading zeros made duplicate cells, and dead label code and
  repeated scans in the view.

### Privacy: what a docker row says about its machine (2026-11-29)

Docker boxes run on the user's own machine, so a docker row needs something to compare by, and
that is the one place a submission says anything about the submitter's hardware. Three values,
all coarse, all computed on the hub, and only on `docker` and `remote-docker` rows (user data and
lab runs alike; the schema refuses them on any other provider):

- **`size`, the machine label**: `<chip>-<vCPUs>c-<GB>g`, e.g. `apple-m3-8c-8g`,
  `apple-m3-pro-11c-18g`, `x86-8c-16g`. The chip is the family only (`apple-m1` to `apple-m9`
  with `-pro`/`-max`/`-ultra`, else `x86` or `arm` from the architecture); vCPUs and GB are the
  docker engine's (on a Mac, its VM's), rounded. Matches
  `^(apple-m[1-9](-pro|-max|-ultra)?|x86|arm)-\d+c-\d+g$`. Never the CPU model string, a
  serial, the host name or the engine's name. A remote-docker row has no size.
- **`runtime`** (optional): `docker-desktop`, `orbstack`, `colima`, `rancher-desktop`, `podman`,
  `wsl2`, `native` (a native dockerd on bare metal) or `native-vm` (a native dockerd in a VM).
  From `docker info` (OperatingSystem, Name, KernelVersion) and, on Linux,
  `systemd-detect-virt`. Absent when nothing decides it.
- **`host`** (optional): `local` (a desktop runtime or bare metal) or `datacenter` (a Linux VM
  whose DMI vendor, `/sys/class/dmi/id`, names a public cloud, or an `amazon` hypervisor). Only
  the class is sent: the vendor string, product name and asset tag are read on the hub (for a
  remote-docker box, over its host's SSH) and dropped there.

No disk type, kernel version, OS release or hypervisor name is sent. The fields are optional, so a
hub from before them stays valid, and they join a row's key only when set, so every older key is
unchanged. A day is sent with the docker machine recorded on that day (hourly), not the one the
VM was resized to since; a remote-docker box's class is probed while it is alive (at most daily)
and kept for the days a run can still send.

## Open questions for the owner

1. ~~Default for `bench.share`~~ Decided: `off`; how the tray and the CLI offer the opt-in is decided
   later (Phase 5 ships the key and the preview route only).
2. ~~Model API error rate and tokens/s by egress location~~ Decided: included.
3. Is the CPU work score acceptable as the "MIPS" figure? Phase 0 confirmed instruction counters
   are unavailable in every sandbox tested.
4. Should the local Performance page ship before the public page (proposed order above), or should
   both land together?
