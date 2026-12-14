# Local boxes beside a remote hub (the local-hub exception)

Status: **Phases 1-3 done, Phase 5 docs done** (2026-12-06; Phase 1 in #680, Phase 2 in #681, Phase 3
in #682). Open: Phase 4 (tray), the root `CLAUDE.md` lines, and the sign-off on the owner's Mac. Every open question is decided (see "Decisions").
Release-scoped: it ships with the multi-user hub now on `nightly`, so a user who configures a remote
hub keeps their local docker boxes and Apple VZ VMs.

Baseline the citations were checked against: this repo on `nightly` at `15bee9cdd`, the tray
(`../agentbox-tray`) on `nightly` at `2590346`. Line numbers drift; search for the named symbol if a
line has moved.

## Why

Today a configured control box (`relay.controlPlaneUrl`) turns this machine into a thin client:

- `docker` / `remote-docker` creates are refused (`dockerProvidersHidden`,
  `apps/cli/src/control-plane/remote-hub.ts:34`; `dockerProviderRefusal`, `:133`), driven by the
  `hub.mode` config key (`packages/config/src/types.ts:1640`).
- `vz`, `vz-omarchy` and `vz-macos` are **not** refused (`isDockerProvider` covers only docker and
  remote-docker, `remote-hub.ts:16`), and their creates already stay local because they are not
  hub-routable (`hubCanRunEngine`, `apps/cli/src/control-plane/remote-docker-share.ts:389`, called
  from `resolveCreateTarget`, `apps/cli/src/control-plane/create-target.ts:82`). But the box is then
  invisible: `fetchBoxListing` reads one hub (`apps/cli/src/control-plane/hub-list.ts:120-195`), the
  tray follows one hub (`HubTarget.resolve()`, `../agentbox-tray/Sources/AgentBox/Source/HubTarget.swift:56`),
  and every mutating `agentbox git` op answers `not_found`.

The two "won't fix" rows in `docs/workspaces-remote-hub-backlog.md` are exactly this: item 3 (`git`
ops on a local box, line 13) and item 15 (a local box invisible to `ls`, line 27). This plan makes
the combination supported.

## Decisions (owner, 2026-12-06)

1. **`ls` with two hubs** prints one section per hub.
2. **Approvals of a local box stay local.** They are answered on this Mac (CLI, tray, the local hub's
   web UI) and never mirrored to the control box.
3. **The tray shows this Mac's docker boxes and VMs.** (Widened on 2026-12-06 from "local VMs
   only".) It merges the local hub and lists its `docker`, `vz`, `vz-macos` and `vz-omarchy` boxes
   (`FleetSource.localProviders` in the tray). The tray's structure is the multi-hub one, so
   multi-hub later only widens that filter.
4. **The tray creates local boxes.** (Reversed on 2026-12-06; first decided as "no tray create of
   local boxes".) The tray's Create Box panel lists this Mac's Docker, Ubuntu, macOS and Omarchy
   providers under a "Local" divider, below the control box's providers. Their bake and create go to
   this Mac's hub, with the control box's project matched to a local folder project by its git
   origin (the most recently used when several match). With no matching folder the create fails and
   asks for Add Project: this Mac's hub has no worker to clone a repo.
5. **Delete the `hub.mode` config key** entirely (`auto`, `thin`, `local`), with no alias,
   deprecation or migration (the project is unreleased). Nothing in config gates docker any more.
6. **`docker:hub` stays the default provider after a hub deploy** (`ensureHubDockerTarget`,
   `apps/cli/src/control-plane/hub-docker-target.ts:61`). Local boxes are opt-in per create
   (`--provider docker|vz|…`).
7. **Login renewal reaches local boxes** through the local hub, as well as the control box's boxes
   through the control box.
8. **One line at create** when a local box is built beside a control box, saying it stops with this
   Mac.
9. **Shape it for multi-hub** (the six shapes below), so [`multi-hub-plan.md`](./multi-hub-plan.md)
   extends this work instead of redoing it.
10. **Live verification** runs on the owner's Mac against the real Hetzner control box. A scratch
    `HOME` is used only for the `hub expose` dedupe check.

## Goal

With a remote hub configured, on the PC:

1. `agentbox create|claude|codex|… --provider docker|vz|vz-omarchy|vz-macos` builds the box on this
   machine, owned by this machine's hub, with no refusal. It prints one line that the box stops with
   this Mac.
2. `agentbox ls`, the dashboard, `inspect` and `status` show those boxes next to the control box's.
3. Every box operation (lifecycle, git, services, URLs, approvals, login renewal) reaches the hub that
   owns the box.
4. The tray shows this Mac's VMs next to the control box's boxes, with their approvals, and routes
   each action to the VM's own hub.

## Non-goals

- **Multi-hub proper**: the hub registry, named hubs, `hub use`, several remote hubs, `BoxRecord.hub`
  and `(hub, id)` keys, a relay poller per hub. That is [`multi-hub-plan.md`](./multi-hub-plan.md),
  a separate, later release.
- **The device engine / private cloud**: the control box creating and driving VMs on an enrolled PC
  or server over a reverse channel. Stretch goal, in the multi-hub appendix.
- Showing local boxes in the **control box's** web UI or box list, or answering their approvals from
  another device (decision 2).
- Any change on the control box. Every phase here is PC-side (CLI, the PC's own hub, the tray), so an
  existing control box works unchanged.

## Relation to multi-hub: build its shapes now

Nothing here is "multi-hub's data model at N=2" (no registry, no record migration). But wherever this
work needs a structure that multi-hub also specifies, it builds multi-hub's version, so nothing is
thrown away later:

| Shape built here | Multi-hub later |
| --- | --- |
| `ls` listing = a list of sources, one per hub, merged by a pure function; one section per hub | more sources; section headings become registry names |
| One `ls` cache file **per hub**: `~/.agentbox/hub-boxes-cache.<key>.json`, key = first 12 hex of `sha256(url)`, the local hub keyed `local`; token-free | same files, more keys |
| `ls --json`: each box carries `hub: {name, url}`, `name` is `local` or `remote` | `name` becomes the registry name |
| `agentbox hub target --json --all`: `[{name, mode, url, token, onThisMachine, active, localBoxes?}]`, at most two entries | more entries, plus `reachable` |
| Tray: `FleetSource: BoxSource` owning one `HubAPIBoxSource(target:)` per entry; box ops dispatched on a client-side hub tag on `Box`; approvals carry their member | more members; the local-provider filter on the local member widens |
| `hostedHere` on the PC hub's Box payload, from the ownership predicate moved to `@agentbox/core` | computed from `record.hub` instead; the field stays |
| One CLI router for box ops (`withOwningHub`), with a guard test forbidding `withHubClient({})` around a box id | the router's body resolves `box.hub`; call sites unchanged |

## Where the code stands (verified)

- **Create routing**: docker and vz creates resolve to `{where: 'local'}` (`create-target.ts:82-94`).
  The docker refusal happens before routing, in the callers (Phase 3).
- **Ownership predicate**: `boxOwningHubIsLocal` (`apps/cli/src/control-plane/with-hub.ts:258-264`)
  is true for every vz kind, and for docker and remote-docker unless the record names a control box
  (`cloud.controlPlaneUrl`) that built it (a `hostSeeded` record stays local). Cloud providers are
  always false. vz records never carry `controlPlaneUrl`.
- **Lifecycle routing**: `withOwningHub` (`with-hub.ts:335-404`) tries the owner, then exactly one
  other hub on `not_found`. Already used by `status`, `pause`, `start`, `stop`, `unpause`, `destroy`,
  `url`, `screen`, `services`, `logs`, `checkpoint`, `dashboard`, `service-action`,
  `service-factory`, `apply-restore`. `clone` and `prune` pass `preferLocal: boxOwningHubIsLocal(...)`
  (`clone.ts:158`, `prune.ts:123-126`); `upload` uses `hostFileHubIsLocal` (`upload.ts:56`).
- **Relay and approvals per box**: `boxAnswersOnLocalHub` (`apps/cli/src/control-plane/box-plane.ts:47`)
  sends `shell`, attach, `agent approvals` and the dashboard's per-box prompt stream to the local hub
  for a local box.
- **Dashboard**: `listDashboardBoxes` already merges `state.json` with the hub listing
  (`apps/cli/src/dashboard/box-list.ts:59-63`).
- **Timeline and usage**: events this machine produces for its own boxes are forwarded to the
  control box (`packages/relay/src/workspaces/timeline-sink.ts`), and usage is contributed
  (`apps/web/content/docs/cli.mdx:316`).
- **The listing is not a list today.** The cache is one file, `{version: 1, fetchedAt, boxes}`
  (`hub-list.ts:65`, `:101-105`), not keyed by hub. Phase 1 builds the per-hub shape.
- **The tray's sources are not a list today.** One `HubClient` caches the configured target
  (`cachedTarget`, `HubClient.swift:12`) plus a local target used only to retry manager ops a control
  box refuses with `wrong_host` (`cachedLocalTarget`, `:15`; `localHubTarget()`, `:986`;
  `BoxSource.swift:406-422`). Phase 4 builds `FleetSource`.
- **The Box payload has no ownership fact.** `/api/v1/boxes` carries `provider`
  (`packages/hub-api/src/boxes.ts:236`) but not `cloud.controlPlaneUrl` or `hostSeeded`, so the tray
  cannot apply the predicate. The CLI can, by joining with `state.json`. Phase 1 adds `hostedHere`.
- **Box ids** are unique per hub only (a prefix plus 8 hex), so a client-side `boxId → hub` map is
  the wrong key for N hubs; the tag goes on the `Box` value.

## Phase 0 (landed): a repo cannot choose the hub

Done on `nightly` in `15bee9cdd`. `relay.controlPlaneUrl` and eight other routing keys
(`relay.port`, `llm.proxyUrl`, `llm.proxyPort`, `update.registry`, `share.endpoint`, `bench.share`,
`bench.endpoint`, `bench.lab.endpoint`) are read from the global config only; a project or
`agentbox.yaml` value is ignored with one warning. `control-plane.env` records the hub its shared
keys were issued for (`AGENTBOX_HUB_KEY_ISSUER`), and `hubBearerFor`, `resolveControlBox`,
`resolveCustodyTarget`, `loadControlPlaneEnv` and the relay admin export present those keys only to
that hub. This also makes the configured hub independent of the cwd, which the per-hub `ls` sections
rely on.

Follow-ups, outside this plan: a repo can still set `box.autoApprove*`
(`packages/config/src/types.ts:1260`, `:1266`) and `tools.*` (`:1817`, `:1823`). Track them in the
multi-hub plan's security section.

## Phase order and release options

**Order**: Phase 1 (listing) and Phase 2 (routing) land before Phase 3 deletes the docker gate, so no
build ever has "local docker builds but is invisible or unmanageable". Phase 4 (tray) depends on the
`hub target --json --all` and `hostedHere` contracts from Phase 1. Phase 5 is the docs sweep and the
sign-off; each earlier phase still updates the public docs it touches, in the same change (repo rule).

**Release options**

1. **CLI first, tray trailing.** Ship Phases 1-3 and 5 (CLI and docs). The tray's `FleetSource`
   ships on the tray's own `nightly` 1 to 2 days later. Until then a tray user with a control box does
   not see local VMs in the tray, which is today's behaviour, not a regression.
2. **Hold for the tray.** One release with everything, 1 to 2 days later. Better if the tray is how
   people will use vz (Open Screen, the memory meter).

The CLI half is about a day of agent work plus review and a live check; the tray is the long pole.

## Phases

One session each. Unit tests are pure (no docker, no network). Any `apps/cli` test file that touches
`~/.agentbox` sets `HOME` to a temp dir: those tests have no HOME isolation and otherwise write to the
real home.

### Phase 1: ownership on the wire, per-hub listing, `hub target --all`

**1a. Move the predicate to `@agentbox/core`**

- Move `boxOwningHubIsLocal`, its `HubOwned` type and `isDockerProvider` from
  `apps/cli/src/control-plane/with-hub.ts:258-270` and `remote-hub.ts:16` into a new
  `packages/core/src/box-ownership.ts`, exported from `packages/core/src/index.ts`. Both `apps/cli`
  and `apps/hub` already depend on `@agentbox/core`. Update the CLI imports (`with-hub.ts`,
  `box-plane.ts`, `remote-hub.ts`, `list.ts`, and every other importer; `grep boxOwningHubIsLocal`).
- Unit test the predicate in `packages/core/test/`: every vz kind, docker, remote-docker with and
  without `cloud.controlPlaneUrl`, a `hostSeeded` docker record, a cloud provider (false even when
  `hostSeeded`).

**1b. `hostedHere` on the Box payload** (a PC-hub change; the control box is not touched)

- Contract: add `hostedHere: z.boolean().optional()` to `boxSchema`
  (`packages/hub-api/src/boxes.ts:170`), described as "this hub owns and runs the box itself, whether
  or not a control box is configured; read it only from the local hub's listing". Regenerate the
  OpenAPI fixture if the hub tests compare against one (`apps/hub/test/fixtures/openapi-hand-written.json`).
- Compute it in `apps/hub/app/(boxes)/lib/box-view.ts`: `mapBox` (`:194`) from the record's
  `provider` and `cloud`; `mapJobToBox` (`:442`) from `job.providerName` (a job on the PC hub's queue
  is a local create); `mapRegistrationToBox` (`:372`) from the registration's backend and recorded
  control-box URL where present, otherwise `false`.
- Rebuild the standalone and restart the hub to test it (CLAUDE.md, the hub rule).
- Clients must tolerate it missing: a PC hub daemon started before the upgrade keeps serving the old
  payload until restarted. The CLI then falls back to the predicate joined with `state.json`; the
  tray's vz-only filter is exact without it (every vz kind is local-owned).

**1c. `agentbox hub target --json --all`** (`apps/cli/src/commands/hub.ts:378-406`)

- Returns `[{name, mode, url, token, onThisMachine, active, localBoxes?}]`:
  - no control box: one entry, `name: "local"`, `active: true`;
  - a control box on another machine: `{name: "remote", active: true}` plus `{name: "local",
    active: false, localBoxes: n}`, where `n` counts `state.json` records (`readState`,
    `packages/sandbox-core/src/state.ts:91`) for which the predicate is true. Adopted control-box
    boxes also sit in `state.json`, so count by predicate, not by record;
  - the control box is this machine (`hub expose`, `resolveHubTarget`'s loopback branch,
    `hub.ts:109-118`): one entry.
- `hub target --json` and `hub target --json --local` stay byte-identical, for older trays and for
  the tray's manager retry.

**1d. The merged listing** (`apps/cli/src/control-plane/hub-list.ts`)

- `BoxListing` (`:71`) becomes `{sources: HubListing[], boxes}`, where each `HubListing` is
  `{hub: {name, url, mode}, boxes, stale, fetchedAt?, reason?}` and `boxes` is the flattened, tagged
  set. A pure `mergeListingSources(sources)` holds the rules below.
- Ask the local hub only when a remote hub is configured, it is not this machine, and either the
  local hub is already running or `localBoxes > 0`. Autostart it only in the second case, and never
  under `quiet` (`inspect`, `status --json`). Thin clients with no local boxes pay nothing.
- Fetch both in parallel, each with its own `HUB_LIST_TIMEOUT_MS` (`:34`), so `ls` stays at about
  1.5 s worst case. The in-process memo (`HUB_LIST_MEMO_MS`) memoizes the merged result.
- From the local source keep only rows with `hostedHere === true` (fallback: the predicate joined
  with `state.json` when the field is absent). The local hub can list adopted cloud boxes; those
  belong to the remote source.
- Dedupe by id: when both sources list an id, the remote row wins.
- Offline: each source falls back to its own cache file. A remote that is down or answers 401 no
  longer empties `ls`: local rows stay live, and the existing hints (`no-token`, `unauthorized`,
  "hub unreachable, showing boxes as of …") apply to the remote section only.
- Cache: `hubBoxesCachePath` (`:65`) becomes per hub, as in the shapes table. On the first run the
  old `hub-boxes-cache.json` is read once as the configured hub's file, then removed after the new
  file is written.

**1e. Callers**

- `apps/cli/src/commands/list.ts`: with one source the output is exactly today's. With two, one
  section per hub under a heading (`This Mac`, and the control box's host), each with its own stale
  note; project grouping and `-g` apply inside each section. The VNC link target (`:729`) and
  `withLocalIndices` (`:672-690`) use the row's own source. `--json` stays one flat array; each box
  gains `hub: {name, url}`.
- `apps/cli/src/commands/inspect.ts:126` (`hubRowFor`): look the id up across sources.
- `apps/cli/src/dashboard/box-list.ts:59-63`: consume the merged listing; check `mergeApiBoxes`
  still counts a local box once (it keys by sandbox id).
- The `(inactive)` docker marking in `list.ts` stays until Phase 3 deletes it.

**Tests**: `mergeListingSources` (filter by `hostedHere` and by the fallback, remote wins on a
duplicate id, one source renders as today, stale per source, `hub expose` collapses to one source);
per-hub cache files, token-free, and the one-time read of the old file; `hub target --json --all` for
the three topologies and the unchanged `--json` / `--local` output; extend
`apps/cli/test/box-listing.test.ts`, `list-docker-hub.test.ts`, `dashboard-box-list.test.ts`,
`live-status-hub-quiet.test.ts` (quiet never autostarts); a hub test that `mapBox` sets `hostedHere`.

**Live verification** (the owner's Mac, configured against the real Hetzner control box; a vz box
created with `--provider vz`, which already stays local today):

- `ls` shows a `This Mac` section with the vz box and the control box's section; `ls --json` tags
  each box; `hub target --json --all` has two entries with `localBoxes: 1`.
- Make the control box unreachable from the Mac (firewall its address, or drop the network): the vz
  box stays live, the remote section shows as cached.
- Scratch `HOME` only for the dedupe: `hub expose` in a scratch home (with `relay.port` set in its
  config so it never binds the real hub's port), then `ls` and `hub target --json --all` show one
  hub and `ls` is byte-identical to today.

### Phase 2: one router for every box operation

`withOwningHub` (`apps/cli/src/control-plane/with-hub.ts:335`) is the router. It keeps its name and
signature; multi-hub later swaps its body.

| Call site | Today | Change |
| --- | --- | --- |
| `apps/cli/src/commands/git.ts:205` (push, push-host), `:282` (pull, checkout + pull), `:333` (checkout), `:354` (branch) | `withHubClient({})`: the configured hub | `withOwningHub(box, …)`, `reportBoxNotOnAnyHub` on `not-found`. Closes backlog item 3. |
| `apps/cli/src/commands/assign.ts:34` | the box's `controlPlaneUrl`, else the configured hub | For a local-owned box, refuse in one line: owners exist only on a hub with users, and this box is on this Mac's hub. |
| `apps/cli/src/commands/control-plane.ts:1955` (`hub approvals list`) and `:1989` (`answer`) | the configured hub only | Read both sources, one section per hub; `answer` goes to the hub the id came from (an id is looked up on each hub). |
| `apps/cli/src/commands/credentials-manage.ts:497` (`boxIdsOf` for `--box`) | one hub's `listBoxes()` | Resolve refs from the merged listing; group ids by hub. |
| `apps/cli/src/lib/login-fanout.ts:32` (`fanOutLogin`) | one hub, chosen by `preferLocal` | Decision 7: with a remote hub configured and `localBoxes > 0`, run the renew on the control box and on the local hub, each for its own boxes. `--box` ids go to the hub that owns each. |

As built: `hub approvals` and `credentials renew` read the hubs through `resolveHubClients`
(`apps/cli/src/control-plane/hub-targets.ts`); `--json` tags each approval with `hub` only when two
hubs answered. A pasted kind (setup token, API key) renewed with `--box` naming a box on this
machine's hub is refused with a pointer to `--local`: the pasted token lands on the control box,
and this machine's hub keeps its own copy. A git op's own `not_found` (a branch git could not find)
is not retried on the other hub (`onOwningHub` in `git.ts`).

Intentionally single-hub, no change: `hub boxes list` (`control-plane.ts:1921`, has `--url`), `hub
pull` / `hub adopt` (`resolveHubBox`, `hub.ts:529`, the control box by definition), and the hub-owned
domains that pick their hub through `workspaceHub()` / `hubOf()`: workspaces, tasks, managers,
projects, skills, memory, sessions, instructions, bench, perf, git accounts.

**Tests**: extend `apps/cli/test/with-owning-hub.test.ts` with a git op on a docker and a vz record;
a renew test that calls both hubs when local boxes exist; a source-scan guard in the style of
`apps/cli/test/service-create-routing.test.ts`: no file under `apps/cli/src/commands/` wraps a call
taking `box.id` in `withHubClient({})` (allowlist the single-hub commands above by name).

**Live verification** (owner's Mac, real control box): on the vz box, the five ops of backlog item 3
(`git push`, `git push --host-only`, `git pull`, `git checkout`, `git branch`) all succeed instead of
`box <id> not found`; a host-action approval raised by the vz box shows in the `This Mac` section of
`hub approvals list` and is answered from there; `credentials renew` reaches it. Repeat on a docker
box after Phase 3.

### Phase 3: delete the docker gate and the `hub.mode` key

Decision 5. Docker and remote-docker are always offered when a docker engine is present. A
`hub.mode` line left in a `config.yaml` is handled like any other unknown key.

**Config key** (`packages/config`): delete `type HubMode` (`src/types.ts:108`), `mode?: HubMode` in
the user config's `hub` (`:350`), `mode: HubMode` in the effective config (`:639`), the default
`mode: 'auto'` (`:893`), the `hub.mode` entry in `KEY_REGISTRY` (`:1640`), and `hub.mode` in
`schema/user-config.schema.json:606`.

**Gate helpers** (`apps/cli/src/control-plane/remote-hub.ts`): delete `dockerProvidersHidden`
(`:34`), `dockerHiddenReason` (`:48`), `LOCAL_DOCKER_UNSUPPORTED` (`:53`), `dockerHiddenMessage`
(`:67`), `dockerHiddenListHint` (`:98`), `dockerProviderRefusal` (`:133`) and
`localDockerUnsupportedWarning` (`:160`). Keep `remoteHubConfigured` (`:11`) and
`controlBoxIsThisMachine` (`:112`, used by `enroll-operator.ts` via `control-plane.ts:3355` and by
`hub-docker-target.ts:63`); `isDockerProvider` moved to core in Phase 1. An unshared `remote-docker`
engine then builds locally with the existing `fellBackReason` (`create-target.ts:91-94`).

**Call sites to remove**

| Site | What goes |
| --- | --- |
| `apps/cli/src/commands/create.ts:75-76` (imports), `:680-697` | refusal and warning before routing |
| `apps/cli/src/agents/command/create-action.ts:67-68`, `:392-399` | the same, for the `claude` / `codex` / `opencode` / `pi` launchers |
| `apps/cli/src/agents/command/service-action.ts:78-79`, `:472-474` | the same, for service agents (openclaw) |
| `apps/cli/src/commands/prepare.ts:56-57`, `:997-1002` | refusal and warning before a bake |
| `apps/cli/src/lib/doctor-checks.ts:31`, `:445-450` | the `hideDocker` filter of the unscoped provider enumeration |
| `apps/cli/src/commands/install.ts:68-70`, `:640-695` | `hideDocker` in the provider picker (`:676`), the named-provider refusal (`:653-654`, `:688-689`), the warning (`:692-695`); `dockerOffered: !hideDocker` (`:662`) becomes "a docker engine is present", and the doc comment in `apps/cli/src/install-portless-step.ts:42` follows |
| `apps/cli/src/commands/list.ts:25-27` (imports), `:466-481` (`providerCell`'s `(inactive)` tag, called at `:525`), `:719-723` (the caller and footer), `:739-801` (`mutedDockerBoxes`, `listingOwnsLocalDocker`, `mutedUnderControlBox`, `dockerHiddenNote`) | the "docker (inactive)" marking and its footer |
| `apps/hub/app/(system)/lib/provider-list.ts:179-199` | `localDockerHidden` keeps only "no docker binary means hidden"; its private `controlBoxIsThisMachine` (`:192`) goes with the config reads |

Not the config key, so untouched: `list.ts:137` and `:180` read `.mode` on the resolved hub *target*
(`'local' | 'remote'`).

**Add**: decision 8, at the one place every local create passes after routing (where
`resolveCreateTarget` returns `{where: 'local'}` with a remote hub configured, in `create.ts`,
`create-action.ts` and `service-action.ts`): one info line, e.g. "Built on this Mac: it stops when
this Mac sleeps or shuts down; the control box does not see it." Not printed when the control box is
this machine.

**Keep**: `ensureHubDockerTarget` (decision 6).

**Reword** the comments that describe the removed shape ("the `hub.mode=local` docker box") as "a
box this machine's hub built beside a control box": `apps/hub/app/(workspaces)/lib/workspaces.ts:268`,
`apps/hub/app/(workspaces)/lib/managers.ts:1465`, `packages/relay/src/workspaces/manager-store.ts:79`,
`apps/hub/test/backend-workspaces.test.ts:175`.

**Check, not assume**: `prepare --provider vz*` with a control box configured runs on this Mac's hub
(CLAUDE.md says the vz bake always does); `install` and `doctor` list vz under a control box.

**Tests**: delete `apps/cli/test/remote-hub-gate.test.ts` with the helpers it covers (keep a test
for `remoteHubConfigured` if nothing else covers it); replace the guard in
`apps/cli/test/service-create-routing.test.ts:25-29` (it asserted the refusal and warning are called)
with one that the create paths still route through `resolveCreateRouting` and import nothing named
`docker*Refusal`; drop the `(inactive)` cases from `list-docker-hub.test.ts`; a `packages/config`
test that `config set hub.mode …` is rejected as an unknown key; keep `hub-docker-target.test.ts` and
`enroll-operator.test.ts` (they mock `controlBoxIsThisMachine`, which stays). The PC hub change needs
`build:standalone` and a hub restart to verify.

**Live verification** (owner's Mac, real control box): `agentbox create -y -n lhx-docker --provider
docker` and an agent create on vz both build here, print the decision-8 line and no warning; both
show in `ls` with no `(inactive)` tag; stop, start and destroy each; `agentbox doctor` and the
`install` picker show docker rows; `agentbox config set hub.mode thin` is rejected.

As built: `remote-hub.ts` keeps `remoteHubConfigured`, `controlBoxIsThisMachine` and the new
`localBuildNotice` (the decision-8 line: "Built on this Mac: it stops when this Mac sleeps or shuts
down, and the control box does not run it."; "this computer" off a Mac), printed for `docker` and
`vz*` only: a cloud box that fell back to a local build, or a remote-docker box, does not stop with
this Mac. `install` offers docker when
a `docker` CLI is on PATH. The `ls` section tests from `list-docker-hub.test.ts` moved to
`list-sections.test.ts`. `deployed-hub.mdx`'s gate paragraph and the `hub.mode` config row went in
this phase, plus `hub-testing.md` F4/F17 and backlog item 15; the rest of the Phase 5 sweep is open.

### Phase 4: tray (`../agentbox-tray`, lands on its `nightly` branch)

Read the tray's `CLAUDE.md` first: the hub target section (lines 456-474), "Live updates +
fallback" (line 698) and "Approvals + notifications" (line 709).

**Targets**

- `HubTarget.resolveAll()` shells `agentbox hub target --json --all`.
- Version skew, new tray with an older CLI (no `--all`, the call fails): fall back to `resolve()` plus
  `resolveLocal()` (`HubTarget.swift:56`, `:68`). Old tray with the new CLI: `hub target --json` is
  unchanged, so it keeps working as today.

**Structure** (multi-hub's shape, two members)

- `FleetSource: BoxSource` owns one `HubAPIBoxSource(target:)` per entry. `HubAPIBoxSource` and
  `HubClient` take a fixed target instead of resolving their own (`HubClient.swift:31-71`); the
  manager `wrong_host` retry to the local hub (`HubClient.swift:955-992`) stays as it is.
- `BoxSource` has about 100 members (`BoxSource.swift:9`). Each is either box-scoped (dispatch on the
  box's hub tag) or hub-scoped (the active member: create, providers, accounts, skills, projects,
  workspaces, managers, timeline, settings pages).
- The hub tag is a stored property on `Box` outside its `CodingKeys` (`Box` already has a custom
  `init(from:)`, `Models/Box.swift:191`), set by the member that fetched it. No `boxId → hub` map:
  ids are only unique per hub.
- Box-scoped methods to dispatch (`HubAPIBoxSource.swift`): start and stop (`:19`, `:26`), screen
  (`:30`, `:81`, `:87`), rename (`:34`), web and VNC URLs (`:41`, `:123`), assign (`:180`, `:184`),
  attach check (`:188`), open in (`:192`), git (`:275-291`), services (`:297`, `:326`, `:330`),
  backup and clone (`:303`, `:307`), skills sync (`:370`), account switch (`:401`), branches
  (`:418`), destroy (`:479`).

**Boxes (decision 3)**

- `fetchBoxes` merges the members. From the local member keep only rows whose provider is `vz`,
  `vz-macos` or `vz-omarchy` (and `hostedHere != false`). This filter is the one thing multi-hub
  widens. Dedupe by id, the active member's row wins.
- The local member is used only when `--all` returns a distinct `local` entry with `localBoxes > 0`
  (or its hub is already running). `ensureHubRunning` (`HubAPIBoxSource.swift:230`) returns early for
  a remote hub today; it also runs `hub start --no-open` for the local member in that case.
- Menu: a `This Mac` section for the local VMs, after the control box's boxes, only when it has rows.
  A dead local hub shows its own one-line state in that section, never the menu-wide error row.

**Approvals (decision 2)**

- Fetch from both members (`AppDelegate.swift:358`); each approval carries the member it came from.
  Only approvals for boxes the tray lists come from the local member (vz boxes); others on the local
  hub stay with the CLI.
- Answer on that member (`AppDelegate.swift:2024` → `answerApproval`, `HubAPIBoxSource.swift:655`).
- Delivery ("open here" vs in the box) reads the approval's own member's `isThisMachine`, not the one
  `hubIsThisMachine` (`HubAPIBoxSource.swift:666`).

**Live updates**: one `SSEClient` per member (`HubAPIBoxSource.swift:676`); an event refetches that
member. Poll cadence and the menu error row follow the active member; a failing local stream only
logs. `refreshHubTarget` (`:254`) re-resolves all entries.

**Out of scope** (decision 4): the create panel, `fetchProviders` (`:406`), `createBox` (`:431`) and
`prepareProvider` (`:439`) stay on the active member.

**Tests** (`Tests/AgentBoxTests/`, new `FleetSourceTests.swift`): `--all` decoding and the older-CLI
fallback; one member when the URLs match or the hub is this machine; the vz-only filter and dedupe;
a box-scoped action reaches the tagged member; approvals answered on their member, delivery from that
member; hub-scoped calls reach the active member. A fixture scenario with two members for the menu.
A guard that box-scoped `BoxSource` methods in `FleetSource` dispatch on the tag.

**Live verification** (owner's Mac, real control box, a vz box and a docker box on the Mac): the vz
box shows in `This Mac`, the docker box does not; start and stop the vz box; git push from its menu;
an approval raised by the vz box shows as a card and is answered from the tray; Open Screen works;
cut the control box's network: the vz rows stay live.

### Phase 5: docs sweep and sign-off

- Public docs (`apps/web/content/docs`): `deployed-hub.mdx:21-31` (the gate and "not supported"
  paragraph) and `:747` ("a control box turns local docker boxes off"); `configuration.mdx:141` and
  the `hub.mode` row (`:532`), deleted from the config reference; the `ls` section in `cli.mdx` (one
  section per hub, the per-source offline note, `--json`'s `hub` field); `hub target --all` in the CLI
  reference; the API reference for `hostedHere`.
- Repo docs: `docs/workspaces-remote-hub-backlog.md` items 3 (`:13`) and 15 (`:27`) closed with the
  fixing phases, item 13 (`:24`) left open with a note; a superseded note on Step 12 in
  `docs/hub-api-single-path-plan.md:1280`; `docs/architecture.md:266`; `docs/hub-testing.md:264-273`
  and the F4/F17 rows (`:430-450`), which use `hub.mode=local` as a test device (they become plain
  creates); `docs/workspaces-remote-hub-plan.md:47-49`.
- `CLAUDE.md`: in "AgentBox Tray", the `hub target --json --all` contract and `hostedHere` on the Box
  payload; under the architecture overview, one line that local boxes beside a control box are
  listed from the local hub and routed by the core ownership predicate.
- `../agentbox-tray/CLAUDE.md`: `FleetSource`, `--all`, the vz-only local filter, approvals per
  member.
- Release e2e (`docs/release-e2e-plan.md`): a step in the remote-hub scenario: with a control box
  configured, create a docker and a vz box, list, push, answer an approval, destroy.
- Sign-off on the owner's Mac against the real Hetzner control box (`docs/hub-testing.md` section 3;
  no control-box update needed): the Phase 1-4 live checks end to end.

## Known gaps shipped deliberately

- Local boxes are not in the control box's web UI or box list; another device cannot see them. The
  timeline still gets their events, but a row may name a box the control box cannot resolve.
- Manager `boxJobIds` promotion for a create on this machine (backlog item 13) stays open.
- The agentbox-status Claude Code plugin reads one hub (it is dormant and not installed by
  `agentbox install`).
- Hub-owned data for a local box (skills library, memory, history, subscriptions and accounts) comes
  from this Mac's hub; a local box behaves as it would with no remote hub.
- Approvals of local boxes are answered on this Mac only (decision 2).
- The tray lists local VMs but not local docker boxes, and creates no local box (decisions 3, 4).

## Risks

- **A box op reaching the wrong hub** (a missed call site answering `not_found`; an adopted row shown
  as local while the control box is offline; an approval answered on the wrong hub). Mitigations: the
  one router and its guard test, `hostedHere` for filtering, approvals carrying their member, and the
  live check with the control box unreachable.
- **Stale PC hub daemon** after an upgrade serves a payload without `hostedHere`. Mitigation: the
  CLI's `state.json` fallback and the tray's vz-only filter. Check during implementation whether a
  CLI upgrade restarts a running hub; if it does not, say "run `agentbox hub restart`" in the release
  notes.
- **Version skew** between tray and CLI, both directions (Phase 4, "Targets").
- **`ls` latency**: one extra parallel probe; the first `ls` after a reboot with local boxes
  autostarts the local hub (about a second).
- **Expectations**: the gate existed because a laptop box dies with the laptop. The decision-8 line
  and the docs say so at the moment it matters.
- **The tray's size of change**: `FleetSource` forwards about 100 members. Keep box-scoped dispatch in
  one place and test it.

## Corrections to earlier drafts

- An earlier draft said the cache file and the tray's source set were "already lists". They are not
  (see "Where the code stands"); Phases 1 and 4 build them.
- The multi-hub plan counted 57 files reading `relay.controlPlaneUrl`; the review counted about 38
  non-test source files (many `controlPlaneUrl` hits are the box-side `cloud.controlPlaneUrl`, which
  stays). This plan does not touch that key's readers.
