# Usage dashboard — backlog

Open items found while building the phases of
[`usage-dashboard-plan.md`](./usage-dashboard-plan.md). Newest phase first.

## From Phase 6 (share from the hub)

- **A lost `share.json` means shares can't be deleted.** The delete secret lives only
  there (and in a salvage file if saving failed). Back it up; otherwise a share is
  removed by a manual SQL delete plus `revalidatePath`.
- **Shares from before an endpoint change** keep the endpoint they were posted to, so
  Delete still reaches the right site; a preview deployment whose database was reset
  answers 404, and the hub then forgets the share.
- **A salvaged record is not read back.** When `share.json` can't be written after the
  site stored a share, the record goes to `share.json.share-<id>.json` and the error
  names it, but `list` and `rm` read only `share.json`: move the record into its
  `shares` array by hand, or delete with curl and the secret.
- **A version-1 `share.json` (handle claims) is replaced on the first write.** Its claim
  secrets have no use once the handle namespace is gone, so nothing migrates them.
- **The schema refuses to drop handle-keyed rows.** If the old `shares` table is not
  empty, every POST and page load fails until the rows are migrated or dropped by hand
  (production was verified empty before this change).
- **No update of a posted share.** A new share is a new id; delete the old one.
- **The display name can still mislead.** It is plain text with the handle's old
  character rule, shown as "shared by …" and in the page/OG title, and nothing
  verifies it. Without a namespace it no longer claims a URL, and the person posting
  a link is the one vouching for it, but a link preview can still read
  "torvalds's coding agents". Dropping it, or showing it only on the page and not in
  the OG title, are the options if that matters.
- **The preview is built once.** The dialog renders the share of the window at the
  moment it opens; the post rebuilds it, so a turn finished in between can move a
  number by a minute's work. Posting the previewed share instead would make them
  identical but let the browser send any schema-valid body.
- **The dialog follows the hub's light-only theme** (see Phase 3: the hub has no
  dark tokens yet). It uses the hub's own tokens, so it needs nothing when they land.
- **Live check was against a local `next dev`**, not a Vercel preview: previews sit
  behind Vercel login and the box has no bypass token. Repeat it once against the
  preview (`share.endpoint=https://<preview>/api/share`) or production after the
  Neon setup.

## From Phase 3 (the hub Usage page)

- **The default window is the last 30 days**, to match the tray's header pill
  (hours saved over `since=30d`). The mockup's ranges have no 30-day option and
  select "This month"; the page adds **30 days** (`RangeId` `30d`) and opens on it.
  The stats endpoint names a window with no `range` by its length and start: a
  window from the 1st is `month`, any other up to 31 days `30d` (so `agentbox usage`'s
  default reads "Last 30 days", not "November so far").
- **The hub has no dark theme.** `ThemeProvider` is light-only and the hub defines
  no `.dark` tokens, so the view's dark styles (checked by forcing `.dark`) show on a
  light shell. When the hub gets a dark theme, the page needs nothing more.
- **Instrument Serif is not loaded in the hub.** The view's italic accents fall back
  to Georgia; the hub self-hosts only IBM Plex. Add the font file under `app/fonts`
  if the serif matters.
- **The Recently merged feed and session titles are still empty / generic** (the
  Phase 2 items): the page passes nothing extra yet.
- **Agent logos are still duplicated** between the hub and `usage-view`.
- **"This month" is computed from the browser's clock.** The page sends the month's
  first and last day; a browser clock past midnight on the last day of a month, ahead
  of the hub's, asks for a `since` in the hub's future and gets a 400 until the hub's
  day turns. The rolling ranges send no `until` and are safe. A `since=month` form on
  the endpoint would remove it.
- **`range.id` gained `30d`.** A client that decodes `range.id` with a closed enum
  (the tray, an older agent-box.sh share endpoint) must accept it; deploy apps/web
  before hubs share a `30d` window.
- **CSV is per day only.** Sessions, boxes and projects are not exported; the token
  breakdown has its own view but no export.

## From Phase 4b (usage contributions to a remote hub)

