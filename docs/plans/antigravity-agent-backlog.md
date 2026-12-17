# Antigravity (`agy`) agent: backlog

Live list for [`antigravity-agent-plan.md`](./antigravity-agent-plan.md). Items found while
working a phase go here, not into the phase.

## Open from Phase 0

- **Items 8-11** (Hetzner OAuth + API-key turn, one token in two cloud boxes, Remote Control,
  the App over SSH): host and owner steps, listed under "Open: host steps" in the plan.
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
- **No version pin** (`antigravity.version`): the install takes the manifest's latest, and
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` stops the box updating itself. Add a setting when a
  release breaks something.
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
  (agy ignores the env alone). Could ride the box `--settings` when only the key is present.
- **No resume on the shared docker volume.** `agy -c` takes the newest conversation in
  `~/.gemini`, which the shared volume holds for every box, so a box on it starts fresh (the
  volume carries `.agentbox-shared-volume`). Isolated volumes and cloud boxes resume. A per-box
  pointer (`-r <conversation id>`, once live status reports the id) would lift this.
- **A cloud box shows Google's first-run screens again** (the backup carries only the token);
  a `-i` queued CLOUD run would wait on them. Docker boxes share `onboarding.json` through the
  volume once one box went through it.
- **`binary` on the cloud launch paths is the agent id.** The launcher execs
  `resolveAgentSpec(id).binary`; antigravity is the first agent whose binary differs from its id.
- **No hub in a box for the queue:** the live `-i` check ran `_run-queued-job <id>` by hand.
- **Pre-existing:** `sandbox-cloud` `renderAgentEnvFile` round-trip test fails in this box with
  or without this branch.
- **Live status, history, teleport:** Phases 2-4 of the plan.

## Later (from the plan)

- Host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts, `agy --hub` (web UI on
  4400) on the box web URL.
