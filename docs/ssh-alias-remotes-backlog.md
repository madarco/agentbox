# ssh host aliases in git remotes: backlog

Open items after Phase 1 of [`ssh-alias-remotes-plan.md`](./ssh-alias-remotes-plan.md) (the PC
expands `~/.ssh/config` aliases; the hub, boxes, PR sync and workspace ids use the expansion).

## Phase 2 (waits for the owner's OK)

The hub holds the alias and the key it selects, and clones and pushes with the URL as written. The
design, security model and open questions are in the plan. Not started: it sends private keys off
the PC.

## Gaps left by Phase 1

### Old records keep the alias until they are refreshed

Workspace projects scanned and boxes registered by an older CLI still hold the alias URL. A
workspace heals on its next scan (`workspace add`/rescan, a manager registration), and its tasks
move with it (`rekeyTasks`). A box heals on its next registration (start, resume, rehydrate). Until
then a hub-side scratch push or a web-UI create from such a record fails with the "does not
resolve" message. Possible fix: a one-shot `doctor --fix` step on the PC that rescans workspaces and
re-registers this PC's boxes (open question 4 in the plan).

### Only tasks follow a re-keyed workspace project

`addWorkspace` moves `task.projectId` from the old id to the new one. It does not rewrite other
records that might hold a project id (timeline rows already written, a manager's cached view). They
show under the old id until they age out. Another machine's `projectRoots` entry keeps the old id
(and the old project stays in the record) until that machine rescans with a Phase 1 CLI.

### A hub-local aliased folder on an exposed PC

The web UI and the tray build from a project id. When that project is a folder **on the hub machine
itself** (only an exposed PC has one) and its origin is an alias, the hub cannot expand it: on a
control box `ssh -G` is refused by design. The create fails with the "does not resolve here"
message. Fix options: have the CLI record the expanded URL in the project registry when it
registers the folder, or let an exposed PC hub expand its own folders (it is the PC).

### The hub's credential vs. the second account

A repo that only the alias's key can reach fails at clone (Phase 1's intended behavior, with the
`--local` hint). A per-owner `gh` token / GitHub App installation on the hub (open question 1) or
Phase 2 would remove the need for `--local`.

### The hub cannot check repo access before the job runs

The failure arrives from the worker, after the job was queued and the lease attempted. A
`POST /api/v1/repos/access` preflight (a `git ls-remote` with the hub's credential) would let the
CLI say so before it pushes the seed. It costs one round trip per create.

### Direct push mode has no unit test for the alias rewrite

`seedGitCredentials` reads the host repo's origin and runs real `ssh -G`. The alias `insteadOf`
lines are verified by the live check only. An injectable origin reader would let a unit test pin
them.

### `hubCreateIdentity` has no unit test with an alias

Same reason: it calls the real `ssh -G` through `remoteAliasOf`. `remoteAliasOf` and
`expandRemoteUrl` are unit-tested; the CLI wiring is covered by the live check.

### Direct push mode drops an alias's non-default port

`seedGitCredentials` in ssh mode rewrites the alias to `git@<host>:`, which dials port 22. An
alias whose config sets another `Port` on a self-hosted server needs an `ssh://…:<port>/` rewrite
(and the path rule from `expandRemoteUrl`). Rare: the big forges listen on 22 (or 443, which folds
back).
