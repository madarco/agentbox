# Add Antigravity (`agy`) as a built-in TUI agent

## Context

Google's Antigravity CLI (`agy`, the successor of Gemini CLI) is not in AgentBox. The goal is
`agentbox antigravity` (alias `agy`) working like `agentbox pi`: derived image, login, attach,
`-i` queued runs, dashboard, hub create, on every provider.

Template: the Pi commit `1532628e5` (64 files) plus its follow-ups (`123020491` history,
`9f7c2374a` skills, `077e14436` live status).

Facts (agy 1.5.32; Google moved every box to 1.6.0 on 2026-12-17, which the Hetzner run (items 8-9) and the skip-permissions recheck used). Measured in Phase 0 inside a docker box (arm64) and an amd64 debian
container, 2026-12-17, unless marked "docs":

- Single Go binary, no Node, **dynamically linked against glibc** (libc, libm, libpthread, libdl,
  librt, libresolv; highest symbol version `GLIBC_2.26`, so AL2023 and Debian 12 are fine, musl is
  not). Manifest: `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`
  -> `{version,url,sha512}` where `<platform>` is **`linux_arm64` / `linux_amd64`**
  (`darwin_arm64` for the Mac; `linux-x64` and the hyphen forms 404). The tarball holds ONE file
  named **`antigravity`** (not `agy`); install renames it. Sizes: arm64 116 MB download / 334 MB
  binary, amd64 126 MB / 355 MB.
- All state under `~/.gemini/` (`antigravity-cli/` for the CLI, `config/` shared with the app).
  No documented env var relocates it.
- Login: on macOS the token is in the Keychain, so there is **no host login file to seed**.
  On Linux without D-Bus it uses files (log: `Using file-based token storage because no D-Bus
  session bus detected`; `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` exists in the binary to force it).
  The credential is **two files**, see Phase 0 item 2. API-key mode needs `GEMINI_API_KEY`
  **and** `"modelProvider":"gemini"` in settings (docs, not measured: no key available).
- Flags: `-i "<prompt>"` (seed prompt, stay interactive), `-p` (headless), `-r <uuid>`,
  `--dangerously-skip-permissions`, `--settings <json|file>` (per-session override),
  `--model`, `--mode`. `AGY_CLI_DISABLE_AUTO_UPDATE` is present in the binary.
- Hooks in `~/.gemini/config/hooks.json` (or `.agents/hooks.json` in a project), named groups
  so several sources merge (`SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`,
  `PostToolUse`, `Stop`; no approval event). Payloads are camelCase. A `title`/`statusLine`
  command gets snake_case JSON with `agent_state` and `tool_confirmation_pending` on every
  state change.
- Transcripts: `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`
  (plus `transcript_full.jsonl` beside it, which is what hooks name in `transcriptPath`).
- Forum reports of `403 UNSUPPORTED_LOCATION` from datacenter IPs after OAuth login (item 8).

## Terms (read 2026-12-16: antigravity.google/terms §6 and /docs/faq)

- Silent on containers, VMs, VPSes and remote machines.
- Allowed: the unmodified `agy` through its supported interfaces (headless, called as a tool
  or subagent from another harness, third-party UI over ACP), configured with hooks, skills,
  MCP, rules, plugins.
- Forbidden: Antigravity credentials (OAuth tokens) used in third-party software outside the
  official runtime; modifying the runtime or using it as a raw model proxy; sharing or
  pooling one person's entitlement across users.
- Penalty: Antigravity access suspended, with an appeal; the Google account is not affected.
- Consequences here: the login fan-out stays on (token only ever read by `agy`, one user).
  **Never** add the Antigravity login as a `modelAuth` source for another agent, and never
  route it through the LLM proxy. Enforcement is stricter than the text (suspensions reported
  by official-tools-only users), so the public docs say that cloud boxes on an OAuth login are
  at the user's risk and name `GEMINI_API_KEY` as the alternative.

## Decisions

- id `antigravity`, alias `agy`, tmux session `antigravity`, binary `agy`, volume
  `agentbox-antigravity-config` mounted at `/home/vscode/.gemini`. Not `gemini`: several tests
  use that as the unknown-agent value.
