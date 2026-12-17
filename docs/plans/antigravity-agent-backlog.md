# Antigravity (`agy`) agent: backlog

Live list for [`antigravity-agent-plan.md`](./antigravity-agent-plan.md). Items found while
working a phase go here, not into the phase.

## Open from Phase 0

- **Items 8-9: done (pass on Hetzner, 2026-12-17).** Items 10-11 (Remote Control, the App over
  SSH) are still owner and host steps, listed under "Open: host steps" in the plan.
- **Re-bake hetzner bases made before the allowlist.** A base baked from the old exclude list
  carries the host's `jetbox_summaries_proto.pb` (summaries of past conversations) and
  `jetski_state.pbtxt`; `prepare --provider hetzner --agents antigravity` again replaces it.
  Same for any other cloud base or checkpoint taken with the old sync.
- **A forced token refresh in two boxes** (item 9 ran without one). Low risk: the refresh
  token does not rotate.
- **Allowlist entries are guesses for files agy has not written here** (`keybindings.json`,
  `hooks.json`, `mcp_config.json`, `AGENTS.md`, `skills/` under `antigravity-cli/`), taken from
  names in the 1.6.0 binary. A config file agy adds later is not synced until it is listed.
- **API-key mode not measured.** No `GEMINI_API_KEY` in the box. Item 8 covers it.
- **`agy login --no-browser` gives up after 5 minutes** waiting for the code. Phase 1 says so
  before the URL; a retry is re-running `agentbox antigravity login` (no auto-restart yet).
- **Terms consent: decided (owner, 2026-12-17), can still change.** `agentbox antigravity
  login` runs agy's own onboarding once after sign-in (ToS shown, never pre-accepted);
  `onboarding.json` is never seeded or synced (`cache/` is excluded). It lives in the docker
  volume after that. Open: a CLOUD box has no `onboarding.json` (the backup carries only the
  token), so its first TUI start shows the screens again in the box; and a `-i` queued cloud run
  would sit on them. Fix candidates: carry `onboarding.json` the user produced (not a
  synthesized one) beside the token in the backup, or detect and warn before a queued run.
- **Credential is two files: done in Phase 1** as `credential.companions` (core), created by the
  launch prelude when the token exists and by the cloud stager. Additive optional field on a
  type the provider SDK re-exports: republish the SDK with the next release.
- **`freshness` for RFC 3339 expiries.** Not needed now (refresh token does not rotate), but
  the rule only reads ms-epoch numbers. Revisit if item 9 shows rotation.
- **`liveReload`** not measured: does a running `agy` pick up a rewritten token file? Matters
  only for hot-switching accounts.
