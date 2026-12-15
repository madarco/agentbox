# Multi-hub: several hubs from one PC, CLI and tray

Status: Phase 0 done; the **selection slice** (below, 2026-12-15) delivers most of Phase 1 and
the pickers of Phases 3 and 5. Comes **after** the local-hub exception
([`local-hub-exception-plan.md`](./local-hub-exception-plan.md)), which is the foundation: that plan
ships "the configured remote hub + this machine's hub" (N=2) with rows tagged by their hub and the
tray's sources kept as a list. This plan turns N=2 into N, and does not redesign those shapes.
Deferred edge cases: [`multi-hub-backlog.md`](./multi-hub-backlog.md).

## The selection slice (2026-12-15)

The owner asked for explicit hub selection everywhere first: a global `--hub` flag on every
command, a project and global setting, a hub step in the setup wizard, and in the tray a hub
picker in the menu and in New Box, a Manage Hubs button where New Box hides "Deploy hub", and a
Settings > Hubs page. This slice takes the registry, credentials and keys of Phase 1 as designed
below, with one difference: **`relay.controlPlaneUrl` stays** (the reader sweep and the one-shot
migration remain Phase 1 work). It keeps meaning "this machine's control box": where this PC's hub
stores workspaces, what its relay polls for host-reach and where usage metrics go. Box records,
routing by record (Phase 2) and per-hub pollers (Phase 4) are not in this slice.

### Selection ladder

The hub the CLI and the tray talk to:

1. `--hub <name>` on any command;
2. `hub.default` (user config only: the project's `~/.agentbox/projects/<hash>/config.yaml`, then
   the global config; refused in an `agentbox.yaml`);