- Login is in-box only (`agentbox antigravity login` -> `agy login --no-browser`), like Pi
  (`detect: () => null`). Docker boxes share one config volume, so one login serves all of
  them from the PC's own IP. For cloud, the box's credential file is backed up to
  `~/.agentbox/antigravity-credentials.json` and fanned out as for the other agents (on by
  default), if Phase 0 shows it is portable. `GEMINI_API_KEY` is forwarded as the second route.
- The Antigravity app reaches a box two ways, both Google's own: **Remote Control**
  (`agy --remote-control` in the tmux session; driven from antigravity.google.com, phone or
  the App) and **Connect over SSH** (the App installs `~/.antigravity-hub-server/` on the box
  and does its own login there). Not used: `agy acp` (editors only), Remote Agents (Google's
  cloud), `agy --hub` (undocumented web UI on 4400; backlog).
- Box-only settings (trusted `/workspace`, tool permission, title command) go through
  `--settings <baked file>` in `launchFlags`, so the user's synced `settings.json` is untouched.
- v1 caps: `resume: true`, `teleport: 'stub'` (host->box fork later).

## How to run it

Status: Phase 0 done (items 1-11, GO). Phase 1 done, with the PR #778 review fixes (docker live-checked: a real turn and an `-i` queued run; Hetzner live-checked by items 8-9, OAuth and API key). Phase 2 done on `feat/antigravity-phase2` (docker live-checked on agy 1.6.0: working/idle and waiting in `agentbox ls`, the transcript in `agentbox sessions`, `-r <id>` resume on the shared volume). Phase 3 done on `feat/antigravity-phase3` (docker live-checked on agy 1.6.0: a hub library skill listed and used, a hub MCP server listed and its tool called, an answer from the owner's box instructions, agy's generated title in `agentbox sessions` and the hub, a `--no-dangerously-skip-permissions` box still prompting after stop/start; plus the forwarded-key argv fix and the restart skip-permissions fix for every agent). Phase 4 done on `feat/antigravity-phase4`, stacked on Phase 3 (`antigravity.remoteControl` / `--remote-control`, the takeover URL printed on a detached docker create, the app's login and dirs kept out of every sync; docker live-checked). Phase 5 PR A on `feat/antigravity-phase5` (the user's `onboarding.json` seeded into docker volumes, Remote Control recorded per box, the takeover URL in `agentbox ls` / the Box payload / the hub box page via ctl, the `error` state measured and reported; docker live-checked). Phase 5 PR B on `feat/antigravity-accounts`, stacked on PR A (named Google accounts: per-account config volumes, the fan-out keyed by account, `agentbox credentials`, `--account`, a cloud box's switch by restart; docker live-checked up to Google's location check). Branch `feat/antigravity-agent` off `origin/nightly`; keep
`docs/plans/antigravity-agent-backlog.md` live. One phase per session; Phases 1-3 run in a box.

## Phase 0: live PoC (gates the rest; results go in the plan doc)

Items 1-7 run 2026-12-17 in a docker box (arm64 Ubuntu 24.04, `vscode`, no D-Bus) and in
`debian:12-slim` amd64 containers on the same machine. Items 8-11 are open (host steps below).

**Call: GO.** The OAuth login persists as plain files, moves to a fresh container (other arch,
empty HOME) and works there, and several copies refresh independently without
invalidating each other. API-key mode was not needed to decide this and is not measured.

1. **Install: done.** See Facts: manifest keys `linux_arm64` / `linux_amd64`, tarball member
   `antigravity`, sha512 in the manifest verifies, glibc-dynamic (max `GLIBC_2.26`), not static.
   The amd64 binary runs `--version` and a real turn under `docker run --platform linux/amd64`.
   TLS needs the system CA roots: in a bare `debian:12-slim` it fails with
   `x509: certificate signed by unknown authority` until `ca-certificates` is installed (the
   box image has them).
