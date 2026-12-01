# ssh host aliases in git remotes, on a remote hub — plan

Status: **Phase 1 done** (2026-11-30, branch `feat/ssh-alias-remotes`). Phase 2 is designed here
and waits for the owner's OK: it sends private keys off the PC.

Related: [`multi-pc-host-reach-backlog.md`](./multi-pc-host-reach-backlog.md) (push routing to a
PC that has the repo), [`box-sources-plan.md`](./box-sources-plan.md) (repo-URL identity, the
checkouts registry), [`cloud-create-flow.md`](./cloud-create-flow.md) (how a create reaches the
box), [`hub-testing.md`](./hub-testing.md) (the `hub expose` test bed). Follow-ups:
[`ssh-alias-remotes-backlog.md`](./ssh-alias-remotes-backlog.md).

## The problem

A common multi-account setup selects a second key by host alias:

```
Host github-work
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_work
  IdentitiesOnly yes
```

and clones `git@github-work:org/repo.git`. `github-work` is not a host. It means something only
to the ssh of the machine whose `~/.ssh/config` says so. With a local relay git runs on that
machine, so it works. With a remote hub (`relay.controlPlaneUrl` set) the hub got the URL as written
and turned it into `https://github-work/org/repo`: `Could not resolve host`.

There are two separate problems:

1. **Which host is the alias?** Only the PC can tell (`ssh -G`). → Phase 1.
2. **Which account does it use?** The key decides. The hub has its own credential (a `gh` token or
   a GitHub App), and that credential may not reach a repo that only the second key can reach. →
   Phase 2.

**Phase 1 alone does not help a repo that only the second key can reach.** After Phase 1 such a
create fails before any box is built. The message names the alias, the real host and the
workaround: `agentbox create --local`, which builds on the PC with the PC's ssh config.

## Where git runs, and what broke before Phase 1

Each row was checked in the code at `origin/nightly` 8fdc167a.

