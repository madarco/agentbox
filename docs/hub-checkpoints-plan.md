# Cloud checkpoints for hub-created boxes, keyed by repo — plan

Status: **implemented** (2026-11-30), branch `fix/hub-checkpoints-by-repo`. Follow-ups in
[`hub-checkpoints-backlog.md`](./hub-checkpoints-backlog.md). Owner-approved design; this doc records
how it maps onto the code.

## The bug

A cloud checkpoint is a thin manifest at
`~/.agentbox/cloud-checkpoints/<backend>/<sha1-16(projectRoot)>-<mnemonic>/<name>/manifest.json`
plus a provider snapshot whose name carries the same hash (`cloudSnapshotName`). A box a hub
**worker** builds has `projectRoot` = its per-job clone (`/tmp/agentbox-hub-worker-<uuid>`), deleted
when the job ends. So every worker create, capture and listing hashes a different folder:

- `checkpoint create` on a worker-made box writes under a hash nobody will ever ask for again;
- `create --snapshot <name>` via the hub looks in the next job's folder, finds nothing, logs
  "cloud checkpoint … not found … provisioning from base image" and silently builds from base;
- `--set-default` writes `box.defaultCheckpoint<P>` into the project config of the temp clone path,
  which is never read again;
- `checkpoint ls|rm` on a PC go to the local hub (path key of the PC folder), so a checkpoint on a
  control box is invisible and unremovable from the CLI.

## The key (checkpoint scope)

Every store function already takes a `projectRoot: string` and only ever hashes it
(`hashProjectPath`) and takes its `basename` for the mnemonic. The fix keeps that contract and widens
what the string may be, called the **checkpoint scope**:

| Scope | Spelling | Used for |
|---|---|---|
| path (unchanged) | the absolute project root | local hubs, local creates, repos with no remote, every box not made by a worker |
| repo | `repo:<repoProjectKey(origin)>/<repo name>[/<subdir>]` | boxes a hub worker made from a repo URL |

- `repoProjectKey` (`@agentbox/relay`) is `sha1-16` of `repoMatchKey(origin)`: host + path,
  scheme/user/port/`.git`/trailing slash dropped, lowercased. `https://github.com/acme/widgets`,
  `git@github.com:acme/widgets.git` and `ssh://git@github.com:22/acme/widgets` are one key; the host
  is part of it, so `github.com/acme/widgets` and `gitlab.com/acme/widgets` never collide. An
  `~/.ssh/config` alias is expanded on the PC before the hub sees the URL (#562), so an alias
  spelling is the same key too.
- `<repo name>` is the last path segment of the match key; it only feeds the readable mnemonic.
- `<subdir>` is the project root relative to the repo's top level (a monorepo project with its own
  `agentbox.yaml`), normalised to forward slashes, with no `.`/`..` segments. Two projects of one repo
  in different subfolders get different scopes, so they never see each other's checkpoints. The
  repo root has no subdir segment.
- Store dir: `projectDirSegment(scope)` = `<sha1-16(scope)>-<mnemonic>`. Snapshot name:
  `cloudSnapshotName(scope, name)` = `agentbox-ckpt-<sha1-16(scope)>_<mnemonic>-<name>`: the same
  length bound as a path key (16 hex + mnemonic ≤ 32 + name), so every provider's length limit holds
  exactly as it does today, and the hash makes it unique per scope. Daytona still appends its
  `-<ts36>` suffix; remote-docker still uses it as an image repo (lowercase, sanitised).
- A path scope is byte-for-byte what was hashed before. Nothing that is not a worker-made box ever
  gets a repo scope, so local hubs and local creates see no change.

**Where it comes from — never from the box.** The hub computes the scope (`repoScopeInfo` /
`boxCheckpointScope` in `apps/hub/lib/backend/checkpoints.ts`):

- at a worker create, from the job's `repoUrl` (what the worker clones and registers as the box's
  `originUrl`) and the job's `projectSubdir`; the scope is stored on the box record
  (`BoxRecord.checkpointScope`, hub-side state the box cannot write);
- for a worker-made box created before this change (no `checkpointScope`, `projectRoot` is a worker
  clone), from the box record's registered `originUrl`, repo root;
- for `ls|rm|set-default` over `/api/v1`, from the `repo` + `subdir` query the PC sends (the PC's
  own origin, alias-expanded and with any `user:token@` of an https origin stripped
  (`stripRepoUrlCredentials`), and its subfolder). The key never reads userinfo, so stripping does
  not change the scope; hub errors never echo it either. The PC only chooses which repo to look at, the
  same as it chooses `?project=` today.