2. **Login: done.** `agy login --no-browser` prints a Google URL (client
   `884354919052-…`, scope `flexible-api`, redirect `https://antigravity.google/oauth-callback`)
   and waits for the code; it **gives up after 5 minutes**. Files it creates, all in
   `~/.gemini/antigravity-cli/` (dir `0700`):
   - `antigravity-oauth-token-unified`, `0600`, ~640 B JSON:
     `{token:{access_token, token_type, refresh_token, expiry}, auth_method, unified,
     id_token_email, tier_display_name}`. `expiry` is an RFC 3339 string (access token lives
     1 h); `auth_method` is `"consumer"` for a personal Google account; `unified` is `true`.
   - `antigravity-oauth-token-unified-session`, `0600`, **empty**, and **required**: with the
     token file alone `agy login --status` says not signed in (measured both ways).
   - `cache/onboarding.json` (not a credential, see item 5).
   Refresh: `agy login --status` validates against `oauth2.googleapis.com/token` but never
   rewrites the file. A turn with an expired access token refreshes and **rewrites the token
   file** (temp file + rename, mode `0600`). The rewrite keeps the same `refresh_token` (no
   rotation) and drops `tier_display_name`. No rewrite while the access token is valid.
3. **Copy to a fresh container: done, works.** Token file + empty `-session` file into an
   empty `HOME` in an amd64 `debian:12-slim` (+ `ca-certificates`): `login --status` exits 0
   and `agy -p` answers. Three copies of one login (one refreshed, two forced-expired) each
   refreshed on their own and all kept working afterwards, the original included: a refresh
   does not invalidate other holders (locally; item 9 repeats it across two cloud boxes).
4. **Symlink / bind mount: done, neither survives.** A symlinked token file is replaced by a
   real file on the first refresh (the target keeps the stale token). A docker single-file
   bind mount fails the save (`Failed to save refreshed token: failed to rename temp token
   file`), with no in-place fallback; the turn still works on the in-memory token, and the next
   start refreshes again. So the credential stays a real file inside the config volume, and
   `bindMountable` is **false**.
5. **`--settings`, trust, onboarding: done.**
   - `--settings <file>` merges over `settings.json` key by key (file had
     `toolPermission: always-proceed`, override had only `trustedWorkspaces`: both applied) and
     is never written back. The CLI saves `settings.json` atomically, `0600`, non-defaults only.
   - `trustedWorkspaces: ["/workspace"]` in the override suppresses the "Do you trust the
     contents of this project?" prompt.
   - First-run onboarding is two screens: a color-scheme picker, then "Terms of Service & Data
     Use" with a **pre-checked** opt-in to Interactions data collection. Finishing it writes
     `cache/onboarding.json` `{consumerOnboardingComplete, enterpriseOnboardingComplete,
     onboardingComplete}`; seeding `{"consumerOnboardingComplete":true,"onboardingComplete":true}`
     in a fresh HOME skips both screens (see the backlog: the consent screen is then never shown).
   - After onboarding the TUI shows a dismissible "Auto is now the default agent mode" notice.
6. **Flags in tmux: done.** `--dangerously-skip-permissions -i "<prompt>"` runs the prompt with
   no approval prompt and stays interactive. Rechecked on 1.6.0: the flag still exists and
   gives full bypass (an unattended `docker run --rm hello-world` ran with no prompt). `-r <uuid>` resumes (answers from the earlier
   turn) and keeps the same session id. Without the skip flag, the default `request-review`
   shows a 4-option "Run this command?" menu.
7. **Hook and title payloads: done.**
   - `title` and `statusLine` commands get the same snake_case JSON: `session_id`
     (= `conversation_id`), `conversation_title` (a generated title, after the first turn),
     `transcript_path`, `model.{id,display_name,effort}`, `workspace.{current_dir,project_dir}`,
     `context_window.{total_input_tokens,total_output_tokens,context_window_size,used_percentage,…}`,
     `quota.<bucket>.{remaining_fraction,reset_time,reset_in_seconds}`, `agent_state`,
     `tool_confirmation_pending`, `plan_tier`, `email`, `version`, `vcs.type`, `terminal_width`.
     `agent_state` seen: `authenticating` -> `idle` -> `working` -> `tool_use` -> `working` ->
     `idle`. **Waiting for approval = `agent_state: "tool_use"` with
     `tool_confirmation_pending: true`**; only these two commands report it, no hook does.
   - Bug to work around: `transcript_path` there points at `~/.gemini/antigravity/brain/<id>/…/transcript.jsonl`,
     a directory that does not exist; the real file is under `~/.gemini/antigravity-cli/brain/`.
     Derive it from `session_id`.
   - Hooks (camelCase): every event carries `conversationId`, `rootConversationId`,
     `transcriptPath` (`…/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`),
     `artifactDirectoryPath`, `workspacePaths`, `cwd`, `modelName`, `hookEventName`; plus
     `toolCall{id,name,args}`/`stepIdx` (Pre/PostToolUse, Post adds `result`, `error`),
     `invocationNum`/`initialNumSteps` (Pre/PostInvocation), `terminationReason`, `fullyIdle`,
     `executionNum`, `continuationActive` (Stop). `SessionStart` fires at the first prompt, not
     at launch. Output must be strict protojson (`{}` is safe); failures fail open.
   - `transcript.jsonl` records: `{type, source, status, step_index, created_at, content |
     tool_calls | exit_code | error, model, input_tokens, output_tokens, cache_read_tokens}`.
