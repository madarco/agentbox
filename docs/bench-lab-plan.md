# Lab benchmark runs: scheduled synthetic data for agent-box.sh/bench (plan)

Status: approved (2026-11-29), Phase 1 in progress.

## Goal

agent-box.sh/bench has one source today: hubs that opt in with `bench.share`
([sandbox-benchmark-plan.md](./sandbox-benchmark-plan.md), Phases 0 to 6b). A cell shows only
once 3 hubs report it on the same day, so the page starts mostly empty, and the combinations few
users run (a Hetzner box in Singapore, an 8 vCPU Vercel box) may never fill.

This plan adds a second source, **lab runs**, that we schedule ourselves:

1. A runner on the hub creates boxes across a matrix of providers, sizes and locations, measures
   each one the way user boxes are measured (create steps and failures, work score, disk probe,
   list price, and one short claude turn), and destroys it. It runs on a schedule and on demand,
   behind `/api/v1`, with `agentbox bench` as a thin client.
2. Only our hub may submit lab data: a separate site route gated by a shared secret, stored apart
   from user submissions and never counted as a hub.
3. `/bench` shows user and lab data together, with a switch to see one source, and every
   bar and row says where its data came from and how many samples it has.
4. (Owner addendum) One page per provider, `/bench/<provider>`, with its data by size and
   location, a capabilities table derived from code, its costs, and SEO + Open Graph on every
   bench page.

Not a goal: replacing user data. Lab numbers come from short-lived boxes on one control box's
network; user numbers come from real use. The page keeps them distinguishable.

## What exists (code survey, 2026-11-29)

| Need | Exists | Gap |
|---|---|---|
| Create a box from the hub | `hub.create(CreateBoxInput)` (`apps/hub/lib/hub-backend.ts:2773`): a project with a local folder goes to the file queue, a `repoUrl` (or a project with no folder) to the control-plane clone queue (`createViaControlPlane`, drained by `startHubWorker` in `hub-worker.ts` when `AGENTBOX_HUB_WORKER=on`). Both return `{jobId}`; `getJob` follows either | Nothing creates boxes on its own |
| Destroy | `hub.destroy(id)` (`hub-backend.ts:2689`): `provider.destroy`, reaps the registration only on a confirmed teardown | No retry, no "destroy everything this run made" |
| Orphan listing | `backend.list()` on the cloud backends (`capabilities.prune`), used by `prune` | Not matched against anything a run made |
| Create steps and failures | Ledger `box.ready`/`box.failed` with `steps`, `durationMs`, `errorCategory`, provider, size, location (Phase 1, `landedSize` in Phase 4) | Not tied to a run |
| Work score, disk probe | ctl runs both once the box is quiet; the hub keeps them in `perf_scores` / `perf_io` per box (Phases 2, 6b) | Pruned with the box's last bucket after `perf.retentionDays` (7) |
| Claude turn | `CreateBoxInput.prompt` seeds the agent's first turn; the hub derives `perf_turns` / `perf_api_errors` from the shipped transcript (Phase 3) | Same 7-day pruning |
| User submission | `apps/hub/lib/backend/bench-share.ts` builds `BenchDay`s from the ledger and perf tables and posts them to `POST /api/bench`; schema `BenchSubmission` in `packages/usage-view/src/bench.ts` | Builds from every box on the hub: lab boxes would be sent as user data |
| Site | `POST /api/bench` (IP-salted, per-submitter secret, 3-hub threshold per cell per day), `bench_rollup` keyed by display values, `/bench` from closed days, daily ISR (`apps/web/lib/bench/`) | One source; no provider pages, no sitemap |
| Prices | `packages/usage-view/src/bench-prices.ts` (checked 2026-11-29) | Hetzner US sizes (`cpx21/31/41`, what `HETZNER_US_SIZES` offers in `ash`/`hil`) are in neither the price table nor `bench-catalog.ts` |
| Provider facts | `PROVIDERS` descriptors in `packages/config/src/providers.ts` (capabilities, sizes, regions, `sizeAppliesAt`, `timeoutModel`), `docs/cloud-providers.md` | Not reachable from `apps/web`, which imports only `@agentbox/usage-view` |

## Design in one paragraph

