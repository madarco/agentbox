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
- **`title` payload `transcript_path` is wrong** in 1.5.32 (points at `~/.gemini/antigravity/`,
  the app's dir). Derive from `session_id`; recheck on upgrades.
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
- **No resume on the shared docker volume.** `agy -c` takes the newest conversation in
  `~/.gemini`, which the shared volume holds for every box, so a box on it starts fresh (the
  volume carries `.agentbox-shared-volume`). Isolated volumes and cloud boxes resume. A per-box
  pointer (`-r <conversation id>`, once live status reports the id) would lift this. `-c`
  measured live (1.5.32): a new `agy -c` in the same folder answered from the previous turn.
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
- **Live status, history, teleport:** Phases 2-4 of the plan.

## Later (from the plan)

- Host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts, `agy --hub` (web UI on
  4400) on the box web URL.