8. **Hetzner: done, pass (coordinator, 2026-12-17, agy 1.6.0, cx23/nbg1).** Base baked with
   `prepare --provider hetzner --agents antigravity` on the Mac's hub, backups seeded from the
   test login. A queued `agentbox antigravity --provider hetzner -i "..."` created the box, the
   unattended-start check passed (onboarding carried) and agy wrote the file; no 403 from the
   datacenter IP. Token, `-session` marker and `cache/onboarding.json` were in place. API key:
   in the same box with a fresh `HOME`, `GEMINI_API_KEY` plus
   `--settings '{"modelProvider":"gemini"}'` answered `agy -p`.
   The run found the static sync carrying agy state (`jetbox_summaries_proto.pb`, summaries of
   past conversations, also baked into the shared snapshot; `jetski_state.pbtxt`):
   `antigravity-cli/` is now an allowlist of user config.
9. **One login in two boxes: done, pass.** A second Hetzner box from the same backed-up login
   ran its queued turn; a headless `agy -p` turn then answered in each box and both still
   report `agy login --status` signed in. A forced refresh (past `expiry`) was not run; the
   refresh token does not rotate (item 3), so last-writer-wins stays safe.
10. **Remote Control: done, pass (coordinator, 2026-12-17, agy 1.6.0).** In a docker box (no
    systemd, no D-Bus) `agy remote-control start` (the daemon) refuses: it needs systemd.
    `agy --remote-control` (per session) works: with the box's OAuth login it printed `Remote
    control on for this session`, a hostname (`agentbox-<box>-<words>`) and a takeover URL
    `https://antigravity.google.com/r/<uuid>-v2`; antigravity.google.com, signed in as the same
    account, listed the instance and ran a turn on it. A conversation started from the web's "New
    Conversation" runs in agy's scratch dir (`brain/<id>/scratch`, project "CLI Project"), not
    `/workspace`: to work on the repo the web user takes over the box's own session.
11. **The Antigravity app over SSH: done, pass (coordinator, Hetzner box).** The app's "SSH Host"
    list reads `~/.ssh/config`, so the `Include ~/.agentbox/ssh/config` aliases show up with no
    setup. Connecting installs `~/.antigravity-hub-server/` and `~/.gemini/antigravity/`
    (`lib/node_modules`, `bin/agentapi`, `daemon/`, `brain/`, `antigravity_state.pbtxt`). The app
    signs in separately in the box and keeps its own token at
    `~/.gemini/jetski-standalone-oauth-token-unified` (+ `-session`); the CLI's token was
    byte-identical before and after, and the running `agy` was not disturbed. Hetzner's sshd has
    `allowtcpforwarding yes` and `allowstreamlocalforwarding yes`. The app's agent runs in its own
    sandbox (`hostname` answered `sandbox`). Vercel and e2b have no SSH path.

No-go only if OAuth login cannot persist in a container and API-key mode also fails.

### Open: host steps

What each remaining item needs, from the findings above:

