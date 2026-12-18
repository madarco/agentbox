# Antigravity (`agy`) agent: backlog

Live list for [`antigravity-agent-plan.md`](./antigravity-agent-plan.md). Items found while
working a phase go here, not into the phase.

## Open from Phase 0

- **Items 8-11: done (8-9 on Hetzner; 10-11 by the coordinator, 2026-12-17, recorded in the plan).** Items 10-11 (Remote Control, the App over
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
- **`liveReload`: measured in Phase 5, no.** A running agy kept its in-memory token after the
  file was replaced (by rename) with one whose access and refresh tokens were invalid; a fresh
  agy on that file failed with `invalid_grant`. So a switch restarts agy.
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

- **Named accounts: done in Phase 5** (see "Open from Phase 5").
- **The version pin can only refuse** (`antigravity.version`, PR #778 review): Google's manifest
  serves only the newest build (`?version=` is ignored, per-version manifest URLs 404, measured
  2026-12-17 when it moved 1.5.32 -> 1.6.0), so a pin that is not the newest fails the install
  instead of installing it. Installing an old build needs a URL source Google does not publish.
- **The sha512 comes from the same manifest** as the URL: it catches a corrupt or truncated
  download, not a tampered manifest. No signature is published to check against.
- **Brand mark: a neutral glyph (Phase 3).** Google's brand terms allow its logos only with
  permission, so the hub shows an orbit glyph (`icons.tsx`) and the usage view its colour swatch.
  Swap in the real mark if Google grants it.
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
- **Session title: done in Phase 3.** The title command appends agy's generated
  `conversation_title` to `brain/<id>/.system_generated/agentbox-title.jsonl` (only when it
  changes, only once the transcript exists); the history shipper tails it beside the transcript
  and the parser makes each line a `meta` title.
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
- **Cloud boxes need the hub they report to on this version.** agy's live status and history
  on a cloud box come through the hub that box registered with (a control box, when one is
  configured), not the hub that only lists it. A hub without antigravity in its registry
  answers `history.config` without agy and publishes no agy status. On the coordinator's
  Hetzner run the boxes reported to a control box with older code; a box against this
  branch's hub shipped its session and showed `antigravity:idle`. The real ctl shipper ships
  agy's dot-dir path (`packages/ctl/test/history-antigravity.test.ts`).
- **A pointer cleared while agy runs is not resumed** (PR #780 review). With the `-tracked`
  marker a missing pointer reads as "the user quit agy", so `-c` is not used. Every report
  with a session rewrites the pointer, so a late probe's clear lasts only until agy's next
  state change; a box stopped inside that window restarts without agy.
- **`--ack` on older ctl:** a ctl baked before the flag rejects it; the script then sends the
  report again without it, which cannot tell a failed delivery (the old behaviour).
- **Restart skip-permissions: fixed in Phase 3, all agents.** The create records the choice
  per agent (`BoxRecord.skipPermissions`, carried on the relay registration and the Box payload),
  and every relaunch (start/unpause/recover, the dashboard, the hub's agent restart, an explicit
  `agentbox <agent> <box>`) applies it; a flag given on the relaunch still wins. A box created
  before this records nothing and keeps the old behaviour (config default).

## Open from Phase 3

- **`error` state: done in Phase 5.** See "Open from Phase 5".
- **First-run acceptance in docker volumes: done in Phase 5.** A volume with no
  `cache/onboarding.json` is seeded from `~/.agentbox/antigravity-onboarding.json`, else a
  Linux host's own `~/.gemini/antigravity-cli/cache/onboarding.json` with
  `onboardingComplete: true`; the cloud stager reads the same two sources.
- **`agentbox start` does not relaunch the agent;** `agentbox antigravity start <box>` (or
  attach, the dashboard, the hub's restart) does. The skip-permissions fix covers those paths.

- **The SDK carries the new surfaces** (`AgentSkillsSpec.inject` kind `manifest`,
  `BoxRecord.skipPermissions`, the registration field): rebuild and republish
  `@madarco/agentbox-provider-sdk` with the release.
- **Tray:** the Box payload has a new optional `skipPermissions` map; the tray need not read it.
- **`parseAgentMcpSpec` (ctl, pre-existing)** does not refuse prototype keys (`__proto__`) in
  `serversPath`, as the new `parseSkillsManifest` does. The registry rows are ours, so low risk.
- **Skills in `~/.agents/skills` are shared on docker** (the `agentbox-agents-config` volume) and
  so are `~/.gemini` skills: the library is therefore listed in `skills.json`, which every box
  writes the same entry into. A box whose library dir does not exist yet is skipped by agy
  silently (measured), so a box with no library does not break.
- **Box instructions with a missing include target** leave the raw `@[...]` line in agy's prompt
  and log `resolveFileIncludes: failed to read included file` (measured). agy's install creates
  the empty file in every box (PR #781 review): the include lives in the shared `~/.gemini`
  volume, and a box whose owner has no text never runs the instructions program. A box whose
  image predates this still meets it once another box wrote the include; re-derive its agent
  layer.
- **API key on argv: fixed in Phase 3** (coordinator finding). The docker launcher passed the
  forwarded `GEMINI_API_KEY` as `tmux new-session -e KEY=value`, readable from `ps` in the box.
  The in-box wrapper now writes each value to a `0600` file under
  `~/.local/state/agentbox/launch-env/<session>/`, and the session command exports and deletes
  it. The other launchers (claude, codex, opencode, pi; docker and cloud) never put a value on
  tmux's argv: they set only fixed box env with `-e`, and the cloud launchers source a `0600` env
  file.

## Open from Phase 4

- **Takeover URL in `agentbox ls` / the Box payload: done in Phase 5** (ctl reads it from the
  pane, every provider).
- **Remote Control per box: done in Phase 5** (`BoxRecord.remoteControl`).
- **The app on a docker box: not measured.** Docker boxes run a loopback sshd with an `ssh <box>`
  alias, so the app can likely connect, but `~/.gemini` there is the shared volume: the app's
  login and dirs would reach every docker agy box. The docs say to use
  `--isolate-antigravity-config`; refusing or warning automatically is not done.
- **A cloud checkpoint carries the app's login** (whole-disk image), like any login made in the
  box. Documented; no scrub before capture.
- **`agy remote-control start` (the daemon) needs systemd:** never usable in a docker box; a
  VPS box (hetzner, digitalocean, vz) has systemd but the daemon was not measured there.

## Open from Phase 5

- **`error` is read from the transcript, not reported by agy** (measured on 1.6.0): the title
  payload has no failed state, and a turn that gives up goes `idle`. agy retries 8 times,
  writing `ERROR_MESSAGE` `(attempt N)` each time (the last attempt says `(attempt 8)` too),
  then stops with no `PLANNER_RESPONSE`. The state script reads `error` when the last
  USER_INPUT / PLANNER_RESPONSE / ERROR_MESSAGE line is an error with no `(attempt N)` or with
  N >= 8; history marks the same line fatal (`AGY_LAST_ATTEMPT`). An Esc during the retries
  leaves an earlier attempt last and reads `idle`. Limits: if Google changes the attempt count
  a give-up stops reading `error` (recheck on upgrades); a non-retryable error (a bad API
  key's 400, or OAuth with no network: `plan model not specified`) writes no transcript line
  and reads `idle`. agy's `cli.log` names the failure but is rewritten by each agy process on
  the shared volume, so it is not read.
- **The takeover URL is read from agy's pane, off its own line** (`Open <link> on another
  device to take over.`, `AgentSyncSpec.remoteControlLine`; a link the agent shows from a
  file or page does not count). Kept per tmux session `$N` once found, rechecked every 60 s
  for a newer line; a session with none is read again from 15 s, doubling to 5 min. If the
  user turns Remote Control off inside agy, the link stays listed until the session ends.
  A host whose `agents.list` predates the field gets no link (no baked fallback).
- **The hub records the create's choices even when the PC starts the session** (a foreground
  create via a control box): skip-permissions from an explicit
  `--[no-]dangerously-skip-permissions`, Remote Control from `--remote-control`.
- **Only "on" is recorded per box.** A box created without `--remote-control` records
  nothing, so `antigravity.remoteControl` set later still reaches it; a box created with it
  keeps it until `--no-remote-control` on a relaunch (one launch) or a recreate.
- **Cloud paths not live-checked in Phase 5** (docker only): ctl's pane reader and the state
  script are the same code on every provider; a cloud base needs a re-bake for both
  (`agentbox prepare --provider <name> -f`), as for Phase 2's live status.
- **The Linux-host onboarding fallback is unit-tested only** (this box's `~/.gemini` has no
  `cache/`); the backup path is live-checked.
- **Tray:** the Box payload has `agentStatus.<agent>.remoteControlUrl` (the takeover link) and
  `remoteControl` (`{agent: true}`, the per-box choice). The tray can offer "Open Remote
  Control" from the first.
- **SDK:** `AgentSyncSpec.remoteControlUrl`, `AgentStatusEntry.remoteControlUrl` and
  `BoxRecord.remoteControl` are additive fields on re-exported types: republish
  `@madarco/agentbox-provider-sdk` with the release.

## Open from Phase 5 (named accounts)

- **Each account is a config volume** (`agentbox-antigravity-config-acct-<name>`), mounted at
  `~/.gemini` by every docker box on it, like the default's shared volume (marked shared for
  the `-c` probe). The default login is never seeded into it; the user's own
  `onboarding.json` is (the person who finished Google's first-run screens is the same; a
  second Google account may still be asked server-side, not measured). Owner to confirm
  seeding it, or the sign-in shows the screens once per account.
- **A docker box cannot switch account** (the token is not bind-mountable, so the volume is
  the login, fixed at create); the refusal says to create a box with `--account`. A cloud
  box takes the file and agy is restarted (no `liveReload`).
- **Cloud accounts stage agy's own tarball** (`AgentCloudModule.stageAccountCredentials`):
  the account's token, the empty `-session` marker and `onboarding.json`; the generic
  single-file stager would drop the last two. New optional field on a re-exported type:
  republish the SDK.
- **Live check from a Hetzner box stops at Google's location check**: both named boxes were
  signed in (agy shows the account) and their turns reached Google, which answered `not
  eligible ... in your location` (datacenter IP; the same for the default login). A real turn
  per account needs a residential IP or `GEMINI_API_KEY`. The two accounts were the same
  Google login stored under two names (a second sign-in needs a person); `credentials add
  antigravity work --login` was checked up to agy's Google URL in the account's own volume.
- **The host's `GEMINI_API_KEY` / `GOOGLE_GEMINI_BASE_URL` never reach a box on a named
  account** (`AgentSyncSpec.accountSuppressEnv`, read by `accountSuppressKeys`): not the docker
  session start (live: a named box's agy had no key while a default box's had it), and not a
  cloud sandbox's create env either (PR #786 review: it used to drop only `accountEnv`, so on
  daytona, vercel, e2b and remote-docker the key sat in the provider's sandbox env; unit
  tested, not live). The synced `settings.json` still reaches the account volume: with
  `"modelProvider": "gemini"` in it, agy on a named login has no key and fails rather than
  bill the host's key.
- **A checkpoint carries agy's login** (it lives on the box disk). A cloud box on a named
  login whose stored secret is missing or not real gets its login file cleared at create
  (`clearPastedAccountCredentials` now covers it), and the resume reconcile never stores the
  default login as the account's (identity checked against the default backup).
- **A docker account volume is never re-seeded from a newer stored login** once it holds a
  real token (`syncNamedAccountCredential`): agy declares no `freshness` rule (its expiry is
  RFC 3339, the refresh token does not rotate). A re-login of the account through `credentials
  renew` reaches running boxes through the fan-out, but a stale volume token is not replaced at
  the next create.
- **`--isolate-antigravity-config` does not apply to a box on a named account** (the account
  volume is mounted, as for every agent's accounts), so the Antigravity app's login over SSH
  would reach every box on that account. Documented; not refused.
- **Not live-checked:** a cloud box on an account, the relay fan-out of a refreshed named
  token, a cloud switch.

## Later (from the plan)

- Host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts, `agy --hub` (web UI on
  4400) on the box web URL.