- **"Sync this PC" button**: the Usage page (Phase 3, #494) is merged but has no
  button yet. Add one on the local hub's page that calls
  `POST /api/v1/usage/contributions/sync` and shows its `status`, shown only when a
  remote hub is configured (`no-remote` hides it).
- **The shared API key may post under any machine id.** A device token can only
  send its own id (the route checks it), but a PC on the shared `hub setup` key is
  trusted for any id, and 64 made-up ids would fill the store.
- **A box run that started before the periodic window keeps its stored end.** The
  PC's 35-day read cannot see the start row of an older run, so the stored run is
  kept as it was at the last full push (box-hours undercount until the next year
  push, at hub start or `?full=1`).
- **No subscription view of PC rows.** A contribution carries no account (an
  account name is free text), so `?subscription=` shows the control box's rows
  only. Sending a hash of the account would allow it.
- **PC boxes read by id, and no project split.** Names and project keys stay on the
  PC by design; the control box's boxes table, Gantt labels and "by project" split
  show a PC box by its id and leave its rows out of the project split.
- **`runningNow` ignores PC boxes.** The live counter is the control box's own
  ledger; a PC box running now is in the box-hours (its run ends at the push
  time) but not in "running now".
- **Day buckets are the PC's zone.** Tokens and shipped counts travel per local day
  in the PC hub's zone and land at noon of that day; a reader in a zone more than
  12 hours away moves them by a day. Intervals and box runs are exact.
- **File store.** Contributions are JSON files on the control box's disk, read
  whole on each stats miss (memoized 10 s). A postgres control box would want a
  table; a year of a busy PC is a few MB.
- **Removing a PC.** There is no route to drop one machine's contribution; delete
  `~/.agentbox/hub/usage-contributions/<machineId>.json` on the control box.

## From Phase 4a (flush on stop/pause, materialize)

- **Codex, opencode and pi sessions are not materialized.** Claude only
  (`MATERIALIZED_AGENTS`). Codex keeps date folders with no project key, pi a
  `--<path>--` key, opencode a sqlite store; each needs its own host layout.
- **A box session resumed on the PC keeps its new turns local.** The copy is left
  alone once claude appends to it, and the host-session watcher skips it, so the
  PC-side turns never reach the hub. Shipping them would need the watcher to send
  only the bytes past the materialized offset under the box session.
- **A rewrite of our own copy is a check then a `rename`.** A new copy is
  `link`ed (fails if claude created it meanwhile) and an append is checked on the
  open handle, but replacing a copy whose hub file changed generation (the box
  rewrote it) leaves a short window between the check and the rename.
- **A re-created copy gets a fresh mtime**, so the resume picker shows an old box
  session as recent, and claude's cleanup deletes it again 30 days later (the
  daily pass writes it back). Setting the mtime to the session's last turn would
  make the cleanup delete it at once.
- **A box whose project folder the hub does not know is not materialized** (a
  control box's box, a destroyed box from a repo with no checkout reported). The
  remote-hub case is Phase 4b's.
- **The cloud keepalive's idle pause does not flush.** ctl ships every 30 s and
  the pause comes after minutes of idle, so only a memory write in the last 30 s
  of an idle box could be missed.
- **A stop or pause flush ships opencode rows before they settle.** The final
  pass ignores the row cursor's settle wait (as the destroy's flush always has,
  see the agent-history backlog). A row that changes after the resume is written
  again, so the history holds both versions.
- **A stop/pause flush that times out keeps running.** Unlike a destroy, it is
  not settled (the box comes back, so its reads must go on); the relay's next
  pass for that box waits behind it.
- **Autopause flushes transcripts, not the in-box pass.** The relay's read covers
  claude/codex/pi transcripts; opencode's row cursor and memory run in the box's
  own 30 s loop, which the pause freezes until the box resumes.

## From Phase 5 (agent-box.sh share endpoint and page)