A lab run is a hub job: a journal row per matrix cell, written before anything is created. A
bounded pool works through the cells; each one creates a box with `hub.create` (a hub-owned lab
project with no boot tasks, a fixed short prompt), waits for its turn, work score and disk probe to
land in the stores that already exist, copies the measurements into a durable lab table, and
destroys the box in a `finally` that retries. A sweeper, run at the end of every run and at hub
start, destroys anything the journal or the lab name prefix says is ours and still alive. The hub
keeps lab boxes out of its user-data submission. A second sender posts each run, in the same
`BenchDay` shape, to `POST /api/bench/lab` with a bearer secret; the site stores it in its own
table, and the page merges it with the user-data rollup, labelling every cell's sources.

## Phases

Each phase is one PR off `nightly`, shippable alone, with its public docs in the same PR.

### Phase 1: the runner, its API and the CLI (hub-local)

**Lab project.** The hub materializes `~/.agentbox/hub/bench-lab/project`: a git repo with one
commit, an `agentbox.yaml` with no tasks or services (Phase 0 found that a boot build makes every
measurement a building box) and a README. It is registered as a project, so `hub.create` takes the
file-queue path with a local folder: docker builds a worktree, the clouds seed from a git bundle,
no GitHub token is involved. Verify in this phase that the file queue drains on a control box (where
the clone worker is what usually runs); if it does not, fall back to a `repoUrl` of a tiny public
repo (decision 3).

**Matrix.** A matrix is a list of cells `{provider, size?, location?}`. Built-in presets in
`apps/hub/lib/backend/bench-lab-matrix.ts` (`standard`, `smoke` = docker only, `full`), filtered by
the providers configured on the hub; `bench.lab.matrix` names a preset or lists cells; a run request
can override both. A cell for an unconfigured provider is skipped with a reason, not failed.

**A cell, step by step** (`apps/hub/lib/backend/bench-lab.ts`, a new backend slice taking a narrow
`BackendDeps`, per the workspaces plan, not appended to `hub-backend.ts`):

1. Journal: `cell.state = creating`, with the run id and the box name
   `bl-<run8>-<n>` (a prefix the sweeper can match; see Cleanup).
2. `hub.create({projectId: lab, provider, opts: {size, location}, agent: 'claude', name, prompt:
   LAB_PROMPT})`; journal the job id. `LAB_PROMPT` asks for about 400 words of plain text with no
   tools ("explain how a hash table handles collisions"), so the turn passes the 200-output-token
   bar Phase 3 measures tokens/s over and takes well under a minute.
3. Poll `getJob` until done or failed. On success journal the box id. A failed create is a data
   point (its ledger row has the steps and category), and the cell goes straight to cleanup.
4. Wait, up to `turnTimeout` (5 min), for a `perf_turns` row of that box; then, up to
   `probeTimeout` (6 min), for a `perf_scores` and a `perf_io` row. Both run only after the agent is
   idle, which is why the turn comes first. A timeout is recorded per measurement and does not fail
   the cell.
5. Copy into `bench_lab_cells` (below): the ledger row's steps, duration, error category, landed
   size and location; the work score; disk write and read MB/s; the turn's output tokens, duration,
   tokens/s, TTFT and model; API errors by category; the resource minutes by state; the list price
   (`listPrice` from `@agentbox/usage-view`) and the box's measured lifetime in seconds.
6. `finally`: destroy (see Cleanup), journal `destroyed` or `leaked` with the error.

**Store.** Three tables in the hub's sqlite history database (own connection, as perf does), in
`apps/hub/lib/bench-lab-sqlite.ts`:

- `bench_lab_runs (id, trigger: manual|schedule, matrix json, created_at, started_at, finished_at,
  state: queued|running|done|cancelled|interrupted, error)`;
- `bench_lab_cells (run_id, n, provider, size, location, state, job_id, box_id, box_name,
  created_at, destroyed_at, destroy_error, result json)`: the journal and the result in one row;
- retention `bench.lab.retentionDays` (default 400), so a year of runs survives the 7-day perf
  pruning.

**User-data exclusion.** `bench-share.ts` gets the set of lab box ids from `bench_lab_cells` and
drops their ledger rows, turns, API errors, buckets, scores and probes before building a day. A
hub that runs lab and also shares (the control box) never sends a lab box as user data. A
unit test pins it.