Providers read it through `checkpointScopeOf(box)` (`box.checkpointScope ?? box.projectRoot`,
exported from `@agentbox/sandbox-cloud`), so the six built-in cloud providers and every plugin on
the SDK's generic `makeCloudCheckpoint` pick it up without an interface change.

## Call sites

| Call site | Before | After |
|---|---|---|
| `cloud-provider.ts` create, checkpoint lookup (~960) | `resolveCloudCheckpoint(req.projectRoot, …)`; not found → log + base | `req.checkpointScope ?? req.projectRoot`; not found + `req.checkpointRequired` → `RefusalError` before provisioning; else log + base |
| `cloud-provider.ts` create, expired-snapshot prune (~1067) | `removeCloudCheckpointDir(req.projectRoot, …)` | same scope |
| `cloud-provider.ts` record | — | `checkpointScope: req.checkpointScope` when set |
| `makeCloudCheckpoint.create` (~2236) | `box.projectRoot` | `checkpointScopeOf(box)` |
| daytona `checkpoint.ts`, vercel/e2b/remote-docker `index.ts` create | `box.projectRoot` | `checkpointScopeOf(box)` |
| provider `checkpoint.list/remove(projectRoot, ref)` | path | unchanged signature; callers pass the scope |
| hub worker `createBox` (`hub-worker.ts` ~600) | `checkpointRef: opts.snapshot`, `projectRoot: <clone>` | resolves the ref against the repo scope first (see below), passes `checkpointScope` + `checkpointRequired` |
| hub `createCheckpoint` (`hub-backend.ts` ~3560) | `provider.checkpoint.create(box)`; project config `setConfigValue(projectRoot=<clone>)` for `--set-default` | worker box → `create({...box, checkpointScope})` and the hub repo default; any other box → unchanged |
| hub `listCheckpoints` / `removeCheckpoint` (~1885, ~2025) | `?project=` only | + `?repo=&subdir=`, through the `checkpoints` slice |
| `GET`/`DELETE /api/v1/checkpoints` | `project` | `project` **or** `repo` (+`subdir`) |
| `PUT /api/v1/checkpoints/default` | — | new: set/clear the hub repo default |
| CLI `checkpoint ls|rm|set-default` | local hub, path | local hub (path) + the configured remote hub (repo), each row says where it lives |
| CLI `hub-create-opts.ts` (~205) | `snapshot` = flag or PC default | + `opts.snapshotSource: 'flag' \| 'default'` |
| CLI `hubCreateIdentity` (`create-target.ts`) | repoUrl, repoKey, requester | + `projectSubdir` (git top level → project root) |
| CLI `streamJobToCompletion` | — | prints a finished job's `warnings` |

## No silent fallback

The worker resolves the requested checkpoint **before** the provider is loaded or anything is
provisioned:

1. `opts.snapshot` set → look it up in the repo scope for the provider.
   - found → create from it;
   - missing and `opts.snapshotSource === 'flag'` → the job fails:
     `checkpoint 'warm' not found for daytona in github.com/acme/widgets (packages/api); available: setup, deps`
     (or `no daytona checkpoints exist for …`);
   - missing otherwise (a configured default, or an old client that does not say) → a warning, and
     on to step 2. A PC's cross-provider `box.defaultCheckpoint` (often a docker checkpoint) is the
     usual case, so the hub's own default still applies under it.
   - a ref that is not a plain name (`../…`) is refused outright: it is joined under a store dir.
2. the hub's repo default for the provider, if any; missing → base + warning.
3. the base image.

A warning is seen in three places: the job log, the job result (`CreateJobResult.warnings`, printed
by the CLI after the create returns) and the box (a relay notice on the new box, shown in attached
sessions, 30 min TTL).

Inside the provider, `CreateBoxRequest.checkpointRequired` makes a not-found ref a `RefusalError`
before `provision()`, and an expired provider snapshot a refusal too (instead of the base-image
retry). Nothing sets it outside the worker, so a local create keeps its behavior.

## Defaults

Resolution order for a worker create: `--snapshot` flag → the PC's project config
(`box.defaultCheckpoint<P>`, resolved on the PC and sent as `snapshot` with `snapshotSource:
'default'`) → the hub's repo default for that provider → base.