- **8, 9: done** (above). Kept for the record:
- **8 (coordinator, Hetzner):** `prepare` is not wired yet, so in a plain Hetzner box: install
  from `manifests/linux_amd64.json` (rename `antigravity` -> `/usr/local/bin/agy`), make sure
  `ca-certificates` is there, `scp` both `~/.gemini/antigravity-cli/antigravity-oauth-token-unified`
  and the empty `…-unified-session` (`0600`, dir `0700`) plus a `cache/onboarding.json`
  with `onboardingComplete:true` into `~vscode/.gemini/antigravity-cli/`, then
  `agy -p "Reply PONG"`. Look for `403`/`UNSUPPORTED_LOCATION` in the output and in
  `~/.gemini/antigravity-cli/log/cli-*.log`. For the API-key leg: a fresh HOME with
  `GEMINI_API_KEY` set and `--settings '{"modelProvider":"gemini"}'`. The token source can be
  this box's `~/.gemini` (still logged in as the test account) via `agentbox-ctl cp toHost`.
- **9 (coordinator):** the same two files in two boxes; force a refresh in box A (edit
  `token.expiry` to the past, run a turn, check `token refreshed` in the log), then run a turn in
  box B with its own copy, also after its own forced refresh. Pass = both answer. If B fails
  with `invalid_grant`, the fan-out must push every rewrite (ctl watch on the token file).
- **10 (owner):** in a docker box logged in as above, `agy --remote-control` in tmux; needs the
  owner's Google session at antigravity.google.com to see the session and send a prompt. Note
  whether it needs D-Bus/systemd (the `remote-control start` daemon subcommand might).
- **11 (coordinator, App on the Mac):** "Connect over SSH" to a Hetzner box host alias; check
  that sshd allows TCP forwarding, where the App writes under `~/.gemini` (does it reuse or
  overwrite `antigravity-oauth-token-unified`?) and whether it disturbs a running `agy` in the
  `antigravity` tmux session. Docker boxes have no sshd today; vercel and e2b have no SSH path.

### What Phase 0 changes in Phase 1

- **Install recipe:** manifest key `linux_${arch}` with `arch` in `{arm64, amd64}`; extract the
  `antigravity` member and install it as `/usr/local/bin/agy`; check the sha512. Requires
  `ca-certificates` (already in the box image). glibc only: no Alpine/musl target.
- **Credential:** `boxRelPath: 'antigravity-cli/antigravity-oauth-token-unified'`
  (`boxAbsPath: /home/vscode/.gemini/antigravity-cli/…`), `realShape: 'nonempty-json'`,
  `bindMountable: false`, no `freshness` (the refresh token does not rotate, so
  last-writer-wins is safe; `expiry` is an RFC 3339 string, not the ms-epoch number the
  `freshness` rule reads), `identity: { jsonPaths: [['id_token_email']] }`. `liveReload` not
  measured: leave absent (switch = restart).
  **The empty `antigravity-oauth-token-unified-session` marker must exist too**: the spec has
  one credential path, so `postInstall` (or the ctl seed step) touches it `0600` whenever the
  token file is seeded. Without it a seeded box reads as logged out.
- **Onboarding:** seed `antigravity-cli/cache/onboarding.json` with
  `{"consumerOnboardingComplete":true,"onboardingComplete":true}` at create, but only after
  the user has seen Google's terms once (in `agentbox antigravity login`, see backlog).
- **Box settings file** (`--settings`, baked): `{"trustedWorkspaces":["/workspace"],
  "title":{"command":"<baked script>"}, "showFeedbackSurvey":false}`;
  plus `--dangerously-skip-permissions` in `launchFlags`. `settings.json` stays the user's.
