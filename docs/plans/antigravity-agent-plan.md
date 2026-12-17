# Add Antigravity (`agy`) as a built-in TUI agent

## Context

Google's Antigravity CLI (`agy`, the successor of Gemini CLI) is not in AgentBox. The goal is
`agentbox antigravity` (alias `agy`) working like `agentbox pi`: derived image, login, attach,
`-i` queued runs, dashboard, hub create, on every provider.

Template: the Pi commit `1532628e5` (64 files) plus its follow-ups (`123020491` history,
`9f7c2374a` skills, `077e14436` live status).

Facts measured so far (agy 1.5.32, official docs + the binary on this Mac):

- Single Go binary, no Node. Linux x64/arm64 tarballs behind a manifest
  (`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`
  -> `{version,url,sha512}`).
- All state under `~/.gemini/` (`antigravity-cli/` for the CLI, `config/` shared with the app).
  No documented env var relocates it.
- Login: on macOS the token is in the Keychain, so there is **no host login file to seed**.
  On Linux without D-Bus it falls back to a file (path unverified). `agy login --no-browser`
  is the headless flow; `agy login --status` exits 0/1. API-key mode needs `GEMINI_API_KEY`
  **and** `"modelProvider":"gemini"` in settings.
- Flags: `-i "<prompt>"` (seed prompt, stay interactive), `-p` (headless), `-r <uuid>`,
  `--dangerously-skip-permissions`, `--settings <json|file>` (per-session override),
  `--model`. `AGY_CLI_DISABLE_AUTO_UPDATE=true` stops the self-updater.
- Hooks in `~/.gemini/config/hooks.json` (`SessionStart`, `PreInvocation`, `PostInvocation`,
  `PreToolUse`, `PostToolUse`, `Stop`; no approval event). A `title`/`statusLine` command gets
  `agent_state` and `tool_confirmation_pending` on every state change.
- Transcripts: `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`.
- Forum reports of `403 UNSUPPORTED_LOCATION` from datacenter IPs after OAuth login.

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

Status: plan, not started. Branch `feat/antigravity-agent` off `origin/nightly`; keep
`docs/plans/antigravity-agent-backlog.md` live. One phase per session; Phases 1-3 run in a box.

## Phase 0: live PoC (gates the rest; results go in the plan doc)

In a plain `agentbox/box:dev` container, as `vscode`:

1. Install from the manifest on arm64 and amd64; `ldd agy` (static? matters for Vercel AL2023).
2. `agy login --no-browser` with no D-Bus: which file appears under `~/.gemini`, its shape,
   whether a refresh rewrites it. **Needs the owner once, to paste the auth code.**
3. Copy that file into a second container: `agy login --status` and one real turn.
4. Symlink the credential file into `/run`-style creds dir (the Pi layout): does agy's atomic
   rewrite replace the symlink? If yes, the credential stays a real file in the volume.
5. `--settings` file: does it merge with `settings.json`; does a `trustedWorkspaces` entry
   suppress the trust prompt; can first-run onboarding be skipped (`cache/onboarding.json`).
6. `--dangerously-skip-permissions`, `-i "<prompt>"`, `-r <uuid>` in tmux.
7. Hook and `title`-command payloads; which one reports "waiting for approval".
8. One turn from a Hetzner box with OAuth and with `GEMINI_API_KEY` (the 403 report).
9. The same token live in two boxes: does a refresh in one invalidate the other (decides
   whether the fan-out must push every refresh).
10. `agy --remote-control` inside a docker box (no systemd, no D-Bus): does the session show
    at antigravity.google.com and take a prompt.
11. The App's Connect over SSH against a Hetzner box (glibc, `AllowTcpForwarding`, where it
    writes credentials under `~/.gemini`, whether it collides with the box's `agy` session).
    Note which providers have no SSH path (vercel, e2b; check docker).

No-go only if OAuth login cannot persist in a container and API-key mode also fails.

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

## Phase 4: the Antigravity app (if Phase 0 items 10-11 pass)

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