- **Owner setup before it works in production**: add Neon to the Vercel project
  (`DATABASE_URL`) and set `SHARE_IP_SALT` to a random secret. Until then the
  endpoint answers 503 and `/s/<id>` 404s; `/s/example` works without either.
  Run `DATABASE_URL=… pnpm --filter @agentbox/web db:migrate` once at setup: the first
  POST also creates the tables, but two cold functions doing it at once can race.
- **404s are cached too.** `/s/<id>` is ISR with no expiry, so a request for an id
  caches its 404 (the POST revalidates a new id's path anyway). `proxy.ts` refuses
  malformed ids uncached, but a crawler guessing well-formed ids still fills the ISR
  cache with 404 entries; a firewall rule on `/s/*` request volume would bound it.
- **Provider marks are copied a third time** into `apps/web/lib/share/og.tsx` (satori
  needs plain SVG and usage-view's `ProviderLogo` is client code). The e2b mark is three
  bars there, since satori does not render SVG text. If usage-view exported its marks
  as data (bg + SVG children) from the non-client entry, the OG image could import them.
- **The rate limit counts by the IP Vercel reports** (`x-real-ip`, else the first
  `x-forwarded-for`). A hub behind one NAT shares the limit with its neighbours; 10
  shares an hour is plenty for one person.
- **Refused deletes are not counted.** A wrong delete secret costs one indexed read and
  writes nothing (a 256-bit secret is not guessable). A Vercel Firewall rule on
  `/api/share/*` is the throttle for that.
- **The DB tests need a Postgres.** `apps/web/test/share.test.ts` runs against
  `SHARE_TEST_DATABASE_URL` and skips without it, so CI does not run the id, delete,
  migration and rate-limit tests. A `postgres` service container in the CI job
  would.
- **Unfurl checks with the real validators** (X card validator, LinkedIn post inspector,
  a Slack paste) need the production domain; done locally only against the rendered PNGs.

## From Phase 2 (the stats API)

- **The feed of merged PRs is empty.** `FeedItem` needs a title, and the ledger
  holds no free text, so `buildUsageStats` drops every merge from the feed
  (`feedTotal` still counts them). The hub page (Phase 3) could fetch the titles
  of the last few merges from GitHub, or the workspace timeline where one exists.
- **Session titles are not passed.** Manager sessions are named "N boxes, <date>";
  the page phase should pass `sessionTitles` from `GET /api/v1/managers`.
- **No postgres history store yet.** The span and token queries are plain SQL
  window functions and `CASE`, so a postgres `HistoryRepo` can run them as they
  are, but history is sqlite-only today (a control box keeps `history.db` too).
- **Box-hours start at the read.** The read reaches a year plus one window back. A
  box whose first row in it stops it counts nothing before that stop (it may have
  been stopped for months), and one with no row in the read is not counted, so a
  box left running for over a year undercounts. `runningNow` is the boxes whose
  newest lifecycle row is a running one, so a resume the ledger missed (see the
  Phase 1 item) reads as not running.
- **A share's zone must be one agent-box.sh also lists.** `isTimeZone` checks the
  runtime's own `Intl` list, which differs a little between ICU versions (an alias
  such as `Asia/Kolkata` is `Asia/Calcutta` on Node 24). The hub canonicalizes the
  zone it is given; the share endpoint (Phase 5) should map a zone it does not list
  to `UTC` rather than refuse the share.
- **A purged session that is shipped again** recomputes its spans from the first
  remaining turn on; a purged span that overlaps the new turns loses its purged
  part. Rare (a transcript has to come back after 90 days).
- **Ledger rows of one millisecond come back in id order.** `list` orders by
  `at, id`, and ids are random for rows with no source key, so a pause and a
  resume in the same millisecond can read reversed (box-hours then miss a
  zero-length run; harmless). An insertion sequence column would fix it.
- **Sessions purged before the spans migration have no hours.** Their turns were
  already gone when `history_spans` arrived; only sessions purged afterwards keep
  their intervals. Tokens are unaffected.
- **New turns reach the dashboard within a minute.** Spans are refreshed by the
  history service's minute sweep (and a background backfill at start), not on the
  read, so a turn taken seconds ago is not in the stats yet. One session with
  millions of turns would still block one batch; split a session's refresh if that
  shows up.
- **A ledger read stops at 50 000 rows of one millisecond.** `list` has no cursor
  past `at`, so a page entirely inside one millisecond cannot be stepped over. Only
  a bulk import could write that.
- **`agentbox usage` and `usage tokens` read windows differently.** `usage` takes
  local days (`--until` included) or `<n>d`/`<n>w`; `usage tokens` keeps ISO times
  and durations (`24h`, `all`) with `--until` excluded, as before.
- **Spans are cut at one idle gap.** `history_spans` is computed at the 10-minute
  default; `usageSpans` refuses another gap. A configurable gap would need a
  recompute of every session.

## From Phase 1 (activity ledger)

- **Resumes that bypass the hub routes are not recorded.** The ledger has
  `box.paused` from the hub's pause route, docker autopause and the cloud
  keepalive's idle pause. A box woken any other way gets no `box.resumed`: an
  e2b sandbox auto-resuming on inbound traffic, or a paused docker box unpaused
  by something other than `POST /boxes/{id}/resume`. A `start` on a paused box
  resumes it but is recorded as `box.started`. Box-hours (Phase 2) count any running row after a stop, pause or failure
  as the start of a run, so `box.started` after `box.paused` works; a state change
  from the box status loop is still not read.
- **A push's stat comes from the ref update git prints.** Every push path
  (hub route, relay docker, relay cloud, scratch repo) measures from the old
  tip in git's own `a1..b2  src -> dst` line, so nothing is read before a push.
  If that line is missing (a quiet push, or output from a git that words it
  differently), the row is written without counts rather than counting the
  whole branch. A push git reports as up to date is still a row, with no
  counts; Phase 2 counts commits, not rows.
- **An old in-box ctl does not mark a hub-route push it reports itself.** A
  direct or leased box running an image from before this change sends
  `git.pushed` without `hostInitiated`. Both rows are then keyed
  `push:<box>:<tip>`, so one survives, but it may be the box's (actor `box`)
  instead of the hub's.
- **`hostOnly` pushes are counted rows.** A `push --host-only` landing is
  recorded with `hostOnly: true`. Phase 2 counts a host-only landing only when no
  published push of the same box follows it, so the same commits never count
  twice.
- **Backfilled rows carry less.** A workspace timeline has no provider or
  account, and its repo is the workspace project's (or the PR's). Destroyed
  boxes' rows can't be enriched afterwards.