The hub repo default lives in `~/.agentbox/hub/checkpoint-repos.json`, which also labels each repo
scope for the listings: `{ "version": 1, "scopes": { "<scope>": { "repo": "github.com/acme/widgets",
"subdir"?: "packages/api", "defaults"?: { "<provider>": "<name>" } } } }`. The manifests stay the
source of truth for what exists; the file only names scopes and holds defaults. Written by `checkpoint create --set-default` on a
box whose scope is a repo scope, and by `checkpoint set-default` when the ref lives on the hub.
`checkpoint rm` (any form) clears a hub default that pointed at the removed name, and still sweeps the
project-config pointers for a path scope.

`--set-default` on a repo-scoped box returns `setDefaultKey: undefined` and `defaultStore: 'hub'`;
the CLI then does not mirror a `box.defaultCheckpoint<P>` into the PC's project config (which would
outrank the hub default and dangle after an `rm` the PC never sees).

## Commands

- `checkpoint ls`: lists the local hub (path key, as today) and, when a distinct remote hub is
  configured and the project has an origin, that hub by repo. Every row ends with where it lives
  (`local` or `hub <host>`). `-g` lists every store on both, the repo groups labelled
  `github.com/acme/widgets[/subdir]`.
- `checkpoint rm <name>` / `checkpoint set-default <name>`: look the name up in both. Found in one →
  act there. Found in both → refuse and ask for `--local` or `--hub`. `set-default` on the hub needs a
  provider: `--provider`, else the one provider the name exists for (ambiguous → refuse).
  `set-default --clear` clears the local pointer, and with `--hub` the hub default (needs
  `--provider`).

## Client / hub versions

| Client → hub | Behavior |
|---|---|
| new → new | as above |
| old → new | no `snapshotSource`: a missing `snapshot` is treated as a default (base + warning, no failure; old clients cannot say "explicit"). No `projectSubdir`: repo-root scope. The hub repo default applies when no `snapshot` is sent. Old `checkpoint ls|rm` keep using `?project=` on the local hub, unchanged. An old CLI never mirrors `--set-default` because `setDefaultKey` is absent for a repo scope. |
| new → old | the old hub drops `snapshotSource` and `projectSubdir` (its validator copies known fields only) and keeps today's path-keyed, silent-fallback behavior. `checkpoint ls` asks the remote hub with `?repo=`; the old route answers `invalid_request` (project required), which the CLI reports as "the hub at … does not list checkpoints by repo yet (upgrade it)" and still prints the local rows. `rm`/`set-default` then only find local names. |

No `/api/v1` version bump: every change is an added optional field or query form.

## Existing checkpoints (migration)

Path-keyed manifests made on a worker hub sit under hashes of deleted `/tmp/agentbox-hub-worker-*`
folders. `adoptWorkerCheckpoints()` (the `checkpoints` slice) runs before every list, removal, default
write and worker resolution:

- for each path-keyed manifest whose `sourceBoxId` is still registered on this hub, and whose box's
  `projectRoot` is a worker clone with a registered `originUrl`, move the manifest dir under the
  box's repo scope (repo root; old boxes carry no subdir). The manifest keeps its `snapshotName`,
  gains `scope`/`repo`; the provider snapshot is never touched.
- idempotent: a target that already holds the same `snapshotName` just drops the duplicate source;
  a target name holding a different snapshot is left alone (both stay listed).
- everything else stays where it was: `ls -g` lists it as an `unmatched` group (no project config, no
  repo) with its `segment`, and `agentbox checkpoint rm <name> --segment <segment> [--hub]`
  (`DELETE /api/v1/checkpoints?segment=…&ref=…`) removes it, provider snapshot included.

## Providers and the SDK

No provider interface changes. Additive only:

- `@agentbox/core`: `BoxRecord.checkpointScope?`, `CreateBoxRequest.checkpointScope?`,
  `CreateBoxRequest.checkpointRequired?`;
- `@agentbox/sandbox-cloud`: `checkpointScopeOf`, `cloudCheckpointSegment`,
  `isRepoCheckpointScope`, `REPO_CHECKPOINT_SCOPE_PREFIX`. The manifest format is unchanged.

The SDK inlines both, so a plugin built against the old SDK keeps working (its own `checkpoint.create`
reading `box.projectRoot` simply stays path-keyed on a worker hub, the old behavior); a plugin that
wants repo keys rebuilds against an SDK that exports `checkpointScopeOf`. Not breaking:
`SDK_API_VERSION` unchanged; a non-urgent SDK republish picks up the helper.

The docker provider on a worker hub keeps its path-keyed image store (backlog).

## Tray

None: the tray does not list or manage checkpoints.
