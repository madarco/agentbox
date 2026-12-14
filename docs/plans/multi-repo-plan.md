# Several repos in one box: plan

Status: **accepted** (owner, 2026-12-02; revised the same day: the multi-repo unit is the **project**, not the
workspace, §3.5). Design only; no product code ships with this doc. Integration branch: `feat/multi_repo`.

Replaces Phases 2-7 of [`box-sources-plan.md`](../box-sources-plan.md). Its Phase 1 (repo key, checkouts
registry) is done and is used here. Its Phase 5b (repo-less boxes from the hub) stays there, rebased on the API
in §4.3. Its §2.1 `BoxSources` record is not adopted: the existing per-repo list is extended instead (§3.1).

Related: [`workspaces-remote-hub-plan.md`](../workspaces-remote-hub-plan.md) (repo-URL workspaces),
[`hub-git-accounts-plan.md`](../hub-git-accounts-plan.md) (account per owner),
[`create-and-checkpoints.md`](../create-and-checkpoints.md), [`cloud-create-flow.md`](../cloud-create-flow.md).

Legend: **[T]** tested in a throwaway setup while researching this plan (code at `nightly` dd876836);
**[R]** read in the code only; unmarked = design.

## 1. Summary

A box holds a **primary repo plus extra repos**, all under `/workspace`. The list of repos comes from, most
explicit first:

1. the create request: `--repo` on the CLI, `repos` on `POST /api/v1/boxes`, the web New box modal;
2. `repos:` in the top `agentbox.yaml`;
3. a scan of the folder the create runs in (today's detection: root repo plus first-level clones).

A box still belongs to exactly one **project**, and a project may now hold several repos (§3.5): a repo project
(today's) can bring extras through its committed `repos:`, and a multi-repo project (a container folder on the PC, a
hub record with a generated id on a control box) lists its repos itself. The workspace stays a planning unit.

`agentbox.yaml` stays one file at `/workspace/agentbox.yaml`. It either sets up every repo itself (`cwd: web`),
or pulls in the repos' own files with `include:`. In a folder of clones that top file lives in the container
folder; on a control box the hub keeps it on the **project** record.

Inside the box nothing new is needed: `git`, `gh` and `agentbox-ctl` already send their cwd, and the relay
resolves it to the right repo. On the host, `agentbox git` gains `--repo`. A box with one repo behaves and prints
exactly as today.

## 2. Today

### 2.1 What already works with several repos

- `detectGitRepos` (`packages/sandbox-core/src/git-detect.ts:23`) returns the root repo plus every first-level
  subfolder with a `.git` directory.
- Docker create loops over them (`packages/sandbox-docker/src/create.ts:669-731`): one worktree, branch and `.git`
  bind mount per repo, branch `agentbox/<box>` for the root and `agentbox/<box>--<dir>` for nested. Restore, re-bind,
  resync and destroy loop over the record.
- Docker push and fetch pick the worktree from the cwd ctl sends (`packages/relay/src/worktree.ts:11`).
- The cloud seed handles root plus nested with one branch name (`packages/sandbox-cloud/src/sync/workspace-seed.ts:113-172`).
- PR lookup loops over all worktrees (`box-prs.ts:118`). A folder with an `agentbox.yaml` is a project even when it
  is not a git repo (`packages/config/src/paths.ts:38`).

### 2.2 Bugs (fixed in Phase 1 and 2)

1. **[T]** Docker: a push from an unregistered nested repo pushes the **root** branch and exits 0
   (`resolveWorktree` falls back to the `/workspace` entry).
2. **[T]** Docker: a nested clone the root does not git-ignore is cut off from the host. Push sends an empty branch,
   exits 0; the commits stay in the box and are lost on destroy.
3. **[T]** Docker: a folder of clones loses its loose files and its `agentbox.yaml`.
4. **[R]** Lease mode: a nested push gets the primary's authenticated URL and pushes there.
5. **[R]** Cloud: `gh pr create` from a nested repo acts on the root repo and branch.
6. **[R]** Cloud: a nested push is recorded on the timeline under the root repo.
7. **[R]** Control box: a nested push is always refused.
8. **[T]** `git -C <dir> push` bypasses the git shim and fails with no credentials.
9. **[T]** Cloud: a folder of clones boots on the host's branch, with no agentbox branch.
10. **[R]** Docker: the recorded origin of a folder of clones is whichever repo `readdir` lists first.

### 2.3 Where "one box = one repo" is assumed

| # | Area | Where | With two repos | Phase |
|---|---|---|---|---|
| 1 | Box record | `packages/core/src/box-record.ts:286-316,405` | List exists; entries have no origin or repo key | 2 |
| 2 | Registration | `packages/relay/src/types.ts:122,167-200`; `sanitizeWorktrees` `server.ts:2833`; `core/handler.ts:234` | Same; one `originUrl`, `repoKey`, `projectSlug` | 2 |
| 3 | Docker seed | `sandbox-docker/src/create.ts:1230`, `sync/in-box-git.ts` | Bugs 2, 3 | 1, 2 |
| 4 | Docker worktree path | `in-box-git.ts:51` `gitWorktreePathFor(branch)` | Same branch name in two repos collides | 2 |
| 5 | Docker primary origin | `create.ts:983-984` | Bug 10 | 2 |
| 6 | Cloud seed, no root | `workspace-seed.ts:113-120` | Bug 9 | 3 |
| 7 | Cloud record | `cloud-provider.ts` ~1505, ~1600 | One hard-coded `/workspace` worktree | 3 |
| 8 | Cloud resync | `cloud-provider.ts:2147-2172` | Re-scans the host folder | 3 |
| 9 | Control-box create | `relay/src/create-worker.ts` ~338, `store/store.ts:41`, `hub-api/src/boxes.ts:428-451` | One `repoUrl`, one clone | 6 |
| 10 | CLI routing to the hub | `cli/src/control-plane/route-create.ts:48` | A folder with no `origin` builds locally | 6 |
| 11 | Path to repo, docker | `relay/src/worktree.ts:11` | Bug 1 | 1 |
| 12 | Path to repo, cloud | `host-actions.ts` ~1678-1811 | Bug 7 | 3, 6 |
| 13 | git lease | `relay/src/lease.ts:25`, `server.ts:1758`, `ctl/src/commands/git.ts:260-300` | Bug 4 | 2 |
| 14 | Git account pin | `server.ts:2950`, `git-accounts.ts` | Pinned from the single origin | 2 |
| 15 | gh target | `server.ts:2980-3110`, `host-actions.ts:873-953` | Bug 5 | 2, 3 |
| 16 | Sanctioned branch | `box-git.ts:80-110`, cloud scalar | A branch switch in an extra is not sanctioned | 2 |
| 17 | Approval text | `server.ts` push prompt | Does not name the repo | 2 |
| 18 | Timeline rows | `server.ts:1504-1526`, `host-actions.ts:1125`, `timeline-hooks.ts:357` | Bug 6 | 3 |
| 19 | Diff and push counts | `box-facts.ts:35,150-190` | Only `/workspace`; errors in a folder of clones | 2, 7 |
| 20 | Box payload | `box-view.ts:139,185,249`, tray `Box.swift` | `branch` is the first entry | 7 |
| 21 | PR badge | `box-prs.ts:118` | One PR picked of several | 7 |
| 22 | agentbox.yaml | `ctl/src/commands/daemon.ts:59`, `ctl/src/config.ts` | Only `/workspace/agentbox.yaml` | 4 |
| 23 | Host git commands | `cli/src/commands/git.ts`, hub git routes, `box-git.ts` | No way to name a repo | 7 |
| 24 | Rebuild and recover | `registration-to-record.ts:118`, `recover.ts:325` | Rebuild one root worktree | 2 |
| 25 | git shim | `sandbox-docker/scripts/git-shim` | Bug 8 | 1 |
| 26 | Tenancy | hub create, `box-redaction.ts` | Extra URLs need the owner check and redaction | 6 |

Stays with the box's **project** (no per-repo change planned): project id and card, workspace join, checkpoint key,
custody seed and `.env` on a control box. Stays on the primary repo: memory, history, skills, `--from-branch` /
`--use-branch`, `agentbox fork`.

## 3. Model

### 3.1 Record

The per-repo list that docker already writes becomes the model for every provider. Two optional fields on
`GitWorktreeRecord` (core) and `BoxWorktree` (relay):

```ts
originUrl?: string;   // credential-free, recorded by the host or the hub at create
repoKey?: string;     // repoProjectKey(originUrl), from box-sources Phase 1
```

- Cloud boxes write the list too (today docker only), and every registration carries it: docker, the host relay
  for cloud boxes, the control-box store.
- **Primary** = the `kind: 'root'` entry. With no root repo (a folder of clones), the one named `primary` in the
  request or yaml, else the first by path, recorded so it never changes by itself.
- A root entry with no `originUrl` falls back to `reg.originUrl`. Old boxes keep working with no migration.
- The primary repo is a git notion only (the default target of single-value fields such as `Box.branch`). Which
  project a box belongs to is decided by the project (§3.5), never derived from the primary.

### 3.2 Layouts

1. **Root layout:** the primary at `/workspace`, extras at `/workspace/<dir>`. Extras are hidden from the root
   with a per-worktree `core.excludesFile` that also includes the user's global excludes **[T]** (the host's
   `.git/info/exclude` is shared, so it is not touched). The hub clone's `info/exclude` does not reach the box
   **[T]**, so cloud runs the same step in the box.
