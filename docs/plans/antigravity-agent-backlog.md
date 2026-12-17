# Antigravity (`agy`) agent: backlog

Live list for [`antigravity-agent-plan.md`](./antigravity-agent-plan.md). Items found while
working a phase go here, not into the phase.

## Open from Phase 0

- **Items 8-11** (Hetzner OAuth + API-key turn, one token in two cloud boxes, Remote Control,
  the App over SSH): host and owner steps, listed under "Open: host steps" in the plan.
- **API-key mode not measured.** No `GEMINI_API_KEY` in the box. Item 8 covers it.
- **`agy login --no-browser` gives up after 5 minutes** waiting for the code. `agentbox
  antigravity login` must say so and offer to restart the flow, since the owner pastes the code
  from another device.
- **Terms consent when onboarding is seeded.** Seeding `cache/onboarding.json` skips Google's
  "Terms of Service & Data Use" screen, whose data-collection box is pre-checked. Decide before
  Phase 1: run onboarding once inside `agentbox antigravity login` (the user sees the terms, the
  file then rides the volume / backup) rather than seeding it blind. Where the data-use choice
  is stored when the screen is skipped is not known (docs say telemetry is saved "with your
  account").
- **Credential is two files.** The token plus an empty `antigravity-oauth-token-unified-session`
  marker; the spec's single `credential` path cannot express that. Phase 1 touches the marker
  next to every seeded token; if more agents need this, a `credential.companions` list in the
  spec would be the general form.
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

## Later (from the plan)

- Host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts, `agy --hub` (web UI on
  4400) on the box web URL.
