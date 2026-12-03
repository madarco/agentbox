# Several GitHub accounts on a control-box hub — backlog

Follow-ups to [`hub-git-accounts-plan.md`](./hub-git-accounts-plan.md). Phase 1 is in; these are
not.

## Phase 2 (planned, see the plan)

- Settings > Git access card with the accounts, Add in a modal (sign-in or pasted token), Remove.
- `hub setup`: offer `git-account add` for the owners of this PC's checkouts the default login
  cannot read.
- Access check before a create is queued (`git ls-remote`, pinned) answering `422` with the owner
  and the command, instead of a job that fails at clone.

## Open

- **Replace the default token.** It is `GH_TOKEN` in `secrets.env`, read once at boot and merged
  by `hub update`; today only `hub setup` replaces it. A `git-account set-default` would need the
  hub to rewrite `secrets.env` under the same lock `hub update` uses and re-run
  `gh auth setup-git`, plus a restart-free reload of `process.env.GH_TOKEN`.
- **Re-check on demand.** `lastCheck` is written at add time only. A `git-account ls --check` (or a
  daily sweep) that re-resolves each login and flags a revoked token, like `git-access` does for
  the default.
- **Port in the host key.** Accounts are keyed by hostname; the helper's `credential.https://<host>`
  entry matches the default https port only. A GHES on a non-standard port needs the port in the
  config key.
- **`git.clone` / `gh.repo.clone` RPC** (not implemented, 501): when built, pin it to the box's
  registered origin like push/fetch.
- **Accounts are hub-wide, not per organization.** A create clones any URL with the account that
  serves its owner, whoever asks, and the custody seed of a repo is not keyed by organization. An
  org-to-account mapping checked for every URL a create clones (`repoUrl`, `repos`, a multi-repo
  project's list) is in the multi-repo plan's backlog
  ([`plans/multi-repo-plan.md`](./plans/multi-repo-plan.md) §9).
- **Skill sources** (`skill-sources.ts` `git ls-remote`) use the default only: skills are not
  scoped to a repo owner. A private skill repo of a second account needs a way to say whose it is.
- **Teams (Stage 2).** Any `/api/v1` caller the gate admits (hub token, API key, password session,
  enrolled device) can add, list and remove accounts, as with LLM accounts. Narrow to the owner
  with the device roles of [`multi-pc-host-reach-backlog.md`](./multi-pc-host-reach-backlog.md).
- **App clones on a `gh` hub.** With a GitHub App configured on a `gh`-mode hub, repos without an
  account still clone through the App (documented in `git-access`). An account repo now clones
  through its account. Whether a `gh` hub should use the App at all is a separate decision.
- **Account repos in hub project folders.** The branch picker, `--from-branch` check and docker
  LFS prefetch use the default credential (their `.git` is box-writable). An account repo there
  falls back to whatever the default can read; a trusted per-folder origin record would lift that.
- **One origin reader.** `gitAccountPinEnvForRepo`, `checkoutEntriesFor` and `memory-relay` each
  read `git remote get-url origin` their own way.
- **Tray.** Nothing needed for Phase 1 (no Box payload or SSE change). If Phase 2 adds an
  "account" chip on a box, the tray can show it from an optional field.