3. `hub.active` (`globalOnly`, written by `agentbox hub use` and the tray's picker);
4. the machine's control box (`relay.controlPlaneUrl`), else `local`.

Both keys name a hub (`local` or a registry name), never a URL; an unknown name is an error that
lists the known hubs (`hub target --json --all` warns on stderr and falls back instead, so a bad
value never blanks the tray). The configured control box is always listed: under its registry name
when registered, else under the implicit name `remote`, which keeps today's output stable.

### One `--hub` for every command

Commander parses options declared on the root program for every subcommand and a root `preAction`
hook fires before every action, so `--hub` is declared once in `apps/cli/src/index.ts`, resolved
once in that hook, and no command file changes. One wrinkle, measured with commander 12.1: this
CLI's root calls `enablePositionalOptions()`, and has to (without it `agentbox download env
--dry-run` loses `--dry-run`, and `shell exec`'s `passThroughOptions()` sees parent options). With
positional options a root option is only recognised BEFORE the subcommand: `agentbox --hub work ls`
works, `agentbox ls --hub work` is `unknown option '--hub'`. So one argv pre-pass (`hoistHubFlag`,
beside `rewriteProviderPrefix`) moves a `--hub <name>` / `--hub=<name>` found anywhere before `--`
to the front. It walks the real command tree to the leaf command and leaves the flag where it is
when it follows `--`, when the leaf passes options through (`passThroughOptions()` /
`allowUnknownOption()`) and the flag comes after its first operand (`shell exec box grep --hub x`),
or when the leaf declares its own `--hub`.

Collisions found: `checkpoint set-default` and `checkpoint rm` had a boolean `--hub` ("the hub's
copy, when the name exists here too"); it becomes `--remote`, the pair of the existing `--local`.
`hub add` was taken by the GitHub App repo authorizer (not surfaced since `gh` tokens); it becomes
`hub add-repo`, so `hub add <name> <url>` can register a hub as designed below.

The hook skips the internal workers (`_run-queued-job`, `_run-queued-prepare`, the login workers,
`_post-update-refresh`), `relay` and `herdr`: they do the machine's own hub work and must never
follow a user's choice.

**How the choice reaches every reader.** About 40 CLI paths read
`cfg.effective.relay.controlPlaneUrl` to mean "route to the control box". Instead of touching each,
`@agentbox/config` gets a process-level override (`setControlPlaneUrlOverride`): the hook sets it to
the selected hub's URL (or to none for `local`) and `loadEffectiveConfig` reports it with source
`cli`. Nothing is written to disk and nothing is exported to child processes. `resolveHubTarget`
honours it explicitly: `local` means `preferLocal`, a remote hub that is not this machine skips the
exposed-loopback shortcut.

**Credentials.** The CLI exports the machine control box's credentials at startup
(`AGENTBOX_HUB_API_KEY`, `AGENTBOX_RELAY_ADMIN_TOKEN`), and a few readers send those to "the
configured hub". When the selection is another remote hub, the hook re-scopes the two keys to that
hub's own bearers (`hubBearerFor`, never a key it did not issue) and pins the machine's originals in
`@agentbox/sandbox-core`, so a hub or relay daemon autostarted during the command still starts with
the machine's credentials. `AGENTBOX_CONTROL_PLANE_URL` is never changed.

### What lands

- `@agentbox/config`: `hub.active` (`globalOnly`), `hub.default` (new `userConfigOnly` flag), the
  override.
- `@agentbox/sandbox-core`: `hubs.json` reader/writer (0600), `devices.json` map (the old
  `device.json` keeps being read as one more entry, and stays written for the machine's control box
  so older relays keep working), machine-credential pin.
- CLI: `--hub` + hoist + hook; `hub ls`, `hub add <name> <url>` (then offers `hub login`),
  `hub rm <name>` (registry and that hub's device token; refuses `local` and the machine's control
  box), `hub rename <old> <new>`, `hub use <name> [--project] [--clear]`; `hub login [name|url]
  [--name]`, `hub set-url --name`, `hub setup`/`deploy` register the hub they point at (default
  `remote`, else derived from the host). Pointing the machine at another control box clears a
  `hub.active` that names a different hub, so the CLI follows the switch.
- `hub target --json --all`: `[{ name, mode, url, token, onThisMachine, active, controlBox,
  localBoxes? }]`, selected hub first, then `local`, then the other registered hubs. Old trays read
  the first active entry plus `local` and keep working.
- `agentbox install` (the setup wizard): a hub step after the system check: keep the current hub,
  use another registered one, connect to an existing hub (`hub login <url> --name`, which makes it the
  control box), or create one
  (`hub setup`, which deploys to Hetzner or DigitalOcean or exposes this machine). The flows run as
  child `agentbox hub …` commands, not reimplemented.
- Tray (`../agentbox-tray`, branch `nightly`): a Hub submenu in the menu (checkmark on the selected
  hub, choosing one runs `hub use`); a hub popup in New Box that switches the selected hub and
  reopens the form against it (its projects, providers and agents are that hub's); a Manage Hubs button where "Deploy hub" was hidden; Settings > Hubs (list with selected / control
  box / signed-in state, Use, Rename, Remove, Sign in, Connect a hub = `hub add` + `hub login`, Create a hub). TTY flows (`hub login`,
  `hub setup`) open in Terminal as "Deploy hub" already does.
- Docs: the public CLI reference and hub pages, the `agentbox-info` skill pages.

## Goals

1. **Local boxes and VMs next to a remote hub.** Delivered by the local-hub exception; kept working here
   as the `local` entry of the hub list.
2. **Personal use next to a team hub.** A user on a multi-user hub can run personal boxes whose boxes,
   logins, memory, history and usage never land on the team hub. Either on the PC's own hub, or on a
   second remote hub of their own (a personal control box).
3. **Stretch: the private cloud.** Enroll servers and Macs into a hub as engines that host many
   sandboxes, reached over a reverse connection (no open ports). Sketched in the appendix; its own plan
   when started.

## Non-goals

- Merging hubs server-side. Each hub stays the single owner of what it lists; clients (CLI, tray,
  plugin) do the multiplexing. The hub web UI stays a pure REST client of its own hub.
- A box moving between hubs. A box belongs to the hub that created it, for life (clone onto another
  hub is a create there).
- Team-hub policy (who may enroll what). Owned by the teams work (`docs/multi-pc-host-reach-backlog.md`,
  Stage 2).

## Where the code stands (verified 2026-12-06)

Everything that picks a hub assumes exactly one remote plus this machine:

| Seam | What it does today | File |
|---|---|---|
| Hub choice | One remote URL from `relay.controlPlaneUrl`, else the loopback hub; `preferLocal` flips to local | `apps/cli/src/commands/hub.ts:92` (`resolveHubTarget`) |
| Hub URL key | `relay.controlPlaneUrl`, **not** `globalOnly`; settable per project and from `agentbox.yaml` `defaults:` | `packages/config/src/types.ts:1562`, merge in `packages/config/src/load.ts:136`, `:211` |
| `hub.mode` | `auto`/`thin`/`local`, gates docker only | `packages/config/src/types.ts:1635`, `apps/cli/src/control-plane/remote-hub.ts` |
| Device token | ONE enrollment in `~/.agentbox/control-plane/device.json` (`{hubUrl, token}`) | `packages/sandbox-core/src/hub-device.ts:26`, `:84` (`deviceTokenFor`) |
| Bearer per URL | Explicit env key, then the device token if its hub matches, then the shared key in `control-plane.env` **for `configuredUrl`** | `packages/sandbox-core/src/hub-device.ts:136` (`hubBearerFor`) |
| Box→hub owner | Provider family (`docker`, unshared `remote-docker`, `vz*` = local) plus the recorded `cloud.controlPlaneUrl` | `apps/cli/src/control-plane/with-hub.ts:258` (`boxOwningHubIsLocal`), `box-plane.ts:72` (`resolveBoxPlane`) |
| Box ops | Owner-first, then retry "the OTHER hub" on `not_found` (exactly two candidates) | `apps/cli/src/control-plane/with-hub.ts:335` (`withOwningHub`) |
| Listing | One target, one fetch, one cache file (`hub-boxes-cache.json`); the local-hub exception adds the local merge | `apps/cli/src/control-plane/hub-list.ts:120` |
| Adoption | By-name miss asks the one configured remote hub | `apps/cli/src/control-plane/auto-adopt.ts:57`, `:68` |
| Create routing | local vs remote by provider + `cloud.viaHub` + `--via-hub`/`--local` | `apps/cli/src/control-plane/create-target.ts:74` |
| PC relay | One host-reach poller, for `relay.controlPlaneUrl` | `packages/relay/src/daemon.ts:101-138` |
| PC hub → control box | Provider mirror, create routing, manager heartbeats, all via one resolver | `packages/relay/src/workspaces/control-box.ts:51` (`resolveControlBox`), `apps/hub/lib/remote-hub.ts`, `apps/hub/server.ts:1171` |
| Tray | Follows `agentbox hub target --json`; a second target from `--local` for manager ops only | `../agentbox-tray/Sources/AgentBox/Source/HubTarget.swift:53-70`, `HubClient.swift:8`, `BoxSource.swift:9` |
| Plugin | `agentbox hub target --json` | `plugins/agentbox-status/hooks/register.tsx:72` |

Box ids are `prefix + 8 hex` (`packages/core/src/identity.ts:19`), unique per hub, not across hubs.

### A security hole to close first (Phase 0)

From code reading, not reproduced yet: `relay.controlPlaneUrl` is not `globalOnly`, so a cloned repo's
`agentbox.yaml` can set it under `defaults:`. Every resolver loads config from the cwd, so in that repo:

- creates route to the repo's URL, and `pushCreateSeed` (`create-target.ts`) uploads the project's
  `.env` files and approved `carry:` entries to it;
- `hubBearerFor` returns the shared admin key from `control-plane.env` when `url === configuredUrl`
  (`hub-device.ts:155`), and `configuredUrl` is the repo-chosen value, so a PC that ran `hub setup`
  hands its **hub admin key** to that URL;
- `resolveControlBox` (`control-box.ts:69`) presents the file key to any configured URL with no match
  check at all. It loads config from `$HOME`, so it is only reachable through the home folder's own
  files, but the rule should be the same everywhere.

The device token is safe (only ever sent to its issuer). This is independent of multi-hub and worth
shipping on its own; the multi-hub design depends on the same rule ("a repo never picks a hub").

## Design

### 1. The hub registry

A user-owned list of hubs, separate from the key registry (a map of named entries does not fit
`KEY_REGISTRY`'s flat `branch.leaf` keys):

```jsonc
// ~/.agentbox/hubs.json  (0600, written only by the CLI)
{
  "version": 1,
  "hubs": {
    "team":     { "url": "https://hub.acme.dev" },
    "personal": { "url": "https://116.203.123.112.sslip.io" }
  }
}
```

- `local` is implicit: always present, always this machine's hub (exposed or not). It cannot be removed;
  `hub.local: off` (replacing `hub.mode: thin`) hides it from create pickers on a thin machine.
- Commands: `agentbox hub add <name> <url>` (then offers `hub login`), `hub rm <name>`, `hub ls`
  (name, URL, signed in, reachable, version, role), `hub use <name>` (sets `hub.active`).
- `hub setup` / `hub deploy` register the hub they create under a name (default `personal` for the
  first, prompted after). `hub set-url` / `unset-url` become `hub add` / `hub rm` (no aliases, per the
  unreleased-project rule; migration below).
- `hub expose` changes nothing in the registry: an exposed hub is still `local` on this machine, and
  other machines `hub add` it.

**Credentials per hub.** `device.json` becomes a map keyed by normalized hub URL
(`control-plane/devices.json`), so `hub login` on a second hub does not log the first one out.
`deviceTokenFor(url)` keeps its signature and looks the URL up. The shared keys in `control-plane.env`
are written by `hub setup` for the hub it deployed; record that hub's URL in the file
(`AGENTBOX_HUB_URL=`), and `hubBearerFor` presents the file key only when the target equals that
recorded URL, never a config value. That rule is also the Phase 0 fix.

**Config keys** (no env vars):

| Key | Scope | Meaning |
|---|---|---|
| `hub.active` | `globalOnly` | The hub the CLI and tray treat as current: `local` or a registry name. Default: the only remote hub if exactly one is registered, else `local`. |
| `hub.default` | new `userConfigOnly` flag | Per-project default hub for creates and project-scoped reads. Settable in the global config or the user's project config (`~/.agentbox/projects/<hash>/config.yaml`), **refused in `agentbox.yaml`**. |
| `hub.local` | `globalOnly` | `on` (default) / `off`. Replaces `hub.mode`. |

The new descriptor flag `userConfigOnly` sits beside `globalOnly` (`packages/config/src/types.ts:1000`):
read from global + user project config, ignored with a warning in an `agentbox.yaml` `defaults:` block
(same mechanics as `load.ts:136-150`). `relay.controlPlaneUrl` is removed. Every reader gets the hub
from one resolver instead: `resolveHub(name | 'active' | {url})` in the CLI and a pure
`hubRegistry` reader in `@agentbox/sandbox-core` for the relay and the hub, replacing
`resolveControlBox`'s config read.

**Migration.** Existing users have `relay.controlPlaneUrl` in their global config and possibly a
`device.json`. On the first run of a CLI with the registry, if `hubs.json` is missing: register that URL
as `remote` (or the deploy record's name), move the device credential into `devices.json`, set
`hub.active` to it, and delete the old key. One-shot, logged once, not an alias. Project-scope values of
`relay.controlPlaneUrl` (allowed by `unset-url` today) become `hub.default` if they match a registered
hub, else are dropped with a warning; an `agentbox.yaml` value is never migrated.

### 2. Every box names its hub

- `BoxRecord` gets `hub: { url: string }` on every record. A local box records the local hub as
  `{ url: 'local' }` (a fixed sentinel, not the loopback URL, so changing `relay.port` breaks nothing).
  `cloud.controlPlaneUrl` stays as the box-side wire fact (where the box's relay is) and is no longer the
  ownership signal.
- One router replaces `boxOwningHubIsLocal` / `withOwningHub` / `resolveBoxPlane`'s config fallback:
  `withBoxHub(box, op)` resolves `box.hub.url` through the registry, gets the bearer per URL, runs the op.
  No "retry the other hub": with a recorded hub there is exactly one owner. For records written before
  the field, a migration fills it once: `cloud.controlPlaneUrl` if set, else `local` for the families
  `boxOwningHubIsLocal` lists today, else the active remote hub.
- `boxOwningHubIsLocal` survives only as the **create-time** rule "which providers can only run on this
  machine" (section 3).
- A record whose hub is no longer registered (`hub rm`) is listed with `hub: <url> (not registered)`
  and every op refuses with the `hub add` hint, rather than silently routing to the active hub.
- `state.json` keys adopted records by `(hub, id)` so two hubs minting the same 8-hex id never collide.

**Names across hubs.** Box names are unique per hub only. Resolution of a bare name:
1. local `state.json`, all hubs; one match wins;
2. several matches: refuse, listing them as `<hub>/<name>`, and ask for the qualified form or `--hub`;
3. no match: adopt by asking every **reachable, signed-in** registered hub in parallel within the
   existing 4 s budget (`auto-adopt.ts`), same ambiguity rule.

The qualified form `<hub>/<name>` cannot collide with `cp box:/path`, `docker:<host>` specs or git
refs; box names must then refuse `/` (check `packages/core` name validation; open question 3).

### 3. Create targeting

Precedence for which hub builds a box:

1. `--hub <name>` (and `--local`, which is `--hub local`);
2. `hub.default` for the project (user config only);
3. `hub.active`;
4. `local`.

Then the provider decides whether that hub can run it:

- **This-machine-only providers** (`vz*`, `docker`, an unshared `remote-docker` engine): only `local`
  can build them, unless the chosen hub runs on this machine (`onThisMachine`). With an **implicit**
  choice (steps 2-4) the create falls to `local` with a one-line notice; with an explicit `--hub` it is
  refused. That is today's `--via-hub` vs default semantics (`create-target.ts:84-96`), generalized.
- **Hub-routable providers**: built by the chosen hub; `cloud.viaHub=false` keeps meaning "build cloud
  boxes on `local`".
- A shared `remote-docker` engine is shared **with one hub** (`remote-docker share <host> --hub <name>`).

Everything the create sends goes **only** to the chosen hub: the project seed (`pushCreateSeed`), `carry:`
entries, agent credentials, the chosen account. Nothing is broadcast to other registered hubs.

### 4. Reads: `ls` and friends

- `ls` shows the active hub plus `local` (the local-hub exception's merge), grouped by hub when more
  than one appears. `ls --hub <name>` shows one hub; `ls --all` every registered hub, fetched in
  parallel, each with its own timeout, cache file (`hub-boxes-cache.<hash>.json`) and stale marker, so
  one dead hub never blanks the others.
- Every row carries its hub name; JSON output gains `hub`.
- Hub-scoped reads (`checkpoint ls`, `skills`, `memory pull`, `sessions`, `credentials`, `workspace`,
  `manager list`, `approvals`) take `--hub` and default to the project's `hub.default`, then
  `hub.active`. `approvals` is the exception: it lists **every** hub by default, because a missed
  approval is a stuck box (the reason switching alone was rejected).

### 5. The PC relay and PC hub with several hubs

The PC talks *to* hubs, not only through the CLI:

- **Host-reach poller per hub** (`daemon.ts:101-138` becomes a loop over signed-in hubs). A box on any
  hub can then reach this PC's files (`cp`, `tool.*`), each request still behind the PC-side approval.
  The approval text names the requesting hub. Per-hub switch `hub set <name> hostReach on|off`,
  default on for hubs where you are owner, off where you are a member (role from `/api/v1/me`).
- **Manager heartbeats** (`apps/hub/server.ts:1171`): per manager record, to the hub holding it.
- **Host session shipping** (`host sessions`) and **usage metrics push**: today they go to "the
  configured hub". Per project they go to that project's `hub.default`; with no default, to `local`
  only. Pushing a personal project's transcripts or usage to a team hub becomes opt-in.
- **Provider mirror** on the local hub's settings page (`apps/hub/lib/remote-hub.ts`): mirrors
  `hub.active`, labelled with its name.

### 6. Hub-owned data stays per hub

Skills, memory, history, subscriptions (accounts), workspaces, checkpoints (`repo:` keys) and custody
already live on one hub. Multi-hub keeps that and presents it as the separation it is:

- A box gets that data from **its** hub only. A personal box never sees the team hub's skills or
  memory; a team box never gets personal logins unless pushed to the team hub explicitly.
- Every command that moves data between the PC and a hub names the hub (`--hub`, default as in
  section 4): `skills` upload/download, `memory pull`, `credentials` add/renew, `hub credentials push`.
- **Credential renew fan-out** stays per hub: it renews only accounts that hub already holds.
- A workspace belongs to one hub (`workspace add --hub`). A folder may be a workspace on two hubs; the
  manager window and `tasks` then ask which.

### 7. Tray

Built on the local-hub exception's list of sources:

- **Targets:** `agentbox hub target --json --all` returns
  `[{name, mode, url, token, onThisMachine, active, reachable}]`. `HubTarget.resolveAll()` replaces
  `resolve()`; `resolveLocal()` becomes the `local` entry.
- **One `HubClient` + `HubAPIBoxSource` per hub,** under a `FleetSource` that implements `BoxSource`.
  Each `Box` is tagged with its hub name client-side (no `/api/v1` change). Box actions route by the tag.
  Hub-scoped calls (`createBox`, `fetchProviders`, `fetchAccounts`, skills, projects, workspaces)
  take an explicit hub.
- **Approvals and attention merged across every hub:** one list, one badge, notifications from all,
  each row naming its hub. Answers go to the hub that asked.
- **Boxes:** one menu section per hub (active first, then `local`, then the rest, collapsible), with a
  per-section "unreachable", "signed out" or "needs update" header instead of blanking the menu.
- **One SSE stream per hub** (`/api/events`), reconnecting independently; a refetch signal refetches
  that hub only. The per-hub `/api/v1` version gate already sits in `HubClient`.
- **New Box:** a hub picker defaulting to the same precedence as the CLI, with this-machine-only
  providers shown only under `local`.
- **Manager window and Settings pages** (General, Subscriptions, Skills, Providers): a hub picker at the
  top. Their contents stay single-hub.
- **Switching** (`hub use`) only changes which section is first and which hub new boxes default to.
  The tray re-reads targets on the existing target-change signal.

Update `../agentbox-tray/CLAUDE.md` and this repo's CLAUDE.md "AgentBox Tray" section with the new
`hub target --all` contract.

### 8. Plugin and hub web UI

- **agentbox-status plugin:** read `hub target --json --all`; the footer sums box counts across hubs,
  approval toasts come from every hub, and session scope works per manager record (records already carry
  `sessionId`).
- **Hub web UI:** stays single-hub. The identity area (`apps/hub/app/(iam)/components/identity.tsx`)
  and the local hub's "linked to a remote hub" banner list the registered hubs as **links only** (no data
  merge, no tokens). The local hub learns the list from the PC's registry, read-only.

## Security model

- **A repo never picks a hub.** Hub URLs live only in `hubs.json` and keys flagged `globalOnly` or
  `userConfigOnly`. `agentbox.yaml` can name neither (Phase 0).
- **A credential reaches only its issuer.** Device tokens per URL; the shared key only for the URL
  `hub setup` recorded; no config value can redirect either.
- **Data goes only where the box goes.** Seeds, carry, accounts, skills and memory move to the hub a
  command targets, never broadcast.
- **A team hub cannot reach personal boxes.** Personal boxes live on `local` or a personal hub, which a
  team hub's admin has no credential for. What a team hub *can* do to the PC is host-reach requests,
  each behind a PC-side approval naming the hub, and that can be turned off per hub.
- **Known Stage 2 holes stay open here** (any enrolled device can answer any approval on a team hub,
  `docs/multi-pc-host-reach-backlog.md`). Multi-hub does not widen them, but a team hub is where they
  bite.

## Phases

One session each, branched off `origin/nightly`. Each phase lands docs (`apps/web/content/docs`, the CLI
reference) in the same change.

### Phase 0: a repo cannot choose a hub (security, ship on its own)

**Done 2026-12-06** (`15bee9cdd` on `nightly`): `relay.controlPlaneUrl` and 8 other routing keys
(`relay.port`, `llm.proxyUrl`, `llm.proxyPort`, `update.registry`, `share.endpoint`, `bench.share`,
`bench.endpoint`, `bench.lab.endpoint`) are `globalOnly`; `control-plane.env` records its issuer as
`AGENTBOX_HUB_KEY_ISSUER`, and the shared keys are presented only to that hub. Open follow-ups: a repo
can still set `box.autoApprove*` and `tools.*`; `box.remoteDockerHost` was left per-project on purpose.
The live reproduction below was not run (unit-tested only). The original scope, kept for reference:

- Make `relay.controlPlaneUrl` `globalOnly` now (it is removed in Phase 1, but this fix ships first).
- `hubBearerFor`: present the `control-plane.env` key only for the URL recorded in that file at
  `hub setup`, not for `configuredUrl`; `resolveControlBox`: the same check.
- Files: `packages/config/src/types.ts`, `packages/sandbox-core/src/hub-device.ts`,
  `packages/relay/src/workspaces/control-box.ts`, `apps/cli/src/commands/control-plane.ts` (setup writes
  the URL).
- Tests: a project `agentbox.yaml` with `defaults.relay.controlPlaneUrl` is ignored with a warning;
  `hubBearerFor` never returns the file key for a different URL.
- Live: first reproduce the hole (an `agentbox.yaml` pointing at a scratch HTTP listener, check whether a
  create sends seed or bearer), then confirm the fix with the same setup.
- Size: S.

### Phase 1: the hub registry and per-hub credentials

- `hubs.json` reader/writer in `@agentbox/sandbox-core`; `devices.json` map; `hub add|rm|ls|use`;
  `hub login <name|url>`; `hub.active`, `hub.default` (+ the `userConfigOnly` descriptor flag),
  `hub.local`; one-shot migration; `resolveHub()` replacing `relay.controlPlaneUrl` readers (57 files
  today; mostly mechanical, through the resolver) and `hub.mode` readers.
- `hub target --json --all`; `hub target --hub <name>`.
- Tests: registry parse/write, migration (with and without a device credential, project-scope value,
  `agentbox.yaml` value ignored), bearer per URL, `userConfigOnly` refused in `agentbox.yaml`. HOME
  isolation per test file (apps/cli tests have none by default).
- Live: migrate a real config pointing at the Hetzner control box; `hub ls`, `hub login` on a second
  hub keeps the first signed in.
- Size: M-L (the reader sweep is the bulk).

### Phase 2: boxes name their hub; routing and names

- `BoxRecord.hub`, record migration, `withBoxHub`, `resolveBoxPlane` from the record, adoption across
  hubs, `(hub, id)` keys in `state.json`, `<hub>/<name>` refs and the ambiguity refusal, unregistered-hub
  refusal.
- Every caller of `withOwningHub` / `withHubClient({preferLocal})` on a box moves to `withBoxHub`.
- Tests: routing table per record shape, ambiguity, unregistered hub, id collision.
- Live: two remote hubs + local; the same box name on two hubs; lifecycle and git ops on each.
- Size: M.

### Phase 3: create targeting and per-hub reads

- The precedence and provider rules in `create-target.ts` and the agent launchers (`create-action.ts`),
  `--hub` on create/launchers, `remote-docker share --hub`.
- `ls` grouping, `--hub`, `--all`, per-hub caches; `--hub` on the hub-scoped reads; `approvals` across
  all hubs.
- Tests: precedence matrix (flag/default/active/local × provider kinds × explicit/implicit), seed push
  goes only to the target.
- Live: personal project → personal hub, work project → team hub (via `hub.default`), vz with an
  implicit team default falls to local, explicit `--hub team` with vz refused.
- Size: M.

### Phase 4: the PC relay and hub per hub

- Host-reach poller per signed-in hub with the per-hub switch and role default; approvals name the
  hub; manager heartbeats per record; host-session shipping and usage push per project default;
  provider mirror labelled.
- Files: `packages/relay/src/daemon.ts`, `host-reach-poller.ts`, `host-reach-prompts.ts`,
  `apps/hub/lib/manager-heartbeat.ts`, `apps/hub/lib/remote-hub.ts`, `apps/hub/server.ts`.
- Live: a box on each remote hub does `agentbox-ctl cp` from the PC; the approval names the right hub;
  turning host-reach off for one hub declines its requests.
- Size: M.

### Phase 5: tray

- `hub target --all`, `FleetSource`, sections, merged approvals/notifications, SSE per hub, hub pickers
  in New Box, Manager window and Settings.
- In `../agentbox-tray` (lands on its `nightly` branch per that repo's flow); update both CLAUDE.md
  files.
- Live: tray smoke test against local + two remote hubs, one of them stopped mid-run (its section
  shows unreachable; the others keep updating).
- Size: M-L.

### Phase 6: plugin, hub web UI links, docs sweep

- agentbox-status plugin on `--all`; hub list links in the web UI; the public docs page for multi-hub
  (concepts, `hub add/use`, `--hub`, `hub.default`, the security model in one paragraph).
- Size: S-M.

### Phase 7 (stretch): the private cloud

Its own plan when started; design sketch in the appendix.

## Live verification setup (two hubs at once)

Cheapest first, per [`docs/hub-testing.md`](../hub-testing.md):

- **local**: the PC's hub.
- **hub A**: the real Hetzner control box (`hub deploy hetzner --ref <branch>`), as the "team" hub with
  a second member signed in via a magic link (owner's hub-test rule: no passwords).
- **hub B**: `hub expose` inside an agentbox docker box (or the always-on hub-test VM), as "personal".
  A scratch-HOME hub on the PC must set `relay.port` in its own `config.yaml`, or it takes 8787 from the
  real hub.

Every phase from 2 on is signed off against all three at once.

## Risks

- **The reader sweep (Phase 1).** 57 files read `relay.controlPlaneUrl`. Missing one leaves a path on
  "the old single hub". Mitigation: delete the key outright so the compiler finds every reader, and keep
  a test asserting no source mentions it.
- **Approvals across hubs.** If any client still reads approvals from one hub, a box stalls silently.
  The tray, plugin and `approvals` must all be on `--all` before the release that ships Phase 3.
- **Cost per tick.** The tray and plugin poll every hub; several remote hubs multiply requests. SSE per
  hub keeps it to one connection each; polling fallbacks need a per-hub backoff.
- **Migration surprises.** A user with `relay.controlPlaneUrl` in a project scope today loses it unless
  it matches a registered hub. Logged once, with the `hub.default` command to restore it.
- **Role-based defaults** depend on `/api/v1/me` returning the role reliably on every hub version the
  CLI supports.

## Open questions for the owner

1. **Registry storage:** a separate `~/.agentbox/hubs.json` (proposed: named entries do not fit
   `KEY_REGISTRY`), or encode hubs as config keys?
2. **Migration:** one-shot conversion of `relay.controlPlaneUrl` into the registry and removal of the
   key (proposed), or keep the key as the name-less "default remote hub"?
3. **Qualified box refs:** `<hub>/<name>` (proposed; box names then refuse `/`), or `name@hub`?
4. **Personal logins on a team hub:** only what a create on that hub needed plus explicit pushes
   (proposed), or a per-hub account allowlist?
5. **Tray layout:** sections per hub (proposed) or a picker that shows one hub's boxes at a time
   (approvals still merged either way)?
6. **Host-reach default per hub:** on where you are owner, off where you are a member (proposed), or
   on everywhere?
7. **Phase 0 timing:** ship the security fix now on its own, ahead of the local-hub exception?

## Appendix: the private cloud (stretch)

Goal: enroll machines into a hub as **engines** that host many sandboxes: a Linux server running docker
boxes, a Mac running vz VMs. Like `remote-docker share` today, but with no inbound port on the engine
and covering providers a hub cannot drive over SSH (vz needs a helper process spawned on the Mac itself).

**Shape.**

- `agentbox hub engine enroll <hub>` run **on the engine**: installs or reuses agentbox, enrolls the
  machine with the device flow (`hub login`), and registers it as an engine with its providers and
  capacity. The engine runs its own hub as an **executor**.
- **Reverse channel:** the engine dials the hub, as the host-reach poller does today
  (`packages/relay/src/host-reach-poller.ts`: SSE with long-poll fallback, device token, presence by
  connection). Lifecycle and create are request/response jobs over it. Attach, web, VNC and the box
  bridge need **streams**: a multiplexed tunnel (WebSocket mux over the device token) carried by the
  same connection.
- **Ownership:** the hub is the owner of record (it lists the box, takes operations, holds hub-owned
  data). The engine's hub is the executor (runs the provider, holds runtime state). An engine box's
  `hub` is the hub; its record also names the engine (`engine: <machineId>`).
- **Box relay:** the box talks to the engine's relay (fast, works through hub outages). That relay
  forwards status, approvals, history and memory upstream over the channel.
- **Offline:** an engine whose channel is gone shows `offline` and its boxes `unknown`; operations and
  creates aimed at it fail fast with that reason (no queueing). A sleeping Mac is the common case.
- **Placement:** create on a hub picks an engine by provider and capacity (`--engine <name>` to pin);
  a vz create needs a Mac engine.

**Relation to multi-hub.** Orthogonal: an engine enrolls into one hub, and that hub's boxes on it show in
every client exactly like its cloud boxes. This PC can itself be enrolled as an engine of a hub; its
boxes then belong to that hub (owner of record), not to `local`.

**Risks.** Two records per box (owner vs executor) and which state wins; version skew between the
engine and the hub (the executor protocol needs its own version); a compromised hub can create and exec
on every engine (acceptable for single-owner VMs, needs per-owner engine targeting before teams use it);
docker engines bind-mount checkouts, so a remotely started docker box needs the repo on that engine
(the multi-PC checkouts registry knows which); streams are the expensive part and gate remote
attach/VNC.