- **A Store-only box (a PC's box on a control box) has no account.** The context
  comes from its registration: name, origin, and `backend` as the provider.
- **The PR sweep covers GitHub repos only, for 30 days.** It polls
  `gh pr list --repo` for every repo with a box branch in the ledger whose PR is
  not merged or closed yet. A box branch older than 30 days drops out of it.
- **The ledger is never trimmed.** It is one small row per event (a busy month is
  a few thousand rows). If it grows, add a retention sweep like history's.
- **A laptop with a control box configured writes its own boxes to its own
  ledger.** The control box's boxes are in the control box's ledger. Merging the
  two is Phase 4's job (the laptop's stats fetch the control box's and merge).
- **`box.failed` carries no reason.** Deliberately: the ledger holds no free text
  (the share snapshot must not leak any). The create job's log has it.

## From the `packages/usage-view` work (Phase 2 package half, Phase 3 components)

- **Box-hours vs agent-hours in the daily chart.** The mockup's "Box-hours" metric on the
  daily chart, the punchcard and the providers card is drawn from agent-hours (active
  intervals), because those are what split by agent and provider. Box-hours (ledger
  running time) is only the KPI card and `daily[].boxHours`. If the ledger gives
  per-provider box-hours, the providers card could offer both.
- **Wall "tasks".** The mockup's wall tooltip had "Tasks done"; there is no task count in
  `UsageStats` yet. Add one when workspace tasks reach the ledger.
- **Forecast.** The hatched forecast bars use the average per day so far. A weekday-aware
  pace would be closer for windows with quiet weekends.
- **Agent logos are duplicated.** `packages/usage-view/src/components/agent-logos.ts` is a
  copy of `apps/hub/components/agent-logos.ts`. Once the hub depends on `usage-view`, the
  hub should import `AGENT_LOGOS` from it and drop its copy.
- **Provider marks are stand-ins.** As in the mockup: a round brand-colour mark per
  provider (plus new ones for digitalocean, host and other). Swap in the real logo files
  when they are added to the design repo.
- **Session titles.** `buildUsageStats` names a manager session from `sessionTitles`
  (by manager id), else "N boxes, <date>". The hub has to pass the manager session's title
  (from `GET /api/v1/managers`) for the table to read like the mockup.
- **Range control and header actions.** `UsageView` takes `onRangeChange` and an
  `actions` slot (subscription filter, Export CSV, Share); the hub page wires them in the
  page phase. The CSV export itself is not built.
- **Leaderboard click-to-filter.** The mockup's "Click a row to filter the page" is not
  implemented; it needs a filter parameter on the stats endpoint.
- **Share keeps fewer details than the page.** `toShare` keeps 62 days of the daily
  chart, the 3 Gantt days, the 16 busiest lanes a day (neighbouring intervals merged
  down to 8) and 10 sessions, so a maximal share fits 64 KB. If shares need more,
  drop a column (per-provider splits) before raising a limit, and rerun the
  maximal-share size test.
- **PR titles come from the workspace timelines.** The activity ledger stores a PR's
  repo, number and url only, so "Recently merged" takes the title and line counts from
  any workspace `timeline.jsonl` that saw the PR, else names it by its head branch. A
  PR merged outside every workspace has no title or line counts. A `pr_title` column
  (plus additions/deletions) on `activity_events` would fix it at the source; the store
  has no migration step yet, and old rows would still need the timeline join.
  On a PC whose workspace store lives on a remote control box, this hub has no
  timelines to read, so its PRs fall back to their branch names too.
- **The share still carries a year of wall data.** The page draws only the last 30
  days, but `toShare` keeps the full wall (the hero's pixel background reads 30 weeks of
  it). Trim it to what the page draws if the hero stops needing it.
- **Share dialog at 390 px scrolls sideways a little.** The preview's content is wider
  than the dialog on a phone; the controls still fit.
- **Busy spans: openclaw heartbeats.** openclaw's periodic heartbeat prompts are stored
  as typed prompts (`auto = 0`), so a heartbeat answered with `HEARTBEAT_OK` counts its
  short turn. Classify them in the openclaw parser (its heartbeat prompt or the
  `HEARTBEAT_OK` reply) and bump its parser version.
- **Busy spans: purged sessions keep old-rule spans.** A session purged before the
  busy-spans rule has no turns left to recompute, so its spans still bridge waits under
  10 minutes. Windows that reach back before the rule read slightly high, and the
  "vs previous window" deltas compare the two rules until those windows age out.
- **Busy spans: PCs on an older hub.** A control box merges the intervals each PC pushes
  as they come. A PC still on a hub before the busy-spans rule sends old-rule intervals
  (waits under 10 minutes bridged), so its hours read high on the control box until it
  upgrades.
- **Cost: other PCs' tokens are unpriced.** A usage contribution (`UsageContribution`
  v1) carries a day's token total per box, with no model and no kinds, so a control
  box counts other PCs' tokens as unpriced ("other PCs (totals only)") rather than at
  API prices. Carrying `model` and the four kinds needs a contribution v2 (the schema is
  strict, so an older control box would refuse the new fields) and a migration.
- **Cost: Claude cache writes at the 5-minute rate.** The claude parser stores one
  `cache_write_tokens`; its transcripts split it by TTL (`ephemeral_5m` / `ephemeral_1h`,
  1-hour at 1.6x). Store both to price 1-hour writes right.
- **Cost: Claude Max has no plan price.** `subscriptionType` is `max` for Max ($100)
  and the older Max 20x ($200); the credential's `rateLimitTier` may tell them apart.
- **Cost: ChatGPT plans have no plan price.** chatgpt.com/pricing shows no amounts to
  a fetch; add the rows from a page that does, with their date.