2. **Folder layout:** `/workspace` is not a repo; every repo is at `/workspace/<dir>`; loose files and the top
   `agentbox.yaml` are copied as plain files.

Extras are **one level** under `/workspace`. `path` is a single segment, no dots, no collision with a tracked path
of the primary.

### 3.3 Branches

New boxes get `agentbox/<box>` in **every** repo (the cloud already does). Docker drops the `--<dir>` suffix after
making the worktree path per repo (row 4). Existing records keep their recorded branches. `pickFreshBranch` bumps
per repo, so a `-2` may differ between repos; the record holds each.

### 3.4 Rules

- **Push target:** resolve the path to an entry. The URL is that entry's `originUrl`, or the host repo's own remote
  on docker. A remote name or URL from the box is never a target.
- **Unknown repo:** ctl sends `git rev-parse --show-toplevel` with the path. If the toplevel is not exactly a
  registered `containerPath`, refuse: "this repo is not part of the box". A box can only name another registered
  repo, which it may push to anyway.
- **gh, lease, account pin:** repo, host and account come from the resolved entry. A repo whose owner has no git
  account fails closed, as today.
- **Sanctioned branch:** per entry.
- **Approvals:** on a box with several repos the text names the repo (`push agentbox/fix to web`).
- **Tenancy:** every URL on a hub create passes the same checks and redaction as `repoUrl`, under the
  caller's tenant. Today those are shape checks only; the owner check is backlog (§9).

### 3.5 Projects

A box belongs to one project (`Box.projectId`), as today. A project may hold several repos. Two kinds:

| Kind | On the PC | On the hub | Repos | Its `agentbox.yaml` |
|---|---|---|---|---|
| **Repo project** (today's) | the repo folder, id `hashProjectPath(folder)` | id from the repo (`repo:<repoKey>` style), as today | the repo, plus extras its committed `repos:` lists (root layout) | the committed file |
| **Multi-repo project** | the container folder (already a project today through its `agentbox.yaml`, `packages/config/src/paths.ts:38`) | a record with a **generated id** | its `repos:` / the record's list | the container folder's file; on the hub, stored on the record (§4.4) |

- **Hub record** for a multi-repo project: `{ id, name, repos: [{ url, path, primary? }], config?, configUpdatedAt?,
  hosts: { <machineId>: { folder } } }`. The `hosts` map links each PC's container folder to the record, the same
  pattern workspace records use, so a second PC finds the same project. A PC creating from a container folder looks
  the record up by `(machineId, folder)`, and registers it on first use.
- **Repo projects keep their ids**, so nothing migrates. A repo project never turns into a multi-repo one by adding
  extras: the committed `repos:` covers that.
- **One repo, several projects** is allowed ("api" alone and "shop" = api + web). Repo-to-project stops being
  one-to-one, so PR sync, timeline rows and the workspace join go through the box (`box -> project`), never
  `repo -> project`. Phase 6a audits the places that assume one project per repo (`projects/lib/project-key.ts`,
  `project-list.ts`, `workspace-store.ts` `workspaceForBox`, custody slugs).
- **Checkpoints** of a multi-repo project are keyed `project:<id>`; repo projects keep `repo:<key>` (hub) and the
  folder hash (PC).
- **Workspace:** planning only. A `WorkspaceProject` entry can point at a multi-repo project (`projectId`) instead of
  a single `repoUrl`. A box's workspace is its project's workspace.
- **Tray and web UI:** a multi-repo box is one row under its project: one Open Web (the one service that claims the
  box web URL), one agent session. Per repo: PR badges and the git submenu only (Phase 7).

## 4. Declaring the repos

### 4.1 `repos:` in agentbox.yaml

A top-level host-side key, read by the host or the hub before the box exists (added to the host-only keys in
`packages/ctl/src/config.ts` the way `carry` is). Only the **top** file's `repos:` counts; an included file's is
ignored with a warning.

```yaml
repos:
  - url: git@github.com:acme/api.git
    path: api
    primary: true
  - url: git@github.com:acme/web.git
    path: web
    base: develop        # optional: branch the box branch starts from
```

Where the top file is:

| Layout | Top file | `repos:` lists |
|---|---|---|
| Folder of clones | `<container folder>/agentbox.yaml` | every repo |
| Root repo with extras | the primary repo's `agentbox.yaml` | the extras (the root is implicit) |
| Hub-created box of a multi-repo project | the project's stored file (§4.4) | every repo |

Resolving each entry:

- **Local docker:** the folder at `path` if its origin has the entry's `repoKey`; else this machine's checkout from
  the checkouts registry. No checkout: refused ("docker boxes need a local checkout of `<repoKey>`; clone it or use
  a cloud provider"). A managed mirror is backlog item B3 of the box-sources plan.
- **Cloud from the laptop:** a local checkout is bundled with its stash and untracked files; no checkout means a
  plain clone by URL.
- **Control box:** the worker clones each URL.

With `repos:` absent, the folder scan decides, as today. With both, `repos:` wins and a scanned repo missing from
it is left out with a warning.

**Trust.** A file in a repo can name URLs the hub would clone with its token. On a hub create, URLs from a
**committed** file (root layout, read after cloning the primary) that are not already repos of a project the caller
can see need a host approval that shows each URL, like `tools:`. A multi-repo project's stored file is written by an
authenticated admin, so its URLs only pass the tenancy check.

### 4.2 `include:` in agentbox.yaml

ctl still reads one file, `/workspace/agentbox.yaml`. Two ways to set up several repos:

1. **One file for all.** Tasks and services use `cwd: api` / `cwd: web`. No new key.
2. **Include the repos' own files:** `include: [api/agentbox.yaml, web/agentbox.yaml]`.

Include rules:

- Names of tasks and services in an included file get its folder as a prefix (`dev` in `web` becomes `web:dev`).
  `needs:` may name across files (`needs: [api:migrate]`).
- A relative `cwd`, and the default `cwd`, resolve against the included file's folder, so a repo's file behaves the
  same as when that repo is the primary. A command that hard-codes `/workspace/...` does not.
- Box-wide keys come only from the top file: `ide`, `defaults`, `replacements`, `repos`, the agent sections. The
  same keys in an included file are ignored with a warning. `services`, `tasks`, `carry` (relative to the
  included file's folder) and `tools` merge.
- One level: an included file's own `include` is ignored with a warning. Paths stay inside `/workspace`, no `..`.
- A missing included file is a warning, not a failed boot (same rule as unknown keys).
- Two services on one port, or two claiming the box web URL: the box refuses to start, naming both files.
- `reload` re-reads every file.

### 4.3 Create request

- **CLI:** `--repo <url-or-folder>[:<path>][@<base>]`, repeatable, on `agentbox create` and the agent commands.
  A folder is resolved on the PC (its origin plus this machine's checkout); a URL means a clone. It replaces
  `repos:` for that box.
- **API:** `POST /api/v1/boxes` with a `projectId` of a multi-repo project takes that project's repos and stored
  config. An optional `repos: [{ url, path, base?, primary? }]` overrides the list for that box (a subset, or a
  one-off set with no project). Exactly one of `projectId`, `repoUrl`, `repos`; `repoUrl` stays as sugar for one
  repo at the root. `repos: []` with a non-empty carry is box-sources Phase 5b. `GET /boxes` and the hub's create
  job carry the list.
- **Web New box modal:** on a multi-repo project, the project's repos ticked by default; the user may untick some.
- **CLI to a control box:** from a folder of clones, the CLI sends the repos it found (or its `repos:`) and the top
  `agentbox.yaml`, instead of falling back to a local build (row 10).

### 4.4 A multi-repo project's agentbox.yaml (control box)

A control box has no container folder, so the hub keeps the top `agentbox.yaml` on the multi-repo project record
(§3.5):

- `config?: string` (raw YAML, validated on save), behind `GET/PUT /api/v1/projects/{id}/config`, edited in a modal
  on the project page. Admin only, since it can carry environment values. A repo project has no stored file: its
  committed file is the one.
- On a hub create of that project, the worker writes it to `/workspace/agentbox.yaml` after cloning; its `repos:`
  must match the record's list (the record is the source; saving a file whose `repos:` differs updates the record's
  list, after the same tenancy checks).
- A CLI create from a container folder sends its own top file, which wins for that box. Keeping the hub copy in step
  with the folder's file is explicit (`agentbox project config push|pull`), never automatic.
- First built on the workspace record (#601); Phase 6a moves it to the project and deletes the workspace field and
  routes (unreleased, no alias).

## 5. Commands

A repo is named by its folder under `/workspace` (`web`), unique in a box. `--repo` also accepts the origin's repo
name (`web`, `acme/web`) when unique. The primary is `--repo .` or its own name.

**In the box (`agentbox-ctl`): no new arguments.** `git push|fetch|pull`, `gh …`, `pr …` already send the cwd (or
`--cwd <path>`) to the relay; the relay now resolves it (§3.4). The git shim learns `git -C <dir>`.
`agentbox-ctl cp` and `download` are path-based and unchanged.

**On the host:**

| Command | Box with several repos |
|---|---|
| `git push <box>` | Every repo with commits ahead of its remote, one approval line per repo. `--repo web` for one. |
| `git push --host-only` | Same, each into its own host checkout. Cloud: a repo with no local checkout is skipped and named. |
| `git fetch <box>` | Every repo. `--repo` for one. |
| `git pull <box> [branch]` | Every repo; with `branch`, only repos that have it switch, the rest are named. `--repo` for one. |
| `git checkout <box> <branch>` | Needs `--repo`. |
| `git branch <box> <name>` | `agentbox/<name>` in every repo. `--repo` for one. |
| `git status <box>` | Every repo, one block each. |
| `git pr create <box>` | The one repo with commits ahead; with several, `--repo` is required, or `--all` for one PR per repo. |
| `git pr view/list/checks/merge/…` | The primary; `--repo` for another. |
| `cp` | Unchanged: `box:/workspace/web/x`. |
| `download <box>` | Whole `/workspace`, gitignore-aware per repo. `--repo web` for one. |

The hub git routes take the same optional `repo` field. A request without it on a box with several repos follows
the table above.

**A box with one repo keeps today's output byte for byte:** no repo headers, the same approval text, the same exit
codes. API fields are additive and optional. Tests pin the single-repo output. Two intended changes reach
single-repo boxes: bug 1 (an unregistered nested repo is refused instead of pushing the root) and bug 8
(`git -C <dir> push` works).

## 6. Phases

Each phase is one box of work and one PR into `feat/multi_repo`, with the public docs (`apps/web/content/docs/`) updated in
the same PR. Live checks confirm effects (`git log` on the host or the remote, not exit codes).

### Phase 1: the silent push bugs, single-repo boxes too (S/M)

- Relay: refuse an unknown repo (§3.4, bug 1); ctl sends its toplevel.
- Docker seed: leave nested repos out of the root's untracked list and hide them with the per-worktree exclude
  (bug 2).
- git shim: `git -C <dir> push|fetch|pull` (bug 8). Needs an image rebuild.

**Verify:** docker box from a repo with a non-ignored nested clone and an unregistered depth-2 clone. Push from each:
the nested commits reach its remote, the depth-2 push is refused with the message, `git -C web push` works.

### Phase 2: record and relay per repo, local docker (M)

- `originUrl`, `repoKey` on both types, passed by `sanitizeWorktrees` and `core/handler.ts` (rows 1, 2).
- Docker: folder layout copies loose files and the top `agentbox.yaml` (bug 3); primary chosen per §3.1 (bug 10);
  worktree path per repo; `agentbox/<box>` in every new repo (row 4).
- Relay: per-entry lease URL, account pin, gh target, sanctioned branch, approval text (rows 13-17, bug 4).
- Rebuild and recover from the list (row 24). Diff and push counts skip cleanly when `/workspace` is not a repo
  (row 19).
- Provider SDK re-exports these types: rebuild and republish it (additive, no API version bump).

**Verify:** docker boxes in both layouts (`examples/` plus `../agentbox-test-repo`). Commit and push from each repo
in the box; `gh pr create` from the extra opens the PR on the extra's repo; destroy removes every worktree
registration (`git worktree list` in each host repo).

### Phase 3: cloud providers from the laptop (M)

- Cloud seed with no root: loose files as a tar, each repo on the box branch (bug 9, row 6). Record and register
  the list; resync from the record, not a re-scan (rows 7, 8).
- Cloud push and gh resolve the registered entry (bugs 5, 7 for laptop-driven boxes); timeline rows per repo
  (bug 6). Checkpoint overlay re-seed per repo.

**Verify:** a hetzner box with two repos in the folder layout; stop/start (resync); checkpoint and create from it.
One e2b or vercel box (SDK transport), one remote-docker box on the Linux test VM.

### Phase 4: `include:` in agentbox.yaml (S/M)

- ctl config loader: §4.2. Service and task names with prefixes in `agentbox-ctl` output, `agentbox services`,
  the web UI and the tray (names are strings; check nothing splits on `:`).

**Verify:** a folder-layout box whose top file includes both repos' files: both services run from their own
folders, a cross-file `needs:` orders them, a port clash refuses to start naming both files, `reload` picks up an
edit to an included file.

### Phase 5: `repos:` and `--repo` on the PC (M)

- Host-side `repos:` parse and validation; `--repo` flag; resolution per §4.1 (folder, checkouts registry, refuse
  on docker, clone on cloud); `repos:` wins over the scan.

**Verify:** docker box from a root repo whose yaml lists an extra checked out elsewhere on the PC; a hetzner box from
a container folder whose `repos:` names a repo the PC has never cloned (cloned by URL). Push from each repo.

### Phase 6a: multi-repo projects on the hub (M/L)

- The multi-repo project record (§3.5): generated id, `repos`, `config`, `hosts` map; store, `/api/v1/projects`
  routes (create with several repo URLs, list, get, update repos, delete), `Project` payload gains `repos[]`
  (additive; `repo` stays the primary's for older readers).
- Move the stored `agentbox.yaml` from the workspace (#601) to the project: `GET/PUT /projects/{id}/config`,
  `agentbox project config push|pull`, the modal on the project page. Delete the workspace field and routes.
- PC side: a container folder maps to its record by `(machineId, folder)`; first use registers it.
- `WorkspaceProject` may point at a multi-repo project.
- Audit and fix the one-project-per-repo assumptions (§3.5): project card grouping, workspace join, custody slugs,
  PR sync joins through the box.
- Web UI: "New project" with several repo URLs (in a modal); the project page lists its repos.
- Tray: projects with several repos show as today (one row per box); note any payload it needs.

**Verify:** with the hub from the branch: create a multi-repo project from the web UI and from a PC container folder
(the same folder on the PC maps to the same record after a hub restart); store and read its config; a workspace lists
it; a repo that belongs to two projects keeps each project's boxes on its own card.

### Phase 6: control box (L)

- Create from a multi-repo project's `projectId`, or with `repos` (§4.3): create job and worker clone per repo with
  its own account, then the existing seed; the worker writes the project's stored config into the box. Push through
  the hub's scratch repo per entry (bug 7). Tenancy per URL (row 26). Checkpoints keyed `project:<id>`.
- Trust for a committed `repos:` (§4.1): approval per new URL.
- CLI routes a container-folder create to the hub with its project id, list and top file (row 10).
- Web New box modal: the project's repos, ticked by default.

Status: hub side done (#609); CLI routing (row 10) and the committed-`repos:` approval done (Phase 6b). The CLI
sends a folder of clones as `projectId` + `repos` + `config` (the folder's top file, an additive body field). One
gate per path: a local build keeps the PC prompt (#608); any create a control box builds from a repo gets the hub
approval (keyed by the job id, 15-minute expiry), which the asking CLI answers in its terminal. Left: `--repo`
from inside a repo on a hub route (no body shape for root plus extras), service agents from a container folder,
and the folder's own `carry:` on a hub create. The real Hetzner verify below is still open.

**Verify:** on a real Hetzner control box (`hub deploy hetzner --ref <branch>`), with the PC off: create a box from
the web UI for a multi-repo project with two repos and a stored config; services from both repos run; push and open
a PR from each, confirmed on GitHub. Then the same from the CLI in the container folder. A committed `repos:` with a
new URL raises the approval. Checkpoint the box and create from the checkpoint.

### Phase 7: host commands, payload, web UI and tray (M/L)

- `--repo` and the multi-repo defaults on `agentbox git` (§5); `repo` on the hub git routes; `download --repo`.
- Payload `repos: [{ path, repoKey, branch, pr? }]` (additive); `Box.branch` and `Box.pr` stay the primary's.
  Web box page shows each repo's branch and PR.
- Tray (`../agentbox-tray`): decode `repos` as optional, one PR badge per repo, per-repo git submenu. The plugin in
  `plugins/agentbox-status/` reads the same payload.
- Snapshot tests of single-repo output for every changed command.

**Verify:** a docker box and the Phase 6 control box: `agentbox git push` with no `--repo` pushes both repos, `pr
create` asks for `--repo`, the web UI and the tray (`project-tray-ui-smoke-test`) show two PR badges. A single-repo
box's output is unchanged against the snapshots.

## 7. Decisions (owner, 2026-12-02)

1. **Declaring repos:** `repos:` in the top `agentbox.yaml`, plus `--repo` and the API list, with the folder scan
   as the default. Supersedes box-sources Decision 1's "primary yaml only".
2. **Several agentbox.yaml files:** explicit `include:` from the one top file; or a single file for all repos.
3. **Container folder's file on a control box:** kept on the multi-repo **project** record, edited in the web UI
   (revised: first decided on the workspace).
4. **Branch names:** `agentbox/<box>` in every repo for new boxes.
5. **Repos not in the box's list:** pushes refused.
6. **Extras:** one level under `/workspace`.
7. **Host commands:** `--repo`, with the defaults in §5. Single-repo output unchanged.
8. **Submodules:** out of scope, documented as unsupported.
9. **Bugs 1, 2 and 8 first** (Phase 1), ahead of the roadmap, because they lose or misplace work today.
10. **The multi-repo unit is the project** (§3.5). A box belongs to one project; the workspace stays planning only.
11. **Hub id of a multi-repo project:** generated, linked to each PC's container folder by a `hosts` map on the record.
12. **One repo may belong to several projects;** joins go through the box.
13. **Repo projects keep committed `repos:`** for extras (root layout); anything with no owning repo is a multi-repo
    project.

## 8. Risks

1. **Two `.git` bind mounts from unrelated folders** on docker: proved once **[T]**, including stop/start
   re-binding; not yet with checkpoints. Phase 2 and 5 show it.
2. **Account per repo on a control box:** repos across owners mean several tokens and several failure points in
   one create.
3. **Prefixed service names** (`web:dev`) reaching code that splits on `:`. Phase 4 checks.
4. **Unproven live:** every cloud provider, a real control box, lease mode for extras, two-repo checkpoint
   restore.

## 9. Backlog

| Item | Builds on |
|---|---|
| Add a repo to a running box (`agentbox box add-repo <url>`, in-box `git clone` with an approval naming the URL) | Appends to the same list; after Phase 6 |
| Repos in other folders on docker without `repos:` (`agentbox claude --with ../web`) | Phase 5 resolution |
| Custody seed, `.env` and memory per repo | On demand |
| Submodule init, repos deeper than one level | On demand |
| Two-way sync of a multi-repo project's stored config with a PC's folder file | §4.4 |
| `ifUpdatedAt` precondition (409) on `PUT .../config`, so a CLI push and a web edit cannot silently overwrite each other | §4.4 |
| ~~Pushes from a shallow hub box clone fail ("Failed to traverse parents")~~ Fixed in #604: the box sends a thin bundle and the host fetches the missing parents from the origin | Done |
| `agentbox checkpoint rm <name>` run in a folder of clones does not find that project's checkpoints, although `checkpoint ls` there lists them. Today a project-scoped checkpoint is removed only through `DELETE /api/v1/checkpoints?segment=…&ref=…&provider=…`, and a repo-scoped one needs `?repo=<url>` (the segment form answers 409) | #612 (checkpoint scope) |
| `agentbox git pr create <box> --all -- --fill` is refused, because `gh` runs where there is no checkout of each repo. Compute the title and body from the box's own commits per repo instead | Phase 6b |
| **Owner check per URL** (row 26 is shape-only today). Map each organization to the git accounts (and repo owners) it may use, and check every URL a create clones against it: `repoUrl`, `repos`, a project's list. Key custody seeds (`projects/<slug>/seed`) by organization too, so one organization's seed never lands in another's box. Same gap for `repoUrl` today; harmless while a hub runs one organization. See [`hub-git-accounts-backlog.md`](../hub-git-accounts-backlog.md) | Phase 6; teams (Stage 2) |