- **`title` payload `transcript_path` is wrong** in 1.5.32 and still in 1.6.0 (points at
  `~/.gemini/antigravity/`, the app's dir). Phase 2 derives it from `session_id`; recheck on upgrades.
- **Agent mode `auto` is the default** and needs the terminal sandbox; inside a box it falls
  back to default mode (the notice shows on first run). With `--dangerously-skip-permissions`
  this does not matter; check that `-i` queued runs never stop on the sandbox prompt.
- **Undocumented env vars seen in the binary** (not relied on): `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`
  (for a box that does have D-Bus, e.g. a desktop vz guest), `AGY_CLI_TOKEN_SEEDED`,
  `AGY_CLI_HIDE_ACCOUNT_INFO`, `AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX`.
- **Binary size.** 334-355 MB unpacked: adds that much to the derived image and to every cloud
  bake; worth noting in the docs.

## Open from Phase 1

- **No named accounts in v1** (`accountKinds` unset): one Google login per hub. The account
  layer's per-account volumes and the fan-out keyed by account would need the two-file
  credential and the non-`~/.agentbox-creds` path handled first.
- **The version pin can only refuse** (`antigravity.version`, PR #778 review): Google's manifest
  serves only the newest build (`?version=` is ignored, per-version manifest URLs 404, measured
  2026-12-17 when it moved 1.5.32 -> 1.6.0), so a pin that is not the newest fails the install
  instead of installing it. Installing an old build needs a URL source Google does not publish.
- **The sha512 comes from the same manifest** as the URL: it catches a corrupt or truncated
  download, not a tampered manifest. No signature is published to check against.
- **No brand mark** in the hub (`icons.tsx` falls back to the box glyph) or the usage view.
- **Tray:** the tray's agent lists (create panel, per-box agent menu) don't know `antigravity`;
  update them with the release that ships this (see `../agentbox-tray/CLAUDE.md`).
- **Not a workspace manager agent** (`MANAGER_AGENT_NAMES` unchanged): running agy on the host
  as a manager is untested.
- **A credential volume backend would shadow `~/.gemini`.** `cloudMountPath` is the config root
  so the seed extracts in place; no built-in cloud backend mounts credential volumes today
  (only the mock does), but a plugin backend implementing `ensureVolume` would mount the
  `antigravity/` subpath over `~/.gemini`. Gate the mount on `cloudMountPath` under
  `BOX_CREDS_DIR` if one appears.
- **A volume with no login is seeded once** from the `~/.agentbox` backup or a Linux host's
  token (`seedVolumeLoginIfMissing`, tar `--skip-old-files`); a later host re-login does not
  replace a volume login, `agentbox antigravity login` does.
- **API key needs a settings edit:** `"modelProvider": "gemini"` in the user's `settings.json`
  (agy ignores the env alone). Since the PR #778 review the key counts as a sign-in only with
  that setting. Could ride the box `--settings` when only the key is present (not done: a box
  with both would then lose OAuth unless the token's presence is checked in the box).
- **Resume on the shared docker volume: done in Phase 2.** ctl keeps the id the `title` command
  reports in `~/.local/state/agentbox/antigravity-session` (per box); a restart runs
  `agy -r <id>` when that conversation's transcript exists (live: stop/start of a shared-volume
  box ran `-r` with its own id). Without a pointer (an image from before Phase 2) it still falls
  back to `-c` only off the shared volume.
- **First-run screens on cloud boxes: done (owner, 2026-12-17, "Yes, carry it").** The user's
  own `cache/onboarding.json`, written by agy when they finished the screens in
  `agentbox antigravity login`, is copied from the volume to
  `~/.agentbox/antigravity-onboarding.json` (only with `onboardingComplete: true`) and staged
  with the token. AgentBox never writes one. A box without it refuses an unattended start
  (`unattendedStartRequires`: `-d`, queued `-i`, the hub worker's cloud path) with a message to
  attach and finish them. Not live-tested on a cloud box (Phase 0 items 8-9).
  The relay's live credential fan-out still carries only the token, so a cloud box created
  before the user finished the screens gets `onboarding.json` only when recreated (or by
  attaching and finishing them there).
- **The hub worker's docker path** starts sessions through `_run-queued-job`, which carries the
  check; a future hub path that calls `startSession` directly must call
  `assertDockerUnattendedStartReady` too.
- **`binary` on the cloud launch paths is the agent id.** The launcher execs
  `resolveAgentSpec(id).binary`; antigravity is the first agent whose binary differs from its id.
- **No hub in a box for the queue:** the live `-i` check ran `_run-queued-job <id>` by hand.
- **Pre-existing:** `sandbox-cloud` `renderAgentEnvFile` round-trip test fails in this box with
  or without this branch.
- **Live status, history: done in Phase 2.** Teleport: later phases.

## Open from Phase 2

- **The title command replaces the user's own** `title` (box only, through `--settings`). A user
  `title`/`statusLine` command could be chained (run it and print its output), not done.
- **No `error` state.** The title payload has no failed-turn state; a turn that ends on an API
  error reads `idle`. The transcript's `ERROR_MESSAGE` lines reach history as `api-error`
  records; a line saying `(attempt N)` is recorded as a retry (`fatal: false`). A final failure's
  shape is not measured: if agy's last attempt before giving up also says `(attempt N)`, a
  failed turn counts as retried (review finding). Measure on a transcript where agy gave up,
  then mark the last attempt of a turn with no later `PLANNER_RESPONSE` fatal.
- **No hooks.json.** Nothing needs a hook (the title payload carries state, waiting and the
  session id; `SessionStart` fires only at the first prompt), so the user's `hooks.json` is
  never touched. If a later release reports approvals through a hook, merge into it by group
  name, never replace it.
- **Session title is the first prompt.** agy's generated `conversation_title` is in the title
  payload only (it is the pane title), not in the transcript, so history shows the prompt.
  Could be reported through ctl as a `meta` title if wanted.
- **agy wraps every prompt** in `<USER_REQUEST>` plus `<ADDITIONAL_METADATA>` /
  `<USER_SETTINGS_CHANGE>` blocks (1.6.0); the parser keeps the `<USER_REQUEST>` body. Recheck
  on upgrades.
- **Cloud bases carry no baked copy** of `antigravity-agentbox-state.cjs` (the VPS install
  scripts don't install pi's extension either): the `seeds` upload fallback puts it in the box
  from the CLI's `runtime/_shared/` at create/start. Not live-checked on a cloud box in this phase.
- **Usage on the first prompt includes agy's own context** (~11.5k input tokens for a short
  prompt: system prompt and tools). Counted as reported.
- **`transcript.jsonl` is append-only: measured (PR #780 review, 1.6.0).** agy also writes
  `logs/chunks/transcript/NNNNNNNN.jsonl`, cut at exactly 102400 bytes, mid-line. In a
  290-line, 117 KB session (two chunks) `transcript.jsonl` kept its inode, never shrank, and
  was byte-equal to the chunks joined, so it is the file to ship. Recheck on upgrades.
- **`step_index` keeps counting across `-r`** (measured: a resumed conversation went on from
  5), so usage rows key on it; a line without one keys on its byte offset.
- **Cloud live status needs a re-prepared base** (coordinator, Hetzner, base from
  2026-12-06): the status script arrives through the upload fallback and the old ctl takes
  `agent-state antigravity`, but its status reporter (`BAKED_AGENT_SESSIONS`) never publishes
  it, so `agentStatus` stays `{}`. ctl is part of every cloud base's fingerprint, so a base
  from before this change reads as stale and `agentbox prepare --provider <name> -f` re-bakes
  it (docs say so). `prepare -f --agents antigravity` alone rebuilds only the layer on the old
  base, so the box keeps the old ctl.
- **Cloud history not shipping (coordinator, Hetzner box agyh5): not reproduced.** A box from
  the same antigravity snapshot (470483374, ctl at af501a75a) created from this branch's hub
  shipped its session (`agentbox sessions` listed it, `history flush` found the file) and
  showed `antigravity:idle` in `agentbox ls`. The dot-dir path is not the cause: the real ctl
  shipper ships `brain/<id>/.system_generated/logs/transcript.jsonl` from a fixture tree
  (`packages/ctl/test/history-antigravity.test.ts`). Since live status was also missing for
  claude on another box there, the likelier cause is the hub those boxes report to.
- **Cloud live status missing for every agent** on the coordinator's hub (claude on lab-120
  too): pre-existing and outside this PR; cloud live status for agy depends on it.
- **A pointer cleared while agy runs is not resumed** (PR #780 review). With the `-tracked`
  marker a missing pointer reads as "the user quit agy", so `-c` is not used. Every report
  with a session rewrites the pointer, so a late probe's clear lasts only until agy's next
  state change; a box stopped inside that window restarts without agy.
- **`--ack` on older ctl:** a ctl baked before the flag rejects it; the script then sends the
  report again without it, which cannot tell a failed delivery (the old behaviour).
- **Pre-existing, all agents:** a restart (`agentbox stop`/`start`) relaunches with the
  skip-permissions flag from config even when the box was created with
  `--no-dangerously-skip-permissions` (seen live on agy).

## Later (from the plan)

- Host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts, `agy --hub` (web UI on
  4400) on the box web URL.