| # | Topology / surface | Where git or `gh` runs, and with which URL | Before Phase 1 |
|---|---|---|---|
| 1 | Local hub, docker box, `agentbox-ctl git push` | relay on the PC, in the host checkout (`server.ts` `handleGitRpc`), the remote as configured | works |
| 2 | Local hub, cloud box, push/fetch | relay on the PC (`host-actions.ts` `resolvePushRepo`): host checkout, `origin` as configured | works |
| 3 | Local hub, `gh` proxy | relay on the PC, `resolveGhTarget` (`gh.ts`) expands the host with `ssh -G` | works |
| 4 | Remote hub, `agentbox create` (cloud, `cloud.viaHub`) | hub worker: `leaseRemoteUrl` → `toHttpsUrl(repoUrl)` (`hub-worker.ts`), clone with `cloneRepoWithLfs` | **breaks**: `https://<alias>/org/repo`, `Could not resolve host`. App mode leases by owner/repo, then `toAuthedHttpsUrl` keeps the alias host: same failure |
| 5 | Remote hub, the box built in row 4 | registered `originUrl` = `toHttpsUrl(repoUrl)` (`cloneRepo`'s scrub URL) | **breaks**: every later push from the hub (scratch repo, `host-actions.ts` `scratchPushUrl` → `toHttpsUrl`) targets the alias |
| 6 | Remote hub, `gh` proxy for any box | relay on the hub, `resolveGhTarget(reg.originUrl)` runs `ssh -G` **on the hub** | **breaks**: no alias on the hub, so `GH_HOST=<alias>`. It also ran `ssh -G` on the hub at all |
| 7 | Remote hub, web UI / tray create | hub `projectRepoUrl` (`hub-backend.ts`): hub-local folder origin, project registry, then a box registration's `originUrl` → row 4 | **breaks** (row 4) whenever the stored URL is the alias |
| 8 | Remote hub, PC-built cloud box (`--local`) | create on the PC; registered on the hub with the PC's `origin` (`cloud-provider.ts`). Pushes route to the origin PC (host-reach) and run in its checkout | works while a PC with the repo is online. With none, falls back to row 5's scratch push: **breaks** |
| 9 | Workspace PR sync | hub, `gh repo view <ghRepoArg(project.repoUrl)>` (`github-prs.ts`, `timeline-pr.ts`), no expansion | **breaks** for an alias project on any hub: the arg is `<alias>/org/repo` |
| 10 | Workspace ids, box ↔ workspace joins | `repoProjectKey(repoUrl)` / `repoMatchKey` on the URL as written (scan: `workspace-scan.ts` on the PC). Hub-built boxes join by `originUrl` (`workspaceForBox`) | consistent but alias-keyed. Once row 5's URL is expanded it no longer matches an alias-keyed project, so the scan has to expand too |
| 11 | Repo key, custody slug, checkouts registry | `repoKeyAtEdge` on the PC (`project-slug.ts`), sent as `repoKey`, hub accepts as sent | works (expanded already). But `repoKeyAtEdge` also ran `ssh -G` when called on a hub (`project-custody.ts`) |
| 12 | `git.pushMode=direct` cloud box | the box itself, with the carried credential. `seedGitCredentials` (`git-identity.ts`) builds `insteadOf` from the PC origin's host as written | **breaks**: token mode rewrites `https://<alias>/`, ssh mode dials `<alias>` with no config in the box |
| 13 | ssh-over-443 (`Host github.com / HostName ssh.github.com / Port 443`) | as rows 4–12; the URL names the real host `github.com` | works. `repoKey` already folds the 443 endpoints back to the forge |
| 14 | GitLab / Bitbucket alias (`Host gl-work / HostName gitlab.com`) | as rows 4–12; `gh` rows don't apply | same breakage as GitHub, minus `gh` |

## Phase 1 — expand on the PC (done)

One rule: **the PC expands, everyone else uses the expansion.** The hub never runs `ssh -G`.

- **The expansion.** `expandRemoteUrl(url, resolve)` (pure, `@agentbox/config` `repo-key.ts`,
  beside `repoKey`, on the one ssh-remote parser `parseSshRemote`) replaces the host of an ssh-form
  remote with what `ssh -G` resolves it to. The ssh-over-443 endpoints fold back to their forge
  (`ssh.github.com` → `github.com`, port dropped), so a 443 alias expands to the URL any machine can
  use. The user is the one written in the URL. With none, it is `git` on github.com, gitlab.com and
  bitbucket.org, the `User git` the alias supplied. `ssh -G`'s user is never used: it prints the
  local login when none is configured. A port the alias adds is carried only on an `ssh://` URL. An
  scp path may be home-relative, and no `ssh://` spelling says so on every server. That loses
  nothing on a hub, which clones over https.
  **A URL whose host is real is returned byte for byte**: http(s), `git://`, local paths,
  unparseable input, and any ssh remote whose resolved host equals the host as written
  (case-insensitive, after the forge fold). That covers the 443 config, whose URL already says
  `github.com`.
  `expandRemoteUrlAtEdge(url)` (`@agentbox/sandbox-core` `project-slug.ts`) supplies `ssh -G`
  (cached 60 s per host, in-flight lookups shared). `repoKeyAtEdge` is now
  `repoKey(expandRemoteUrlAtEdge(url))`, so the key and the `repoUrl` sent beside it cannot
  disagree. `remoteAliasOf(url)` returns `{ asWritten, expanded, alias, host }` only when they
  differ.
- **The hub never runs `ssh -G`.** `resolveSshConfigTarget` returns null in a control-box process
  (`AGENTBOX_HUB_WORKER=on`), for every caller. So `repoKeyAtEdge` and `expandRemoteUrlAtEdge` keep
  the host as written there, and the relay's `resolveGhTarget` takes the registered host as
  verified (it is already the real one) instead of probing it. That closes the latent calls in
  rows 6 and 11.
- **Create through a hub (row 4).** `hubCreateIdentity` (`create-target.ts`), used by every CLI
  path that sends a `repoUrl` (`create`, background `-i`, `claude`/`codex` via the hub), now also
  returns `repoUrl` (expanded) and `repoUrlAsWritten` (only when it differs). `repoUrl` is the field
  every hub already reads, so **an older hub builds from the expanded URL too**. The new field is
  validated by `POST /api/v1/boxes`, carried by `controlPlaneCreateRequest` onto
  `CreateJobRequest.repoUrlAsWritten`, and used only for the error message (and by Phase 2). The CLI
  logs one line when it expands: `origin uses ssh alias github-work (github.com): the control box
  clones git@github.com:org/repo with its own credential`.
- **Fail early, by name.** `makeControlPlaneCreateBox` (`create-worker.ts`) wraps the lease and the
  clone. If either fails with an access error (not found, permission denied, 401/403, App not
  installed; a missing branch or a network error keeps its own message) and the job carries
  `repoUrlAsWritten`, the error is
  `aliasCloneError` (`create-worker.ts`): it names the alias, the real host, the hub's failure, says
  the hub's credential cannot reach a repo that only that key can, and gives the workaround
  (`agentbox create --local`). It shows git's own `fatal:`/`remote:` line with any credential
  in a URL masked, and keeps the original as `cause`. A request without the field (an older CLI, the web UI on a
  hub-local folder) whose clone fails with `Could not resolve host` gets the same advice phrased
  as a guess. No box is created, so nothing needs cleaning up.
- **Stored URLs are expanded (rows 5, 7, 8).** The web UI and the tray pick a known project, so
  the hub must already hold the expanded URL:
  - a hub-built box registers `toHttpsUrl(expanded)` (it was the alias before);
  - a PC-built cloud box registers `expandRemoteUrlAtEdge(origin)` (`cloud-provider.ts`, create and
    re-register), so the hub's scratch push, `gh` and `projectRepoUrl` read a real host;
  - the workspace scan (`workspace-scan.ts`) sends the expanded `repoUrl` (row 10).
  The cloud `BoxRecord` stores the same expanded URL, so every re-registration sends it. The PC's
  checkout keeps the alias, and the relay pushes from that checkout: **pushes made on a PC keep
  the alias**, so they use the key that alias selects. Docker box registrations (local relay only)
  are unchanged.
- **A hub on the PC expands too.** `hostOriginOf` (`hub-backend.ts`, the folder origin behind a
  project and a box's workspace join) goes through `expandRemoteUrlAtEdge`. A localhost hub is the
  PC and owns that ssh config. On a control box the call is a no-op.
- **Workspace ids (row 10).** A project's id is `repoProjectKey(repoUrl)`, so expanding the scan
  changes the id of an alias project once, on its next scan. `addWorkspace` re-keys it in place:
  a folder this machine already mapped under the old id gets the new one, and the workspace's tasks
  filed under the old id move with it (`rekeyTasks`, after the workspace lock is released). While
  another machine still maps the old id, the old project stays and so do its tasks, until that
  machine rescans. Projects with a real host are unchanged (byte-for-byte rule).
- **PR sync and links (rows 9, 6).** They read the stored URL, now expanded, so `ghRepoArg` gives
  `org/repo` and `GH_HOST` stays on github.com. Nothing in `github-prs.ts` changed.
- **Direct push mode (row 12).** `seedGitCredentials` expands the PC origin's host first and adds
  `url.<real>.insteadOf <alias>` rewrites (scp and `ssh://` forms), so the box's `origin`, still the
  alias from the bundle, reaches the real host with the carried credential.
- **Front-ends.** Local CLI: rows 1–3 unchanged. CLI on a remote hub: row 4. Web UI and tray: they
  send a `projectId`, and the hub resolves it from stored URLs. No `/api/v1` response shape changed,
  so the tray needs nothing. The OpenAPI spec documents `repoUrlAsWritten` on `POST /boxes`.
- **Providers.** The clone path is the same for every hub-built provider (hetzner, e2b, vercel,
  daytona, digitalocean, `docker:<host>` shared engines, plugins). PC-built cloud boxes all register
  through `cloud-provider.ts`. Bare docker never goes through a hub clone (rows 1–3).

### Not covered by Phase 1

- A repo that only the alias's key can reach (the reason for the alias). It fails early with the
  message above. → Phase 2.
- The web UI / tray creating from a folder **on the hub machine itself** whose origin is an alias
  (only an exposed PC has such a folder): the hub cannot expand it. It gets the "does not resolve"
  message. → backlog.
- Boxes and workspace projects registered before Phase 1 keep the alias URL until their next
  registration or scan. → backlog (a one-shot migration from the PC).

## Phase 2 — the hub holds the keys and the same aliases (not built: superseded by per-account tokens, see open question 1)

The owner's idea: give the hub the same alias **and** the key it selects, then clone and push over
ssh with the URL exactly as written. The second account then works everywhere a first-account repo
does.

1. **What travels.** For each alias the user picks: the resolved Host block (`ssh -G <alias>`
   filtered to `hostname`, `port`, `user`, `identitiesonly`, `identityfile` → renamed), the private
   key file, and the `known_hosts` lines for the real host (`ssh-keygen -F <host>`). Never the whole
   `~/.ssh/config`, never `ProxyCommand`/`ProxyJump`/`LocalCommand`/`Match exec` (they run code on
   the hub), never agent sockets.
2. **Where it lands.** A new hub custody scope `ssh`, scoped to the device (and, with Stage 2, the
   user) that sent it: `ssh/<deviceId>/<alias>/{host.json,key,known_hosts}`. The hub materializes
   `~/.ssh/agentbox/config` (one `Host` block per alias, its `IdentityFile` under
   `~/.ssh/agentbox/keys/<deviceId>/<alias>`, mode `0600`, dir `0700`), included from `~/.ssh/config`
   with a single `Include`. Two devices sending the same alias name for different keys get
   device-prefixed aliases, with `GIT_SSH_COMMAND -F` chosen per job.
3. **When it runs.** `agentbox hub setup`: a multi-select of the aliases used by this PC's known
   checkouts. It asks first and defaults to none. `agentbox credentials push --ssh` does the same
   later. On every create the CLI compares the key's content hash with the hub's record and re-sends
   on change. `agentbox hub ssh ls` lists aliases (device, host, key fingerprint, last used).
   `agentbox hub ssh rm <alias>` deletes the alias, its key and its known_hosts lines.
4. **Clone and push.** With an alias on record for the requester, the worker clones
   `repoUrlAsWritten` over ssh with `GIT_SSH_COMMAND="ssh -F ~/.ssh/agentbox/config"` and registers
   the as-written URL plus the requester's device id. Pushes from that box's scratch repo use the
   same alias. `gh` stays on the expanded host (it has no notion of ssh aliases).
5. **Keys that cannot travel.** Passphrase-protected keys (`ssh-keygen -y -P '' -f` fails),
   hardware keys (`sk-ssh-ed25519@…`, `sk-ecdsa-…`), and keys only in an agent (no `IdentityFile` on
   disk, or `IdentitiesOnly no` with an agent socket) are detected, skipped with the reason, and that
   repo's pushes are routed to a PC that has the alias (multi-PC host-reach). The clone then needs
   `--local`.
6. **Boxes never get keys**, with one exception: direct push mode (`git.pushMode=direct`, already
   refused on a control box), where the box gets only its own alias block and key, as it gets a
   token today.

### Security model (Phase 2)

- **Opt-in, per alias, interactive.** No key leaves the PC without a prompt naming the alias, the
  host and the key fingerprint. No flag or env var skips the prompt (same bar as
  `git-creds-gate.ts`).
- **Least scope.** A dedicated deploy key or machine-user key is the recommended choice, and the
  prompt says so. A personal key with access to every repo of that account is allowed but called
  out.
- **At rest.** Custody blobs are stored like the other credential scopes (the hub's custody store,
  admin-token gated). On disk: `0600` keys, `0700` dir, owned by the hub user. Nothing under the
  web root. The key never appears in logs, job output, the `/api/v1` payloads or the custody
  listing (fingerprint only).
- **Scoping.** A job uses only the keys of its requester's device (the verified device token, not a
  body field). A box built from the web UI by user U uses only U's devices' keys. Until Stage 2
  (teams) every device belongs to the one owner, so this is per-device.
- **Revocation.** `hub ssh rm`, `hub destroy`, and a device's revocation delete its keys and
  regenerate the config. A key-hash change replaces the key atomically.
- **No code execution.** Only the whitelisted ssh options travel, so a hostile or mistaken config
  cannot run commands on the hub.
- **Host keys.** `StrictHostKeyChecking yes` with the shipped known_hosts lines. No `accept-new`, so
  a first contact cannot be redirected.

## Open questions for the owner

1. **Phase 2 at all?** It is the only way to have a hub reach second-account repos without the PC.
   The alternative is a second `gh` token or GitHub App installation per account on the hub
   (`hub.gitAuth` per owner/org), which keeps keys on the PC and uses https end to end. Which do you
   want?
   **Decided: tokens per account.** The owner chose a GitHub token per account, selected by repo
   owner, over sending ssh keys; Phase 2 stays unimplemented. Built in
   [`hub-git-accounts-plan.md`](./hub-git-accounts-plan.md) (`agentbox hub git-account add`).
2. **Default for `hub setup`.** Offer the alias step only when an alias is in use by a known
   checkout (proposed), or always?
3. **Key choice.** Accept any unencrypted key, or require a dedicated deploy/machine-user key
   (refusing a key that is also the PC's default `id_*`)?
4. **Old records.** Re-register existing boxes and rescan workspaces from the PC once after the
   upgrade (a `doctor --fix` step), or let them heal on their next registration/scan?
5. **Clone-only fallback.** When the hub's credential cannot read the repo, should the hub ask an
   online PC to bundle the repo (host-reach, like `cp fromHost`) instead of failing? It would make
   Phase 1 cover clone for second-account repos, at the cost of a PC dependency at create time.

## Verification (Phase 1)

- Unit: `expandRemoteUrl` (alias, dotted alias, 443 alias, port, GitLab/Bitbucket, real host byte
  for byte, https/local untouched), `remoteAliasOf`, `aliasCloneError`, the control-box guard on
  `resolveSshConfigTarget`, `controlPlaneCreateRequest` carrying `repoUrlAsWritten`, `validate`
  accepting/refusing it, `addWorkspace` re-keying a project and its tasks.
- Live, in a box, scratch `HOME`: an ssh config with a made-up alias `github-second` → github.com, a
  public repo cloned with that alias, an in-box `agentbox hub expose` as the remote hub, then a
  create → repo id, PR link and workspace id on the expanded URL. See the PR notes for what ran.
- Real Hetzner control box: the coordinator's sign-off.
