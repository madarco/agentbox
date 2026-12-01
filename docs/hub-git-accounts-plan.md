# Several GitHub accounts on a control-box hub — plan

Status: Phase 0 (measurements) and Phase 1 (hub + API + CLI) done in this change. Phase 2 (Settings
UI, `hub setup` suggestions, create-time access check) and Phase 3 (sign-off on a real Hetzner
hub) are open. Follow-ups: [`hub-git-accounts-backlog.md`](./hub-git-accounts-backlog.md).

## The problem

A control-box hub in `hub.gitAuth=gh` mode holds ONE GitHub token: `GH_TOKEN` in the data volume's
`secrets.env`, made visible to git by `gh auth setup-git` (`apps/hub/lib/git-auth.ts`). Every
clone, push, `gh` call and PR sync uses it. A repo only the owner's second GitHub account can read
(`acme/widgets`, readable by `second-user` but not by the default login) fails with a 404, so the
only way to work on it today is `agentbox create --local`.

The ssh-alias work ([`ssh-alias-remotes-plan.md`](./ssh-alias-remotes-plan.md), #562) expands
`git@github-second:acme/widgets` into the real host, but the hub still reaches it with its one
credential. Its Phase 2 (the hub holds the alias's ssh key) is not built: the owner chose **one
token per account** over sending ssh keys, so everything stays https end to end and no key leaves
the PC (that plan's open question 1).

## Design

1. **Selection by repo owner.** An account is `(host, login, owners[], token)`. A repo
   `host/owner/name` uses the account of `host` that lists `owner` (case-insensitive), anything
   else the **default**, which stays today's `GH_TOKEN` (and whatever git/gh did with it), so an
   existing setup behaves exactly as before. Owner only, no per-repo rules. One owner belongs to one
   account per host: an add that names an owner another login holds is refused (`409 conflict`)
   unless the caller passes `replace`, which moves the owner. `add` for a `(host, login)` that is
   already stored replaces its token and adds the owners.
2. **Storage.** `~/.agentbox/hub/git-accounts.json` on the hub machine (the data volume on a control
   box), `0600`, written atomically (temp + rename) under a file lock (`withFileLock`). It is not
   `secrets.env`: `hub update`'s secrets merge and `hub setup` never read or write it. The API never
   returns a token; nothing logs one (`maskTokens` covers the error paths that echo gh/git output).
3. **Git** (clone, fetch, push, LFS). A credential helper (`git-credential-agentbox.cjs`, written by
   the hub at boot next to the accounts file) is installed for the hub process and its children
   only, through `GIT_CONFIG_COUNT/KEY/VALUE` in the hub's own `process.env`, never the machine's
   global git config. Per host that has an account:
   ```
   credential.https://<host>.helper       = ""            # reset the host's helper list
   credential.https://<host>.helper       = !'<node>' '<helper>' '<accounts file>'
   credential.https://<host>.useHttpPath  = true
   ```
   The helper reads `path=owner/repo.git`, and answers with an account's token only when the spawn
   carries a **pin** (below) whose account is the same one. In every other case it asks git for the
   default exactly as before: it runs `git credential fill` with the hub's `GIT_CONFIG_*` entries
   stripped, so the machine's own helpers (`gh auth git-credential` on a control box, a keychain on
   an exposed PC) answer as they always did. No token on argv, in a URL or in a stored config.
4. **`gh`.** Every hub `gh` spawn that acts for a repo gets that repo's account, **bound to its
   host**: a throwaway `0700` `GH_CONFIG_DIR` per spawn whose `hosts.yml` names only the account's
   host, no token variable at all (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`,
   `GITHUB_ENTERPRISE_TOKEN` removed), `GH_HOST` set, deleted when gh exits. A token in a variable
   would go to any host gh is pointed at (measured, below). No account: the spawn env is untouched
   (default), plus the git pin.
5. **Security.** The account is chosen from the box's **registered** origin
   (`BoxRegistration.originUrl`), never from anything the box says. See the security model.
6. **Where it applies.** A control box (`AGENTBOX_HUB_WORKER=on`: Hetzner, DigitalOcean, and an
   exposed PC via `hub expose`) in `hub.gitAuth=gh` mode. App mode, a Vercel-hosted hub, the local
   hub and ssh-only hosts are unchanged: the API answers `409 unavailable`-style refusals and the
   relay never installs the helper or touches a spawn env (`AGENTBOX_GIT_ACCOUNTS_FILE` is only set
   when the feature is active). Teams (Stage 2) are out of scope. GitHub Enterprise works: the host
   is part of every key.
7. **Three ways to add an account** (`agentbox hub git-account add --owner acme`):
   - **Device sign-in (default).** The hub runs
     `gh auth login --hostname <host> --git-protocol https --web --insecure-storage --skip-ssh-key`
     in a temporary `GH_CONFIG_DIR` (no `GH_TOKEN`/`GITHUB_TOKEN`/enterprise token in its env,
     `GH_BROWSER`/`BROWSER` set to a no-op), parses the one-time code and link from its stderr, and
     hands them to the client, which shows them and polls. On exit 0 the hub reads the token with
     `gh auth token --hostname <host>` from that folder, checks and stores it, and deletes the
     folder. Cancel (`DELETE`), the 15 minute timeout and a hub restart (boot sweep of leftover
     folders and their recorded `gh` pid) all kill the process and delete the folder.
     Shape follows `account-login.ts`: start / get / cancel, one live sign-in per `(host, owners)`,
     at most 4 in flight, finished sessions kept 30 minutes for `GET`. Unlike the LLM worker it is
     an in-process child, not a detached worker: `gh` holds no container, so there is nothing to
     survive a restart and the restart path is pure cleanup.
   - **`--token-stdin`**: a pasted classic or fine-grained token, read from stdin. Never on argv.
   - **`--gh-user <login>`**: `gh auth token --hostname <host> --user <login>` on THIS PC. The CLI
     resolves the login and scopes with GitHub itself (so the token does not leave the PC before
     the answer), shows them with the owners and the destination hub, and asks; there is no flag
     that skips that prompt for a keyring token, and without a terminal it refuses.

   Before saving, the hub resolves the login (`GET /user`), reads the scopes (`X-OAuth-Scopes`;
   `overbroadScopes` flags `admin:org`, `delete_repo`, `admin:enterprise`), and checks read access
   (`GET /repos/<owner>/<name>`) to every repo of the named owners it knows (box registrations and
   workspace projects). A repo it cannot read is a **warning**, not a refusal: the usual mistake is
   signing in as the wrong account, and the warning names the login that was used. A token GitHub
   refuses (401) is refused.

   Also `ls` (host, login, owners, source, added, last check; never the token), `rm <login>` /
   `rm --owner <owner>`, and `add` again to replace a token. Replacing the DEFAULT token is not in
   Phase 1 (backlog: it is `GH_TOKEN` in `secrets.env`, which `hub update` merges).
8. **Everything behind `/api/v1`** in a new slice `apps/hub/lib/backend/git-accounts.ts` (plus
   `git-account-login.ts` for the sign-in), not in `hub-backend.ts`. The CLI is a client.
   Auth: the same gate as every `/api/v1` settings route (`proxy.ts`): the hub token, the API key,
   a signed-in password session, or an enrolled device token. There is no per-route admin role
   today, and a **box** has no `/api/v1` credential at all (boxes only reach `/rpc` and `/bridge`),
   so a box cannot list, add or remove accounts. A device token can, exactly as it can manage LLM
   accounts (`/api/v1/accounts`); Stage 2 (teams) owns narrowing that
   ([`multi-pc-host-reach-backlog.md`](./multi-pc-host-reach-backlog.md)).
9. **Create errors.** An access failure on a hub clone names the repo owner and
   `agentbox hub git-account add --owner <owner>`, next to `--local` (`aliasCloneError` and the plain
   access-failure path in `create-worker.ts`).

### API

| Route | What |
| --- | --- |
| `GET /api/v1/settings/git-accounts` | `{ available, reason?, accounts: [{ host, login, owners, source, addedAt, lastCheck? }] }` |
| `POST /api/v1/settings/git-accounts/check` | `{ host?, token, owners? }` → `{ login, scopes, overbroad, access[] }`. Stores nothing (for the Phase 2 modal's preview). |
| `POST /api/v1/settings/git-accounts` | `{ host?, owners[], token, source: 'token' \| 'gh-user', replace? }` → `{ account, check, warnings, moved }` |
| `DELETE /api/v1/settings/git-accounts/{host}/{login}` | remove an account; `?owner=` removes only that owner |
| `POST /api/v1/settings/git-accounts/login` | `{ host?, owners[], replace? }` → sign-in view `{ session, state, userCode?, url?, … }` |
| `GET /api/v1/settings/git-accounts/login/{session}` | poll |
| `DELETE /api/v1/settings/git-accounts/login/{session}` | cancel |

## Every git / gh call site on the hub, and what it needs

"Pin" = `AGENTBOX_GIT_ACCOUNT_PIN=<host>/<owner>` in the spawn env, taken from a URL the hub
trusts. "Token env" = the account's token as `GH_TOKEN`/`GH_ENTERPRISE_TOKEN` in a `gh` spawn.

| Call site | Network op | URL comes from | Gets |
| --- | --- | --- | --- |
| `hub-worker.ts` create clone (`hubCloneUrl` + `cloneRepoWithLfs`: `git clone`, `git lfs pull`) | clone + LFS | the create request's `repoUrl` (the PC that asked) | pin from `repoUrl`; an account repo clones through the account even when a GitHub App is configured (other repos keep the App, as documented for `gh` mode) |
| `host-actions.ts` `runGitRpc` push (cloud box) | `git push <registered origin>` from a scratch repo or host checkout | registration `originUrl` | pin from `originUrl` |
| `host-actions.ts` `runGitRpc` fetch | `git fetch` | registration | pin from `originUrl` |
| `host-actions.ts` `runGhExecRpc` (cloud `gh.exec`) | any `gh` the policy allows (`api`, `pr`, `repo clone`, …) | registration (args are the box's) | token env + pin from `originUrl` |
| `server.ts` `handleGitRpc` push/fetch (docker `/rpc`) | `git push/fetch <remote>` in the host checkout | registration | pin from `reg.originUrl` |
| `server.ts` `handleGhExecRpc` (docker `/rpc`) | as cloud | registration | token env + pin |
| `timeline-hooks.ts` `gh pr view` after a box's `gh pr create` | read | registration (`ctx.originUrl`) | token env |
| `gh.ts` `resolveGhTarget` / `assertGhReady` | `gh auth status` probe | registration | skipped when the origin has an account (the account token is the readiness) |
| `github-prs.ts` workspace PR sync (`gh api user`, `gh repo view`, `gh pr list`) | read | workspace record's `repoUrl` (the user's) | host-bound account config per repo; `gh api user` per account; a definite "not found" cached 10 minutes per token fingerprint, a transient failure never |
| `activity.ts` PR sweep (`gh pr list`) | read | ledger rows from box registrations | token env per repo |
| `git-access.ts` `getGitAccess` (`gh api user`) | read | — (the default token) | unchanged: it reports the default |
| `hub-backend.ts` `branchListHost` (`git fetch --all`, create-box branch picker) | fetch | a project folder on the hub machine | default only: its `.git` may be shared read-write with docker boxes, which could rewrite `origin` to pick an account |
| `hub-backend.ts` `verifyFromBranch` (`git fetch origin <ref>`, `--from-branch` check) | fetch | a project folder | default only, same reason |
| `sandbox-cloud` `workspace-seed.ts` `seedCloneLfsObjects` / `maybeBuildDeltaLfsTar` (`git lfs fetch origin`) | LFS | the host checkout | pin from its `origin` only when it is the hub's own clone (`agentbox-hub-worker-*`, private to the hub, origin set from the create request); `-` (default) for any other checkout |
| `sandbox-docker` `in-box-git.ts` `prefetchHostLfs` (`git lfs fetch origin`) | LFS | a docker box's shared checkout | default only (the box can write that `.git/config`) |
| `skill-sources.ts` `git ls-remote` | read | a skill source URL | unchanged: default (skills are not repo-owner scoped) |
| `push-stat.ts`, `memory-relay.ts`, `ledger.ts` | local only (`rev-list`, `remote get-url`) | — | nothing |
| `git.clone` / `gh.repo.clone` RPC | not implemented (501) | — | nothing; if built, pin from registration |

Caches keyed by host only: `ghReadyCache` (gh readiness, per host). With an account for the
registered origin the probe is skipped (the account token is the credential), so a host-keyed
verdict about the DEFAULT login cannot block an account repo, and an account cannot make a default
repo look ready. `git-access.ts` caches by the default token's fingerprint and reports only the
default; the accounts list carries its own `lastCheck`.

## Security model

- **Who picks the account.** For any spawn a box causes, the hub derives the pin and the token env
  from the box's REGISTERED origin, the same value that already decides the push target and the
  `GH_HOST`. The box's argv (`--repo`, a `gh api repos/acme/...` path, a URL, a remote name, cwd)
  never reaches the choice.
- **The helper fails closed.** It returns an account token only when the spawn carries a pin AND
  the request's `path` owner maps to the SAME account as the pin. A spawn with no pin (anything not
  listed above: a skill `ls-remote`, an operator's shell) gets the default. So a box on a default
  repo that asks for `acme/*` (a push to another URL, `gh repo clone acme/secret`, a nested repo)
  gets the default token and a 404; a box on `acme/widgets` that asks for another owner's repo gets
  the default for that request, never `acme`'s token for someone else's repo.
- **`gh` stays on the box's host.** While accounts are active, a box's `gh` argv that names a
  host other than its registered origin's (`--hostname`, `-R host/o/r`, a positional URL or
  `host/o/r`, such as a `gh api https://…` endpoint) is refused before gh runs, on both relay
  paths. The origin's `api.` and `uploads.` hosts count as the origin; a flag's text (a link in
  `--body`) is not a target; a box with no registered origin is not checked (it can only get the
  default). The scan is best-effort (a URL right after a boolean flag is read as that flag's
  value); what makes it safe is that an account token sits only in a host-scoped `hosts.yml`, so a
  call that reached another host would carry no token.
- **A checkout's `origin` is trusted only in the hub's own clones.** A project folder's
  `.git/config` can be shared read-write with docker boxes, so git the hub runs there is never
  pinned from it.
- **`gh` gets exactly one token**: the registered origin's account, or the default. A box on a
  default repo running `gh api repos/acme/secret` runs with the default token. A box on
  `acme/widgets` running `gh api repos/other/x` runs with `acme`'s token: that is the account the
  owner attached to that repo's boxes, and approvals are unchanged.
- **Tests** (`packages/relay/test/git-accounts.test.ts`, `apps/hub/test/git-accounts-*.test.ts`):
  the helper's decision table (pinned/unpinned, same/other owner, other host, case), the env a
  box's `gh` gets for a default-origin box asking for an account repo, the push/fetch env from the
  registration and not the args, the API never echoing a token, owner conflicts.
- **At rest.** `0600` file, parent `0700`, atomic write, on the hub's data volume (the same trust
  level as `secrets.env`). The helper and the sign-in folders live next to it.
- **In transit.** Token only in a JSON body over the hub's TLS/Bearer channel. Never in a URL,
  argv, a log line, job output or an error (`maskTokens` on every message that may echo gh/git).
- **Approvals** stay as they are: the account changes which credential a call uses, not whether it
  is asked.

## Measured (Phase 0)

- **Device sign-in without a TTY, Linux.** `node:22-slim` + `gh` 2.106.0 from the same apt source as
  `apps/hub/Dockerfile`, `docker run` with no `-t`, stdin `/dev/null`, empty `GH_CONFIG_DIR`, no
  `GH_TOKEN`: gh printed, on **stderr**,
  `! First copy your one-time code: XXXX-XXXX` and
  `Open this URL to continue in your web browser: https://github.com/login/device`
  (plus a clipboard warning), and then waited (>30 s, polling). Nothing on stdout. With
  `GH_BROWSER=true BROWSER=true` the output is identical (nothing is opened). `SIGTERM` ends it
  (exit 143) and the config folder is still empty: gh writes nothing until success. Completing a
  real sign-in is the owner's step (Phase 3).
- **Git asks the helper with the path.** Local smart-HTTP server (`git http-backend` behind Basic
  auth, logging every credential) plus a minimal LFS batch/object endpoint, a dummy helper that
  logs its input and answers `tok-<owner>`, and a pre-existing *global* helper answering
  `GLOBAL-DEFAULT` for the same host (standing in for `gh auth setup-git`). With only the
  `GIT_CONFIG_*` env above: `git clone`, `git push` (with an LFS object), `GIT_LFS_SKIP_SMUDGE=1`
  clone + `git lfs pull` with a forced `lfs.url`, and `git ls-remote` of another owner all asked the
  helper with `path=acme/widgets.git` (LFS too: git-lfs sends the repo path, not
  `…/info/lfs`), and every request (info/refs, upload-pack, receive-pack, LFS batch, LFS object
  PUT/GET, locks/verify) reached the server with the helper's token. The env reset beat the global
  helper; without the env the same command used `GLOBAL-DEFAULT`.

- **A token in gh's env leaks to other hosts; a `hosts.yml` does not.** Same gh 2.106.0, two TLS
  hosts on one listener logging the `Authorization` header. With `GH_ENTERPRISE_TOKEN=<account>` and
  `GH_HOST=ghe.test`, `gh api https://other.test/…` and `gh api --hostname other.test user` both sent
  the account token to `other.test`. With a throwaway `GH_CONFIG_DIR` holding a `hosts.yml` for
  `ghe.test` only and no token variable, `ghe.test` got the token and `other.test` got none (also
  with `GH_HOST=other.test`); `gh auth status` still reports the login. Re-run against the env that
  `ghAccountSpawnEnv` actually builds: same result.

## Phases

0. **Prove the risky parts** (done, above).
1. **Hub + API + CLI** (this change): store, helper, pin/token env at every call site above, the
   sign-in, `/api/v1/settings/git-accounts*` + OpenAPI, `agentbox hub git-account add|ls|rm`, create
   errors, public docs (`deployed-hub.mdx`, CLI reference).
2. **Settings UI and guidance** (not built):
   - Settings > Git access card: the default login plus each account (host, login, owners, source,
     last check), Remove, and **Add** in a modal: owners, then "Sign in with GitHub" (the same
     `POST …/login`, code + link shown in the modal with a copy button, polling `GET`), or "Paste a
     token". The modal shows the check result (login, scopes, overbroad warning, repos it cannot
     read) before closing.
   - `hub setup`: after the default token, list the owners of this PC's known checkouts that the
     default login cannot read and offer `git-account add --owner` for each.
   - **Access check before a create is queued**: `POST /api/v1/boxes` on a control box runs
     `git ls-remote` (pinned) for the repo; a 404 answers `422` with the owner and the add command,
     instead of a job that fails at clone.
   - The tray: nothing in Phase 1 (no Box payload change). Phase 2 may show an "account" chip on a
     box whose repo owner has an account; that would be a new optional field.
3. **Sign-off on a real Hetzner hub** (coordinator + owner): `hub deploy`, one device sign-in for a
   throwaway private repo owned by the second account, create a box on it, push, open a PR, check
   the PR sync sees it, `hub update`, and check the accounts survive.

## Verification (Phase 1)

See the PR notes: unit tests for the store, helper, env, conflicts and the sign-in parser; a live
run in a box with an in-box `hub expose`, two accounts with dummy tokens, a local git server that
logs which token each clone/push used, a fake `gh` that logs which token each call got, a hub
restart and a `hub update`-style secrets merge.