**Concurrency.** One run at a time per hub (a second request is `409` with the running run's id). A
global pool (`bench.lab.concurrency`, default 4) and a per-provider cap (`bench.lab.perProvider`,
default 2; Hetzner's and Daytona's default quotas are a handful of servers and sandboxes, and the
owner's own boxes share them). Cells of one provider run back to back rather than in parallel when
the cap is 1, which also keeps one provider's numbers from competing with each other for the
control box's uplink.

**API** (OpenAPI + `api.mdx`):

- `POST /api/v1/bench/lab/runs` `{matrix?, providers?, dryRun?}` → `202 {runId}`; `dryRun` returns
  the cells it would run, what it would skip and why, and the estimated list-price cost.
- `GET /api/v1/bench/lab/runs?limit=` and `GET /api/v1/bench/lab/runs/{id}` (cells with state and
  results; no box names of the user, lab boxes only).
- `POST /api/v1/bench/lab/runs/{id}/cancel`: stops starting cells, lets running ones reach
  cleanup, never skips a destroy.

**CLI** `agentbox bench` (a hub client, like `agentbox perf`): `run [--matrix <preset>]
[--providers a,b] [--dry-run] [--wait]`, `ls`, `show <run>`, `cancel <run>`, `--json` on each. No
provider call in the CLI.

**Live check in the box:** a `smoke` run (docker only) against the in-box hub (DinD) that creates,
measures and destroys one box end to end, including the claude turn if this box has a claude login
(otherwise `agent: none` and the turn is reported as not checked); a run whose create fails (a
missing checkpoint) still ends with nothing left; a hub killed mid-run, restarted, destroys the
journaled box. Unit tests with a fake `hub.create` / `destroy` / stores for the pool, the caps,
timeouts and every cleanup path.

### Phase 2: schedule and the hub's Benchmarks page

- `bench.lab.schedule`: `off` (default), `daily`, `monthly`; `bench.lab.at` (UTC hour, default 03).
  Read from the hub machine's global config on every hourly tick, like `bench.share`. A run missed
  while the hub was down runs at the next tick, once.
- `GET/PUT /api/v1/bench/lab/schedule` so the web UI and the tray (later) can turn it on.
- Benchmarks page (`/benchmarks`): a Lab section listing runs (state, cells, failures, cost
  estimate), a run's cells with their measurements, and a "Run now" button with the dry-run
  preview. The local ranking hero gains the same source switch as the site (this hub's boxes /
  lab / both), from `localRankings` fed by lab cells.
- `agentbox bench schedule [off|daily|monthly]`.

### Phase 3: lab submission and storage on the site

**Payload.** `BenchLabSubmission` in `packages/usage-view/src/bench.ts`: `{v: 1, run: {id, day},
day: Pick<BenchDay, 'boot' | 'turns' | 'resources' | 'machines'>}`, built by the existing
`bench-share.ts` row builders fed only lab boxes (refactor them to take filtered inputs; no second
builder). Same enums, histograms and catalog rules, so the site merges lab rows with user
rows by adding. `run.id` is the hub's run id (random, means nothing outside the lab). Its own row
caps (a lab run has at most a few dozen cells).

**Hub sender** (`apps/hub/lib/backend/bench-lab-send.ts`): after each run, and retried hourly until
it lands, posts to `bench.lab.endpoint` (default `https://agent-box.sh/api/bench/lab`) with
`Authorization: Bearer <AGENTBOX_BENCH_LAB_TOKEN>`. No token: the run stays local and the run shows
`notSent: no lab token`. Posting is independent of `bench.share` (lab data is our own).

**Site route** `POST /api/bench/lab` (`apps/web/app/api/bench/lab/route.ts`, logic in
`lib/bench/lab.ts`):

- `503` when `BENCH_LAB_TOKEN` is unset; `401` unless the bearer matches (sha256 of both, compared
  with `timingSafeEqual`), before the body is read. Headers are never logged.
- Body at most 256 KiB, the shared schema, `run.day` within the last 35 days.
- `bench_lab_runs (run_id pk, day, data jsonb, received_on)`: a re-post of a run replaces it.
  No submitter, no IP hash, no rollup contributors: lab data is never a hub and never counts
  toward the 3-hub threshold.
- `DELETE /api/bench/lab/<runId>` with the same bearer removes a bad run.
- Rate limit 60 posts an hour per token, against a broken sender loop, not an attacker.
- DDL added to `BENCH_DDL` (lazy create) and `pnpm db:migrate`.

Live check: the route against a local postgres 16 (good token, wrong token, no env, oversize,
replace, delete) and the in-box hub's sender posting the Phase 1 smoke run to it.

### Phase 4: the site's mixed view and switch

**Routes.** `/bench` (all), `/bench/users`, `/bench/lab`. Three folders sharing one view
component, each prerendered with `revalidate = 86400`. The page calls the opted-in hubs' data
"user data" ("community" would clash with community provider plugins).

**Merging rule (privacy).** User-data cells are thresholded exactly as today, before any merge:
a user-data day that did not pass 3 hubs and 3 addresses never joins a lab cell. Otherwise the
difference between `/bench` and `/bench/lab` would publish a sub-threshold hub's numbers. Lab cells
need no threshold. A cell on `/bench` is lab + passed user data.

**Windows.** User data keeps its closed 30-day window. Lab has nothing to protect, so it reads the
30 days ending today (decision 9): a lab run shows on `/bench` the day it is posted. The
methodology section states both windows. A lab post revalidates `/bench` and `/bench/lab` (no
differencing risk); user posts still never do.

**Labels.** Every cell carries `sources: {lab?: {samples}, users?: {samples, hubs}}`. Each table
row and ranking bar shows `lab`, `user data` or `lab + user data` and its sample count (and hubs for
user data). The ranking hero picks each provider's bar from the merged cells, preferring the
provider's default size when it has data, so a lab-only `ccx63` does not become Hetzner's bar
(decision 5).

### Phase 5: provider pages and SEO (owner addendum)

**`/bench/<provider>`** for docker, remote-docker, daytona, hetzner, vercel, e2b, digitalocean
(`generateStaticParams`, `dynamicParams = false`), each with the same all / users / lab switch
as paths, not a query string, so every view stays a static page: `/bench/<provider>`,
`/bench/<provider>/users`, `/bench/<provider>/lab`.

- **Data:** the ranking metrics (boot, CPU, disk, tokens/s, API error rate, cost) per size and
  location, each with its source label and samples, from the same view functions as `/bench`.
- **Description:** what the provider is and how AgentBox runs a box there (two short paragraphs per
  provider, kept in the data module below, from `CLAUDE.md` and `docs/cloud-providers.md`).
- **Capabilities table** from one typed module, `packages/usage-view/src/bench-providers.ts`, which
  the pages and the ranking share. `apps/web` cannot import `@agentbox/config` (it builds only
  itself and `@agentbox/usage-view` on Vercel), so:
  - `scripts/gen-bench-providers.mjs` (repo root) writes
    `packages/usage-view/src/bench-providers.generated.ts` from `PROVIDERS`: label, kind,
    `capabilities` (`checkpoints`, `checkpointReboots`, `ssh`, `dind`, `vnc`, `pauseSemantics`,
    `timeoutModel`, `inbound`), sizes, regions and `sizeAppliesAt` (run time vs bake). Committed; a
    config test fails when it is stale.
  - A hand-kept overlay in `bench-providers.ts` for what the code does not declare, each value with
    its `source` (a doc section or the provider's docs URL): public preview URLs, max exposed
    ports (Vercel 4), session caps (E2B 1 hour on Hobby, Vercel's microVM cap), persistent storage,
    root access, the prepare/bake model (docker: image pulled from GHCR or built; hetzner,
    digitalocean, daytona, vercel: a baked snapshot; e2b: a template built from a Dockerfile;
    remote-docker: the image built on your machine). The page prints the source beside each
    overlaid value.
- **Costs:** the dated price table per size (and per location for Hetzner CPX/CCX), how each
  provider bills (VM per hour whether busy or not; Daytona and E2B per second while running;
  Vercel active CPU plus provisioned memory), and a typical box's hourly cost busy and idle where
  they differ. Docker and remote-docker: "your own machine".
- **Links:** a comparison table on `/bench` (provider, boot p50, CPU, disk, price, sources) whose
  rows link to the provider pages; each provider page links to the others.
- **Plugin providers** reach the schema only as `other`, with no size or location, and get no page,
  except islo, Sprites and Tenki, which have both (decision 7).

**SEO and OG on every bench page** (`/bench`, `/bench/users`, `/bench/lab`, each provider
page and its views): `metadata` / `generateMetadata` with title, description, canonical URL, Open
Graph and Twitter fields; `opengraph-image.tsx` and `twitter-image.tsx` per route, as `app/s/[id]/`
does, showing the page's headline numbers (the ranking's leader per metric on `/bench`; boot p50,
work score and price on a provider page). Images and pages read through the cached `loadBench` with
the same `revalidate`, so a crawler hit serves a prerendered file and never runs the rollup. The
site has no sitemap: add `app/sitemap.ts` (home, every docs page from the Fumadocs source, every
bench page) and `app/robots.ts` pointing at it.

## The owner-only switch: `AGENTBOX_BENCH_LAB`

The lab is for the AgentBox owner, not for users (decision 10). Everything on the hub and in the
CLI sits behind one flag, `AGENTBOX_BENCH_LAB=1`, read from the environment or from
`~/.agentbox/secrets.env` (`benchLabEnabled()` in `@agentbox/sandbox-core`, which reads the file
on every call, so setting it on a control box needs no restart; only the value `1` turns it on).

With the flag unset, which is every user's hub:

- no lab run starts, manual or scheduled, and the scheduler does nothing;
- `/api/v1/bench/lab/*` answers `404 not found`, and `/api/v1/perf/ranking` takes no `source`
  (`400` for anything but `all`) and does not echo one;
- the Benchmarks page shows no Lab section, no Run now and no "Data from" switch (it probes
  `GET /api/v1/bench/lab/runs` once and shows them only on a 200);
- `agentbox bench` is hidden from `agentbox help` and refuses with
  "agentbox bench is not available.";
- the `bench.lab.*` keys are `hidden` in the key registry: never listed by `config list` (even
  with `--include-advanced`) and left out of the published `user-config.schema.json`; `config
  get/set` still reach them by name;
- the Phase 3 sender posts nothing.

Two things run whatever the flag says, because turning it off must never strand a box or leak
lab rows: the cleanup of boxes an earlier run left behind (at hub start and hourly), and the
exclusion of lab boxes from the `bench.share` user-data submission.

Nothing about the lab is in the public docs (`apps/web/content/docs`) or the hub's OpenAPI; this
plan is its documentation. With the flag set, `agentbox bench run|ls|show|cancel|schedule`, the
`/api/v1/bench/lab/*` routes, the page's Lab section and the ranking's `source=all|boxes|lab`
behave as Phases 1 and 2 describe.

## Matrix and cost per run

Billed time per box, estimated from Phase 0 boot times plus the cell's waits: create 1 to 4 min,
turn under 1 min, work score and disk probe 1 to 3 min after the agent idles, destroy under 1 min:
**about 10 minutes**. Hetzner bills each started hour, so the table counts a full hour there.
DigitalOcean bills Droplets per second with a 60-second minimum (its Droplet pricing docs,
checked 2026-11-29; decision 2), as Daytona and E2B do. Vercel bills active CPU, so its line is
an upper bound (a fully busy box).

`standard` preset (list prices from `bench-prices.ts`, checked 2026-11-29, EUR at 1.0957):

| Provider | Cells (size @ location) | Billed | List price | Per run |
|---|---|---|---|---|
| docker | default @ local (the control box itself) | - | own machine | $0 |
| hetzner | cx23 @ nbg1, fsn1, hel1; cx33 @ nbg1; ccx13 @ nbg1; cpx22 @ hel1, sin; cpx21 @ ash | 1 h each | EUR 0.2093/h for the seven priced cells, cpx21 unpriced (add it) | about $0.26 |
| digitalocean | s-2vcpu-4gb, s-4vcpu-8gb, s-2vcpu-4gb-intel @ nyc3 (Dedicated CPU `c-*` needs DigitalOcean to enable it per account) | 10 min each | $0.0357 + 0.0714 + 0.0417/h | $0.03 |
| daytona | 2-4-8 @ us (the base runs only in the region it was baked in) | 10 min | $0.166/h | $0.03 |
| e2b | 2-4 | 10 min | $0.166/h | $0.03 |
| vercel | 2, 4 @ iad1 | 10 min, busy | $0.341 + 0.682/h | at most $0.17 |
| **Total** | 16 boxes (15 cloud) | | | **about $0.52** |

So daily is about $17 a month, monthly under $1. Hetzner's started-hour billing is about half of it. The claude turns (16 a run, about 600 output
tokens each) count against the lab account's plan, not dollars. Once Phase 1 records each box's
real lifetime, the dry run's estimate uses measured minutes instead of the 10-minute guess.

`smoke`: docker only. `full`: `standard` plus every catalog size the provider offers at its default
location, which is several times the cost and meant for a monthly run.

Constraints the matrix inherits: Daytona's size is fixed at bake time on the snapshot path, and
E2B's template carries its size, so both have one size until a second base is baked (open
question 4); DigitalOcean's base snapshot lives in nyc3 only; the Hetzner base is amd64, so no CAX
cells; Vercel runs in iad1 only.

## Cleanup guarantees

A run must never leave cloud resources behind. In order of defense:

1. **Journal first.** A cell's row (with its deterministic box name) is written before
   `hub.create`; the job id and box id are written as soon as they exist.
2. **`finally` destroy.** Every cell, whatever happened (create failed, a wait timed out, the run
   was cancelled), ends in `hub.destroy(boxId)`, retried 3 times with backoff. A create job still
   running at the cell deadline (20 min) is cancelled, and the box it produced, if any, destroyed.
3. **Sweep after each run.** The provider backends' `list()` is matched against the run's journal
   and the `bl-` name prefix (or the provider's label where the backend sets one); every match not
   already destroyed is destroyed. This catches a create that died after the provider made the
   server but before the hub recorded it. Phase 1 verifies, per backend, that the box name reaches
   the provider resource (Hetzner server name, DigitalOcean droplet name, Daytona label, E2B
   metadata, Vercel) and adds a label where it does not.
4. **Sweep at hub start.** A run left `running` by a hub crash is marked `interrupted` and its
   cells go through steps 2 and 3.
5. **Report leaks loudly.** A destroy that keeps failing marks the cell `leaked` with the error and
   the run `done (1 leaked)`, which `agentbox bench ls`, the Benchmarks page and the hub log show,
   and the next sweep retries it.
6. **Never touch anything else.** The sweeper destroys only resources that match both the lab
   prefix or label and a journaled run of this hub; a user box is never in the journal.
7. **Bounded.** One run per hub, the pool and per-provider caps above, and a run deadline (2 h)
   after which no new cell starts.

## The secret's lifecycle

- **Mint:** the owner, once: `openssl rand -base64 32`.
- **Site:** `BENCH_LAB_TOKEN` on Vercel, Production only (preview deploys answer 503). The route
  also accepts `BENCH_LAB_TOKEN_NEXT` when set, so a rotation never drops a post.
- **Hub:** `AGENTBOX_BENCH_LAB_TOKEN` in `~/.agentbox/secrets.env` (0600) on the control box, set by
  `agentbox bench token set` (reads stdin, writes the file, never echoes) or by hand. Never in
  `config.yaml`, never in a URL, never in a log line, a job log, an API response or the Benchmarks
  page (which says only "lab token: set" or "not set"). Read at send time, so no restart.
- **Use:** only as the `Authorization: Bearer` of `POST`/`DELETE /api/bench/lab`, over https (http
  only to localhost for tests).
- **Rotate:** set the new value as `BENCH_LAB_TOKEN_NEXT`, update the hub, promote it to
  `BENCH_LAB_TOKEN`, clear `_NEXT`.
- **Revoke:** remove it from Vercel; every post is 401 at once. Bad runs already stored are removed
  with `DELETE /api/bench/lab/<runId>`.
- **Leak impact:** someone with the token can post fake lab runs. The schema, the catalog allowlist
  and the row caps bound what they can put on the page; rotate and delete their runs.

## Decisions (2026-11-29)

The owner approved the plan and answered its open questions:

1. **Lab hub:** the Hetzner control box. Lab tokens/s and API errors for the docker cell are from
   its one Hetzner IP in Germany; every cloud cell is from that provider's own egress.
2. **DigitalOcean billing unit:** checked in Phase 1: per second with a 60-second minimum
   (docs.digitalocean.com/products/droplets/details/pricing). The cost table above uses it.
3. **Lab project:** a hub-owned local folder through the file queue, as planned. A tiny public repo
   through the clone worker only if the file queue does not drain on a control box.
4. **Daytona and E2B:** one size each for now (no second baked base).
5. **Ranking bars:** each provider's default size when it has data.
6. **Names:** `/bench/users` and `/bench/<provider>/users`, not `community`; the page calls the
   source "user data".
7. **Plugin providers:** no page, except islo, Sprites and Tenki (later reversed by the owner for
   these three). A backlog note for the rest.
8. **Schedule:** `off` by default; the owner turns it on, then daily.
9. **Lab window ends today** (owner, after Phase 1): the lab part of every page reads the 30 days
   ending today, not yesterday, so a lab run shows on `/bench` the day it is posted (the site's
   `labWindow`, changed in #551). With it, the DigitalOcean line of the cost table is per second
   with a 60-second minimum (decision 2), about $0.03 a run instead of $0.17.
10. **The lab is owner-only** (owner, during Phase 2): the whole lab, not only its schedule, sits
    behind `AGENTBOX_BENCH_LAB=1` (env or `~/.agentbox/secrets.env`), with nothing about it in the
    public docs. See "The owner-only switch" above.