- **staticPaths excludes:** add both credential files, `cache` (holds `onboarding.json`, seeded
  instead), `jetski_state.pbtxt`, `implicit`, `builtin` (re-extracted by the binary),
  `conversation_summaries.db*`, `last_check.timestamp`, `cli.log`. `settings.json` syncs (it is
  the user's; box-only keys ride `--settings`). `config/projects` and `config/config.json` are
  shared with the app; sync them.
- **Phase 2 status source:** the `title` command (not a hook) is the only thing that sees
  "waiting for approval"; map `tool_confirmation_pending: true` -> waiting, `working`/`tool_use`
  -> working, `idle` -> idle. Session id from `session_id`; transcript path derived from it
  (the payload's `transcript_path` is wrong). Hooks only for `Stop`/`SessionStart` if needed.

## Phase 1: the agent (install, login, launch, queue, dashboard, hub)

1. **Registry row** `packages/agent-registry/src/specs/antigravity.ts`, added to
   `BUILTIN_AGENT_SPECS` in `packages/agent-registry/src/index.ts` (after `piSpec`).
   - `install`: `kind: 'exec'`, `runAs: 'root'`: fetch manifest, download, check sha512,
     install to `/usr/local/bin/agy`; honours `AGENTBOX_AGENT_SETTING_VERSION`.
     `postInstall` with `agentDirPrelude` from `packages/core/src/sync/agent-spec.ts`.
   - `staticPaths`: host `~/.gemini` -> box `~/.gemini`, excluding `antigravity`,
     `antigravity-ide`, `bin`, the credential file, and under `antigravity-cli`:
     `conversations`, `brain`, `log`, `updater`, `presence`, `crashes`, `daemon`, `cache`,
     `history.jsonl`, `conversation_summaries.db`, `installation_id` (check nested excludes work).
   - `credential` (path from Phase 0, `realShape: 'nonempty-json'`), `forwardedEnvKeys:
     ['GEMINI_API_KEY','GOOGLE_GEMINI_BASE_URL']`, `boxRunEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }`,
     `launchFlags: ['--settings', <baked file>, '--dangerously-skip-permissions']`,
     `seedPromptFlag: '-i'`, `pull`, `paneTitle`,
     `caps: { resume: true, teleport: 'stub', activitySource: [] }`,
     `settings: [{ key: 'version', default: 'latest', affectsBake: true }]`.
2. **Config mirror**: row in `packages/config/src/agents.ts`; hand-edit
   `packages/config/schema/user-config.schema.json` (`isolateAntigravityConfig`, `"antigravity"`
   block) and `packages/config/src/types.ts`.
3. **Package** `packages/agent-antigravity/`, copied from `packages/agent-pi/` minus
   `history.ts`, `endpoints.ts`, `mcp-notice.ts`, `cli/teleport.ts`: `index.ts`,
   `docker-sync.ts`, `host-stage.ts`, `staged-items.ts`, `cli/{index,module,cli-spec,runtime,login,login-binding,host-creds}.ts`.
   Reuse `ensureAgentInstalled`, `stageAgentStaticForUpload`, `agentConfig`, `agentConfigVolume`.
4. **Wiring**: `packages/agent-modules/src/index.ts` (+ dep), `apps/cli/package.json` (devDep),
   `apps/cli/src/agents/antigravity/command.ts`, entries in `agents/commands.ts` and `agents/index.ts`.
5. **Id-branching sites**: `commands/_run-queued-job.ts` (3 chains), `lib/queue/job-agent.ts`,
   `commands/dashboard.ts`, `dashboard/compositor.ts`, `dashboard/sidebar.ts` (hotkey `g`,
   check it is free), `commands/prepare.ts`, `help.ts`, `terminal/cmux-status.ts`,
   `terminal/herdr-status.ts`, `lib/drive/session.ts`, `commands/download-antigravity.ts` + `download.ts`.
6. **Core/ctl/relay**: `BUILTIN_AGENT_KINDS` (`packages/core/src/sync/agent-kind.ts`),
   `WATCHED_CREDENTIALS` (`packages/ctl/src/credentials-watcher.ts`),
   `normalizeRegistrationAgent` (`packages/relay/src/registration-to-record.ts`).
7. **Hub / hub-api / usage-view lists**: `apps/hub/app/(boxes)/lib/input.ts`,
   `(system)/lib/procedures.ts`, `(system)/lib/custody-view.ts`, `lib/agent-catalog.ts`,
   `components/icons.tsx` + `agent-logos.ts`, `create-box-modal.tsx`, `token-usage.tsx`;
   `packages/hub-api/src/system.ts` (`BAKEABLE_AGENTS`), `workspaces.ts`; `packages/usage-view/src/schema.ts`
   + logo. Regenerate the golden fixtures in `apps/hub/test/fixtures/`.
8. **Tests**: id lists in `sandbox-core/test/registry.test.ts`, `agent-registry/test/spec-purity.test.ts`,
   `creds-dir-postinstall.test.ts`; `LONG_AGENT_NAME` in `apps/cli/test/no-agent-named-exports.test.ts`;
   regenerate `agent-cli-surface.json` (`UPDATE_AGENT_CLI_SURFACE=1`).
9. **Docs**: `docs/agents.md`, `CLAUDE.md` agent lists; web pages `run-an-agent.mdx`, `cli.mdx`,
   `configuration.mdx`, `index.mdx`; the matching agentbox-info pages; then
   `node scripts/check-plugin-skill-sync.mjs --fix`. Tray: note for `../agentbox-tray` (agent label/icon).

## Phase 2: live status, session id, history

**Done.** As built: no `hooks.json` at all. The box `--settings` sets agy's `title` command to
the seeded `~/.gemini/antigravity-cli/agentbox-state.cjs` (baked at
`/usr/local/share/agentbox/antigravity-agentbox-state.cjs`), which maps `agent_state` /
`tool_confirmation_pending` to working/waiting/idle and reports the session id with a
transcript path derived from it (`caps.activitySource: ['plugin']`, `paneTitle` placeholder
`Antigravity`). ctl keeps a per-box `antigravity-session` pointer, which `-r <id>` resume
reads. `history` ships `antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`,
parsed by `packages/agent-antigravity/src/history.ts`. Rechecked on 1.6.0: the `title` payload
is unchanged, `transcript_path` is still wrong, the command runs via `sh -c` about every 300 ms
while the state changes and not at all while idle. The original plan follows.

- Seed `hooks.json` entries (and the `title` command if Phase 0 picks it for approvals) that
  call `agentbox-ctl agent-state antigravity <state> --capture-session` through a small baked
  script mapping agy's camelCase payload to `{session_id, transcript_path}`
  (model: `packages/sandbox-docker/scripts/pi-agentbox-extension.js`). Must merge with a
  user's own `hooks.json`, not replace it.
- Asset plumbing: `Dockerfile.box` COPY, `packages/sandbox-core/src/prepared-state.ts` asset map,
  `apps/cli/scripts/stage-runtime.mjs` lists; `caps.activitySource: ['hooks']`;
  `BAKED_AGENT_SESSIONS` in `packages/ctl/src/status-reporter.ts`.
- `history` block on the row + `AgentHistoryModule` (`src/history.ts`) parsing `transcript.jsonl`.

## Phase 3: skills, MCP, box instructions, fork

- `spec.skills` (`.gemini/config/skills`, `.agents/skills`; `dir` injection) + `LOCAL_SKILL_DIRS`.
- `spec.mcp` for `~/.gemini/config/mcp_config.json` (remote key is `serverUrl`; may need a new `entry` format).
- Box-instructions branch in `packages/core/src/box-instructions.ts` (target `~/.gemini/config/AGENTS.md`).
- Later, in the backlog: host->box fork (`teleport: 'full'`), `VZ_MACOS_AGENTS`, accounts,
  `agy --hub` on the box web URL. Model-auth from this login is ruled out (see Terms).

## Phase 4: the Antigravity app (done, `feat/antigravity-phase4`)

- Remote Control: an `antigravity.remoteControl` setting (default off) and a
  `--remote-control` flag on `agentbox antigravity` that adds `--remote-control` to the launch.
- Connect over SSH: make sure the box's sshd allows TCP forwarding on the SSH providers, and
  document the steps (host alias from the box's SSH config) in `run-an-agent.mdx`.

## Verification

- Gates per phase: `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test` (one at a time in a box).
- Docker: `node apps/cli/dist/index.js antigravity -n agy-smoke` in `examples/`, watch
  `~/.agentbox/logs/latest.log`; `agentbox antigravity login`; drive a real turn with `pnpm drive`;
  `-i "<prompt>"` queued run; `--resume`; a second box picks up the backed-up login.
- Hub: rebuild the standalone, restart with `AGENTBOX_HUB_BIN`, create an antigravity box from the web UI.
- Cloud: `prepare --provider hetzner --agents antigravity`, then one logged-in turn on Hetzner
  and one on e2b or vercel (covers glibc and the datacenter-IP question). Phase 2: `agentbox ls`
  shows working/idle and the session title. Destroy the smoke boxes at the end.
