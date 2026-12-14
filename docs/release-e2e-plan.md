# Release E2E plan

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). Implemented in [`e2e/`](../e2e) (`pnpm e2e`); [`test-plan.md`](./test-plan.md) is the short how-to plus the old checklist's coverage map; open items in [`release-e2e-backlog.md`](./release-e2e-backlog.md).

Before every release we run a small number of **real-life scenarios** against the **installed CLI**, on every provider and on a Linux host. Each scenario is a flow a user actually goes through: a fresh install, then an agent turn that ends in a merged PR. One scenario asserts many things. A human can read the report and say "yes, that's what a user sees".

Nothing here runs in GitHub CI. It runs locally, with real bakes, real boxes, real `gh` PRs and merges, and real cloud spend.

## Principles

- **About 9 scenarios, not 300 checks.** A scenario is an ordered list of named steps. Each step asserts ground truth: a provider SDK call, `gh api`, the hub `/api/v1` payload, a file inside the box. Exit codes don't count.
- **Edge cases come after the flow.** Each scenario ends with a few short, independent checks that reuse the box the flow left behind (for example "carry on a non-TTY without opt-in fails loud"). They are cheap because the expensive setup is already done.
- **Test what ships.** `npm pack` the CLI, install it into an e2e prefix, and run it from there. Packaging bugs never repro from the dev symlink.
- **Same machine, separate `HOME`.** See [Isolation](#isolation). No docker-in-docker, no VM for the Mac run.
- **Parallel by target.** Every target (provider × host) is its own worker. Scenarios within a target run in parallel where they don't share a box.
- **Scripted first, AI for judgement.** Steps are deterministic code. Where an assertion is fuzzy (does the tray menu look right? did the TUI render the session?), the step captures a screenshot or screen dump and asks a headless Claude judge a yes/no question with a stated expectation. The judge's verdict and the evidence go in the report.

## Targets

| Target | Host | Notes |
|---|---|---|
| `docker@mac` | this Mac, e2e `HOME` | Cap at 2 concurrent boxes (the Docker VM OOMs at about 3 build-heavy boxes). |
| `docker@linux` | the Hetzner test VM ([`scripts/hub-test-vm.sh`](../scripts/hub-test-vm.sh)) | The same runner, shipped with `hub-test-vm.sh deploy`. Results are copied back. |
| `remote-docker` | Mac → the Linux test VM over SSH | Exercises the sync path against a docker engine the user owns. |
| `daytona` | this Mac | 10 GB/sandbox cap: keep the test repo small. |
| `hetzner` | this Mac | Mind the account's server quota. |
| `vercel` | this Mac | Max 4 exposed ports, `iad1` only. |
| `e2b` | this Mac | Hobby tier: 1 h session cap and a concurrency limit. |
| `vz` | this Mac (Apple silicon only) | Linux VMs through Apple's Virtualization framework. CI runners cannot run VZ guests, so the target skips on any other host with the reason. Runs S1-S5, S9, S12. |
| `vz-omarchy` | this Mac (Apple silicon only) | Omarchy desktop VMs. No checkpoints, so S3's checkpoint steps skip. Runs S1-S5, S12. |
| `vz-macos` | this Mac (Apple silicon, macOS 27+) | macOS VMs. At most 2 boxes at once (macOS allows two macOS VMs per Mac), less any the user already runs; skipped when two already run. No DinD (S4 skips) and no checkpoints; `stop` is a guest shutdown, so S3's restore check skips. Runs S1-S3, S5, S12. |
| `team@hetzner` | this Mac + the Linux test VM | **Opt-in, never in `all`.** Runs S11 only: it deploys its own control box (a VPS per run). |
| `remote@hetzner` | this Mac, as the client of a control box | **Opt-in, never in `all`.** Runs S13 only: it deploys its own control box (a VPS per run) and drives every box through it. |

`--targets all` includes the three vz targets; they skip themselves off an Apple silicon Mac, so `all` stays green on a host that cannot run them. The vz gate on its own is `pnpm e2e --targets vz,vz-omarchy,vz-macos --no-tray`.

The tray only runs on `*@mac` targets, since it is a macOS app. It follows the e2e hub, whichever provider the boxes are on.

## Scenarios

Each row lists the steps of the flow, then the edge cases run after it. The `covers` column maps back to the IDs in [`test-plan.md`](./test-plan.md), so no coverage is silently dropped.

### S1. Fresh install and first bake

A new user installs AgentBox and gets to a baked, healthy setup.

- Install the packed tarball into the e2e prefix. `agentbox --version` matches the tarball, and `agentbox` with no args prints help.
- `agentbox install` non-interactively (the wizard path the website tells users to run).
- `agentbox hub start`: `/healthz` returns 200 unauthenticated. `/api/v1/boxes` without the token returns 401, and with it returns 200.
- `agentbox <provider> login --status` reports the seeded credential.
- `agentbox prepare --provider <p>` does a real bake through the hub queue. The prepared-state file or image exists, and `prepare --status` reports it.
- The tray (Mac only) launches against the e2e hub and shows it as connected.

Edge cases: `prepare` again is a fast skip; relay admin endpoints reject non-loopback callers; `/rpc` without a bearer is refused.

Covers: BOOT-001/002, PREP-001..006, RELAY-001/004..006.

### S2. Agent round trip to a merged PR

The core flow. Run once per agent: `claude` on every target, `codex` and `opencode` on docker targets plus one cloud per release, rotating.

- Start from a test repo with a dirty tree: a staged change, an untracked file, a `carry:` entry.
- `agentbox <provider> <agent> -i "<prompt>"` creates the box. The box is `ready`, the staged and untracked files are in `/workspace`, and the carried file is at its destination, owned by the box user.
- The agent does a real logged-in turn: it creates a file and commits it on the box branch. "Ready" is not "usable", so this step is required.
- Push through the host relay. The branch exists on GitHub (`gh api`).
- `gh pr create`, then `gh pr merge --squash`. The PR is `merged` on GitHub, and the hub workspace timeline reports `Box.pr.state == merged` with the right `branchUrl`.
- `agentbox ls -j` and `GET /api/v1/boxes` agree on the box's state and branch.
- Tray (Mac): the box row appears under its project with the PR label.

Edge cases: carry on a non-TTY without opt-in fails loud; `AGENTBOX_CARRY=skip` copies nothing; an invalid `agentbox.yaml` aborts create before any spend; `attach` finds the live session and doesn't start a new one.

Covers: CLAUDE-001..004, CODEX-*, OPENCODE-*, CREATE-001..003, CREATE-010, CREATE-013..015, ATTACH-001, RELAY-008/009, LS-001..003, CTL-002.

### S3. Lifecycle and checkpoints

The box from S2 survives everything a user does to it over a week.

- Pause and resume, then stop and start. A marker file in `/workspace` survives each step, and the agent session comes back on `claude start`.
- `checkpoint create`, then `create --snapshot <it>` makes a second box that has the marker.
- `checkpoint set-default`, then a plain create uses it; `set-default --clear`, then `checkpoint rm`.
- `destroy -y` on both boxes. The provider SDK lists no sandbox, server, snapshot or volume carrying the run id.

Edge cases: `start` on a running box is a no-op; `destroy --keep-snapshot` keeps the checkpoint; on docker, `checkpoint create --merged` flattens.

Covers: PAUSE-*, START-*, CKPT-*, DESTROY-*, CREATE-004.

### S4. A project with services

A real app runs in the box and the user reaches it from the host.

- Use `examples/express-ready`, whose `agentbox.yaml` has a DAG with `ready_when` port, http and log checks, plus a restart policy.
- `agentbox wait` returns when the units are ready. `status` shows them running, and `logs <svc>` has the expected line.
- `agentbox url --print` returns 200 from the host. On cloud targets this is the preview URL, and on docker it is the Portless or loopback URL.
- `screen --print` returns a VNC URL that answers.
- `cp` a file in and out; `download` pulls `/workspace` back.
- Kill the service process: `restart: always` brings it back.

Edge cases: `wait --units` with a unit that never becomes ready times out non-zero and names it; editing `agentbox.yaml` and reloading applies the change.

Covers: WAIT-*, STATUS-*, LOGS-*, URL-*, SCREEN-*, CP-*, DL-001..005, CTL-006..015, TOP-*.

### S5. Host tools, approvals and secrets

What the box is allowed to reach on the host, and how the user approves it.

- From inside the box, call an ungranted host tool. It is refused, and the message names both remedies.
- Request it. The approval appears in `GET /api/v1/approvals`. Answer it through `/api/v1/approvals/{id}/answer`, and the tool works at once without a restart.
- A credential-deny rule blocks the known credential argv; `strict` mode prompts every call; revoking removes the command.
- No host credential reaches the box: grep the box's env and filesystem for the seeded token values.

Covers: TOOLS-001..009, RELAY-010.

### S6. Service agent (openclaw)

A bot a user runs rather than attaches to.

- `agentbox openclaw` reaches `ready`, and the URL answers with the box's real gateway token.
- The `openclaw:` overlay reaches the config, and an in-box hand edit survives a restart.
- Backup, restore into a new box, and clone, all through `/api/v1`.

Edge cases: a bad overlay writes nothing; the gateway identity never leaves its box.

Covers: CLAW-001..006.

### S7. Workspace, tasks and manager

The multi-box flow a user drives from the manager.

- Create a workspace over two test repos and add tasks to it.
- The hub starts the manager in its tmux session (under the e2e `TMUX_TMPDIR`), and the manager starts a box for a task.
- The workspace timeline shows the box, its branch lane and its PR. `POST /api/v1/managers/{id}/message` reaches the manager.
- Tray (Mac): the Manager window opens on the workspace and its Timeline shows the same rows.

### S8. Interactive surfaces

What the user sees on screen. Evidence goes into the report as screen dumps and screenshots, checked by the AI judge.

- `agentbox dashboard` through `pnpm drive`: the sidebar lists the boxes, `Ctrl-a` opens the leader menu, switching boxes works both ways with `Ctrl+Alt+↑/↓` (`Option` on macOS) and with `Ctrl-a ↑/↓`, the footer names the platform's modifier, `Ctrl-a q` quits cleanly.
- `agentbox shell <box>`, a one-shot `shell -- <cmd>`, then `shell ls` and `shell kill`.
- Tray (Mac): open the menu; the New Box panel picks the right project and provider; start, stop and push a box from the menu, and check the effect through `/api/v1`.
- Hub web UI (Playwright): the boxes page lists the same boxes, and the approval from S5 can be answered there.

Covers: DASH-*, SHELL-*, the tray and web UI (no IDs today).

### S9. Multi-repo boxes

A box holding two repos ([`plans/multi-repo-plan.md`](./plans/multi-repo-plan.md)). The second repo is `TEST_REPO_2` (`--repo2`, default `madarco/test`, private, non-LFS, next to the first test repo). The fixtures live under `~/.agentbox-e2e/work/<run>/`, outside the agentbox checkout, so no parent repo is ever scanned or registered as a checkout.

1. **Folder of clones** (every target). A folder with clones of both repos (`app`, `lib`), a loose file and a top `agentbox.yaml` that declares `api` with `cwd: app` and includes `lib/agentbox.yaml` (committed in the host clone only), which declares `web`.
   - Both repos are at `/workspace/<dir>` on `agentbox/<box>`, at their host HEADs; `/workspace` is not a repo and holds the loose files.
   - `wait --units api lib:web` returns, and each service answers with its own folder as cwd.
   - A commit in each repo in the box, then `agentbox git push <box>` with no `--repo`: each branch is on its own GitHub repo with that commit at its head.
   - `agentbox git status <box>` prints exactly two `==> <name> (/workspace/<dir>) <==` blocks.
   - `agentbox git pr create <box> --repo lib` opens the PR on the second repo only; the step closes it.
2. **`--repo` on a root repo** (docker targets). A box from a clone of the first repo with `--repo <clone of the second elsewhere>:lib`. The extra is at `/workspace/lib` at its host HEAD and hidden from the root's `git status`; a push with `--repo lib` lands on the second repo and not the first.
3. **`repos:` naming a repo this PC never cloned.** A container folder whose `repos:` lists the first repo (cloned at `app`) and the second (no checkout anywhere).
   - Cloud targets: `create` reports `/workspace/lib  cloned from <url>`, the box has it at the remote's default-branch HEAD on the box branch, and a push with `--repo lib` lands on GitHub.
   - Docker targets: `create` fails with the documented `docker boxes need a local checkout of <repo>; clone it or use a cloud provider`, and no box is left.
   - Skipped on remote-docker, which resolves it like a cloud box.
4. **Checkpoint** (every target). A gitignored marker in each repo of the step 1 box (listed in that repo's `info/exclude`), then `checkpoint create` and `create --snapshot` from the same folder. Both repos are on the new box's branch at the host base HEAD, and both markers survived. A restore resets each repo to the host base ref and keeps only the gitignored warm tree ([`create-and-checkpoints.md`](./create-and-checkpoints.md), Restore), so step 1's commits are not expected on the new box.
5. **Hub payload** (every target). `GET /api/v1/boxes` gives the step 1 box `repos[]` with `app` and `lib`, `app` alone marked `primary`, both on the box branch. A one-repo box made for the check has no `repos`.

Steps 2 to 5 are separate groups: a failure in one does not skip the others, only a failure in step 1 does. Each step destroys the boxes it made, so the scenario holds at most two at once. The sweep deletes the run's branches and closes its PRs on both repos.

Covers: MREPO-001..005.

### S10. Two people, one hub

One hub with users and two people on the same machine ([`teams.mdx`](../apps/web/content/docs/teams.mdx)). Person A's scratch `HOME` runs the hub (`hub expose --no-autostart` with a pre-seeded `control-plane.env`, the password profile), person B's is a computer enrolled with `hub login`, and a third `HOME` is B's second computer. All three live under `~/.agentbox-e2e/s10/<run>-<target>/` with their own relay ports (the e2e port + 14, + 15 and + 16, never 8787 or the e2e hub's). Each `HOME` has its own machine id, which is the device id, so the hub sees three computers. The CLI runs without `GH_TOKEN` or a host claude token: no GitHub, and the only logins are fakes. Docker targets only (`docker@mac`, `docker@linux`); on Linux the hub binds `0.0.0.0` because a docker box cannot reach a loopback-bound hub through the bridge.

1. **Members and a device.** A signs in (better-auth cookie) as owner, sets a commit identity and invites B (`POST /invitations`); B registers from the link, signs in, sets their identity, adds a claude API key and makes it their default; `hub login --no-browser` from B's `HOME`, and B approves its own code. The device is listed as B's.
2. **A box for someone else.** B creates a claude box for A with B's device token (`POST /boxes` with `ownerUserId`: B's CLI cannot route a docker create to another machine's hub). `owner` is A, `createdBy` is B, `subscriptions.claude` is `claude/default` (A is the first owner), the box commits as A's identity, and A's login is in the box's credential file.
3. **Attach and reassign.** `agentbox attach` from B is refused, naming A and `agentbox assign`. `agentbox assign` from B succeeds: owner B, `subscriptions.claude` is B's key, the box commits as B, A's login is in neither the credential file nor any process environment, B's key is. `POST /boxes/{id}/attach` answers 200 to B and 403 to A.
4. **A second computer.** B enrolls the third `HOME` with `hub login`; B approves it from the first computer's session. `hub devices list` on the new computer and A's `GET /devices` show two live devices, both B's (A reads the owner as Bob). The new computer's `agentbox ls -g` shows the box with owner B, and `POST /boxes/{id}/attach` with its device token answers 200.
5. **Only the creating computer auto-approves (#632).** A docker box never uses host-reach (the hub's machine runs its copies), so this step registers a synthetic cloud box from B's first computer: `POST /admin/register-box` with that device's token, `kind: cloud`, the first computer as origin machine, and a local clone with origin `github.com/example/s10-app` as origin folder. The second computer reports its own clone of that repo (`PUT /checkouts` with its device token). The box then asks for `cp.fromHost` over `/rpc`. With both computers up, the first takes the copy and auto-approves it as a contained copy (its hub log says so), no approval reaches the hub, and the second is never handed it. Then the first computer is stopped and the step waits out its presence window (about 70 s). Now the second takes the copy as a computer that has the repo, raises an approval on the hub instead of auto-approving, and B's "no" denies the copy. No sandbox runs behind the box: the routing, both computers' relays and the approval path are real.
6. **Revoking it.** `hub devices revoke <second>` from B's first computer is refused: a device token may revoke only itself, and the hint points at the Devices page. B revokes it with their session instead (`POST /devices/{id}/revoke`, what the Devices page does). The second computer's token gets 401 at once and its `ls` fails. The first computer's token still lists and attaches, and the box's owner and state are unchanged.
7. **A task for someone else.** A registers a workspace; B runs `tasks add --for <A's email>`. On the hub the assignee is A, the author B, and the task is on A's `assigneeUserId=me` list.
8. **Removal.** A removes B (`DELETE /members/{id}`). B's device token gets 401 at once; the removal reaches `awaiting-rotation`; the box is stopped with no owner; the task's author still reads Bob and the `box.assigned` row keeps B as its actor.

Edge: the run's own localhost hub (no users) lists boxes with no `owner`/`createdBy`/`access`, answers 401 without a token and 404 on `/members`.

The boxes are read with `docker exec` (B's CLI has no container to exec into: a docker box lives on the engine of the hub that built it). The teardown destroys the box through A's hub, drops the synthetic registration, stops the three hubs and deletes the scratch `HOME`s.

Covers: TEAM-001..009.

### S11. Two people, two machines, a deployed control box

The S10 story on real infrastructure ([`deployed-hub.mdx`](../apps/web/content/docs/deployed-hub.mdx), [`teams.mdx`](../apps/web/content/docs/teams.mdx)). It runs only on the opt-in `team@hetzner` target (`pnpm e2e --targets team@hetzner`), which `--targets all` leaves out. Person A is this Mac: a scratch `HOME` under `~/.agentbox-e2e/s11/<run>/` with its own relay port (the e2e port + 20). It holds only the Hetzner key and a pre-seeded `control-plane.env` whose `GH_TOKEN` is the test VM's GitHub account. Person B is the Linux test VM ([`scripts/hub-test-vm.sh`](../scripts/hub-test-vm.sh)), reset first, with the run's tarball installed and neither provider keys nor agent logins. The repo is the non-LFS `agentbox-hubtest` that `hub-test-vm.sh testrepo` keeps under the VM's GitHub account. No agent runs: the box is a plain `create`, so no login is needed. Generated passwords live in `0600` files under the run dir, deleted at teardown. Sessions come from sign-in links, never from a password sign-in.

Before anything is made, the step lists every server, firewall, snapshot and SSH key on the Hetzner account.

1. **Deploy, invite, enroll.**
   - The run's tarball is served from this Mac through a Cloudflare quick tunnel. `hub deploy hetzner --package <tunnel URL> --sign-in-links` deploys it, and the control box's `/healthz` must report that version.
   - A signs in with a sign-in link, sets a commit identity and gives the hub a GitHub account for the test account's repos (`hub git-account add --owner <that account> --token-stdin`).
   - A invites B, and B registers from the invitation.
   - On the VM, `hub login <hub> --no-browser` prints a code. B approves it with B's own sign-in-link session; A approves nothing.
   - The device is listed as B's, and the deploy enrolled A's Mac as A's.
2. **Register a project from the Mac.** In a scratch repo whose origin is the test repo, with one untracked file, A runs `agentbox hub project push`. Before it, `GET /api/v1/projects` lists no project for the repo; after it, exactly one, with that origin. A second push says the project is already registered and still leaves one. `GET /projects/{id}/seed` shows the untracked-files seed, and the create preflight for that id reports carry as unavailable, as for any repo the control box clones. After B creates a box from the VM's checkout in step 4, the repo is still one project, the one holding the box.
3. **Bake.** `agentbox prepare --provider hetzner` from A runs on the control box. It must produce a new base snapshot, which the teardown deletes.
4. **A box for A, made by B.** The VM holds no Hetzner token. B runs `agentbox create --provider hetzner --owner ada@example.com` in the test repo, and the control box builds the box. The hub lists it with owner A and creator B. A opens a shell from the Mac (`agentbox shell <box> -- git remote get-url origin`, which adopts the box and reaches it over SSH). B's `agentbox attach` from the VM is refused, naming A and `agentbox assign`.
5. **Assign.** `agentbox assign <box>` from the VM makes B the owner, and the VM's device token may attach. The box now commits as B's identity, read over SSH with the key A's adoption pulled. A separate group step opens `agentbox shell` from the VM. It is marked expected-fail: the box's firewall does not admit a computer that has no Hetzner key (see the backlog).
6. **Removal.** A removes B (`DELETE /members/{id}`). The VM's device token gets 401 at once, the VM's `ls` fails, and the box stops with no owner.
7. **A local box beside the control box** ([`plans/local-hub-exception-plan.md`](./plans/local-hub-exception-plan.md)). In a scratch repo with a local bare origin, A runs `agentbox create --provider docker` on the Mac.
   - The Mac's own hub builds it, and the create prints the one line `Built on this Mac: it stops when this Mac sleeps…` with no refusal or warning.
   - `ls` shows a `Control box <host>` section and a `This Mac` section with the box in the second, and no `(inactive)` tag. In `ls --json` the box carries `hub.name: local`.
   - `agentbox git push <box>` reaches the bare origin through the Mac's hub.
   - An in-box `agentbox-ctl cp toHost` to a path outside the workspace raises an approval. `hub approvals list --json` tags it `hub: local`, `answer <id> n` denies it, and no file is written.
   - `destroy` removes the container.
   A vz box is the same path on a vz-capable Mac. It is covered by the plan's sign-off, not here: the `team@hetzner` target bakes no vz base.
8. **Teardown, checked.** The box is destroyed through the hub, the baked snapshot is deleted, `hub destroy --force` runs, the VM is reset (`hub-test-vm.sh reset`), and the tunnel and tarball server stop. Then the Hetzner listing is compared with the one taken at the start. Nothing the run made may be left: the control box server and firewall, the box and its firewall, and the snapshot. Resources someone else created on the shared account during the run are named in the report, not deleted. The scenario's teardown repeats all of this, so a failed run cleans up too.

Cost and time: 15 to 17 minutes for the scenario, plus the CLI build. The deploy and the VM setup take 7 to 9 minutes, the bake about 5, the box create a little over 1, the local docker box 1 to 2 (more when its image must be pulled), and the checked teardown under 1. That pays for the control box (the deploy's default Hetzner type) for about a quarter of an hour, one box and the bake's throwaway server for a few minutes each, and the snapshot until the teardown: a few cents a run.

Covers: TEAM-010..016.

### S13. Everyday box flows through a deployed control box

The flows S2 to S4 check against a local hub, with the client and the hub on different machines ([`deployed-hub.mdx`](../apps/web/content/docs/deployed-hub.mdx)). It runs only on the opt-in `remote@hetzner` target (`pnpm e2e --targets remote@hetzner`). The client is this Mac: a scratch `HOME` under `~/.agentbox-e2e/s13/<run>/` with its own relay port (the e2e port + 30), holding only the Hetzner key (and the E2B key when the real home has one, which the deploy carries to the control box) and a pre-seeded `control-plane.env` whose `GH_TOKEN` is the test VM's GitHub account. The repo is the non-LFS `agentbox-hubtest` (`hub-test-vm.sh testrepo`), whose `agentbox.yaml` serves `/workspace` on port 8080; the client works from a real clone of it, cloned with a one-shot credential helper so the token is never logged or written into the clone. One person, no agent: S11 covers teams, and a plain `create` needs no login.

Why a real deploy and not `hub expose`: the bug this scenario exists for is a URL that names the control box's own loopback (an SSH forward the hub made, `http://127.0.0.1:<port>`). With `hub expose` the hub and the client share one loopback, so such a URL would answer and the check would pass. Every URL is fetched from this Mac and must serve a per-run marker the run wrote into the box, so an unrelated listener on the same port cannot pass either.

1. **Deploy.** As S11: the run's tarball through a Cloudflare quick tunnel, `hub deploy hetzner --package <url>`, `/healthz` reports that version, and `hub target --json` is `remote` and not on this machine. The Hetzner account is listed first.
2. **Bake.** The client's `prepare --provider hetzner` runs on the control box. A snapshot this run made is deleted at the teardown; one that already existed is left alone.
3. **Create.** `create --provider hetzner` from the client's clone is built by the control box: the hub lists it, Hetzner has a server labelled with it, `ls -g --json` on the client tags it with the control box (not `local`), `shell` reaches it (on `agentbox/<box>`), and the client's own hub then lists the adopted copy with `hostedHere: false`.
4. **Web and VNC.** `wait --units web`, then a marker file in `/workspace`, read back through `curl` inside the box (the service itself is up). Then, each fetched from the client: the URL `url <box> --print` gives, `GET /api/v1/boxes/{id}/web` (what the tray and the web UI open), `screen <box> --print`, and `GET /api/v1/boxes/{id}/vnc`. **Expected-fail today:** a hub-owned Hetzner box's web and VNC URLs are the control box's SSH forwards (see the backlog).
5. **Git** (own group). A commit in the box and `agentbox-ctl git push` from the box, through the control box's relay: the branch's head on GitHub is that commit (a failure that mentions a shallow clone names the known limitation in [`remote-hub-backlog.md`](./remote-hub-backlog.md)). `agentbox git pr create` from the client opens the PR on the test repo (closed by the step). A commit made on GitHub on the box branch reaches the box with `agentbox git pull`.
6. **Lifecycle.** `pause`/`unpause`, then `stop`/`start` from the client: the state on the control box follows, the marker survives, and the web service answers inside the box again. Then the client's web URL and the hub's `/web` again (the forward must come back; expected-fail with step 4).
7. **Checkpoint** (own group). `checkpoint create --set-default` from the client with a marker in the box user's home; `checkpoint ls` on the client lists it; a plain `create` from the client starts from it (the marker is there); then that box is destroyed, the default cleared and the checkpoint removed (`checkpoint ls` no longer lists it).
8. **Download** (two groups). `agentbox download <box>` on the client lands a box-made file in the client's clone. In-box `agentbox-ctl download workspace`, approved through `/api/v1/approvals` on the control box, should land in the client's clone too; **expected-fail**: `download.workspace` still runs on the control box with a dead cwd ([`remote-hub-backlog.md`](./remote-hub-backlog.md)).
9. **A public-URL provider** (own group; skipped without `E2B_API_KEY`). `prepare --provider e2b` from the client bakes on the control box (the shared `agentbox-base:<tag>` template, so a matching tag is reused and never deleted), an e2b box from the client serves the marker at both its `url --print` URL and the hub's `/web` URL from the client, and its `destroy` leaves no sandbox of that name on E2B.
10. **Destroy and teardown, checked.** `destroy` from the client: the control box stops listing the box and Hetzner drops its server. The teardown destroys anything of the run's still on the hub, removes the checkpoint, closes the PR and deletes the box branch, deletes the baked snapshot, runs `hub destroy --force`, and stops the tunnel; then the Hetzner listing is compared with the one from step 1, exactly as S11 does. The scenario's teardown repeats this, so a failed run cleans up too.

Cost and time (estimated, not yet run live): 35 to 45 minutes. The deploy 7 to 9, the Hetzner bake about 5, each Hetzner create 1 to 2, pause/unpause and stop/start 2 to 4 each, the checkpoint (a Hetzner snapshot) 3 to 5 and the create from it 2, the E2B bake 1 to 2 when its tag already exists (about 10 when not), the checked teardown under 2. That is the control box for under an hour, two `cx23` boxes and the bake's throwaway server for minutes each, two snapshots until the teardown, and one E2B sandbox for a few minutes: a few cents a run.

Shares its deploy, Hetzner inventory and tarball-tunnel helpers with S11 (`e2e/src/lib/control-box.ts`). Both match their own Hetzner resources by the ids they recorded (the control box's from `deploy.json` right after the deploy, the base snapshot from the bake) and by this target's box names, never by the run id alone. Run `team@hetzner` and `remote@hetzner` in separate invocations: from the same tarball both control boxes bake the same content-addressed base, and one may reuse a snapshot the other's teardown deletes.

Covers: REMOTE-001..009.

### S12. Apple VZ screens (vz targets only)

What a user sees of a vz box's screen, on this Mac and from another device ([`plans/apple-vz-provider-plan.md`](./plans/apple-vz-provider-plan.md) Phase 4). The box is a plain `create` from a local repo: no GitHub, no agent.

- The box payload carries `nativeScreen: true` on `vz-macos` and `vz-omarchy`, and nothing on a headless `vz` box.
- `vz`: `screen --native` is refused, naming the headless box and `agentbox screen`.
- `vz-macos`, `vz-omarchy`: `screen --native` opens the VM window, a second `POST /api/v1/boxes/{id}/display` `show` finds it open, `--native --hide` closes it and the box keeps running. A window takes keyboard focus, so this runs only on a locked screen or after a minute without input (as the tray steps do).
- `screen --screenshot` saves a PNG (signature and size checked, then the AI judge). Skipped while the screen is locked: the window server refuses the capture.
- Web VNC from another device: `GET /boxes/{id}/vnc` from the Mac's LAN address answers a 302 to `/screen/<ticket>/vnc.html`, the page is noVNC under a CSP `sandbox` without `allow-same-origin` and sets no cookie, and the proxied WebSocket starts with an RFB greeting (`RFB 003.889` from macOS Screen Sharing). On `vz-macos` the box's `core/rfb.js` carries the classic-VNC-auth patch.
- A headless Chrome screenshot of that viewer shows the guest's desktop (AI judge). Skipped on `vz-macos` while the screen is locked: Screen Sharing sends a black picture then.

S3 on `vz` and `vz-omarchy` adds one step: after `stop` the box's `lifecycle.log` has a save, and after `start` a restore. A cold boot passes only while the screen is locked, because VZ refuses a restore then and the cold boot is the designed fallback.

Covers: VZ-001..005.

### Dropped from the release run

- **Config plumbing (`CFG-*`) and schema checks (`CTL-003..005`, `CTL-016`)** are pure logic. They move to vitest unit tests, if they aren't already there.
- **`code` / VS Code (`CODE-*`)** needs a GUI editor. Leave it manual.
- **Remote hub / control box**: S11 covers a deployed control box with two people, S13 the everyday box flows run from a client of one. Everything else hub-shaped (`hub update`, `hub expose`, the `docker:hub` flip) stays in [`hub-testing.md`](./hub-testing.md).

## Isolation

The whole run lives in an e2e `HOME` (`~/.agentbox-e2e/home`) on the same machine. A separate `HOME` isolates the registry, secrets, logs, hub token and relay state, but several things are shared regardless. The harness handles each one:

| Shared | Risk | Handling |
|---|---|---|
| `prune` | `prune --provider X` deletes cloud sandboxes "not in this fleet's state". From the e2e `HOME`, **your real boxes look like orphans and get deleted**, and your own prune kills e2e boxes. `prune --all` does the same for docker. | The harness never calls `prune`. Cleanup is `destroy` plus an SDK sweep by the `e2e-<runid>-` prefix. Don't prune by hand during a run. |
| Hub/relay port 8787 | Collides with your hub | `relay.port: 8797` in the e2e `HOME`. |
| tmux default socket (`/tmp/tmux-<uid>/`) | Manager sessions land in your tmux server | `TMUX_TMPDIR=$E2E_HOME/tmux`. |
| Docker daemon, images, `agentbox-claude-config` / `agentbox-codex-config` volumes | Name clashes; e2e boxes write your agent config volumes | Run-id box names. The config volumes are shared on purpose: it's your own login. |
| Portless (80/443, `~/.portless`) | Shared proxy | Portless stays on (S4 checks it). Routes carry the run-id box names. |
| Keychain (Claude OAuth, `gh`) | `gh` would act as you | `GH_TOKEN` set to the test account's token. Reading your Claude login is fine. |
| Cloud accounts | Shared quotas | Only matters near the limits. |
| VZ guests (memory, macOS's two macOS-VM slots, NAT addresses) | e2e boxes and your own vz boxes compete; a third macOS VM fails to start | `vz-macos` runs at most 2 boxes, less your own running macOS VMs (found from the `agentbox-vz` helper processes), and skips when you run two. Stop your own `vz-macos` boxes before the gate. Other apps' macOS VMs (UTM, Parallels) are invisible to the harness. |
| VZ helpers outliving a wiped e2e home | A deleted box dir does not stop its VM | The bootstrap SIGTERMs every `agentbox-vz` helper whose box dir is under the e2e home before wiping it; the sweep stops and deletes leaked vz box dirs by helper pid. |
| VZ downloads (Ubuntu image, Omarchy ISO, the 26 GB macOS IPSW) and built helpers | Re-downloaded every run | `~/.agentbox/vz/{images,ipsw,bin}` survive the wipe (moved aside and back); on `--reuse-bake` so do the bases. An empty cache is seeded from your own `~/.agentbox/vz` with APFS clones (`cp -c`: read only, no extra disk). |
| The Mac's screen and keyboard | A VM window takes focus | S12's window steps wait for a locked screen or a minute without input. |

The e2e `HOME` holds a symlinked `~/.claude` and `~/.claude.json`, a seeded `~/.agentbox/secrets.env` and the agent-login backups (the same vault shape as `hub-test-vm.sh creds`). A guard refuses to start if `$HOME` resolves to your real home.

**Tray under test:**
- Run the unbundled `.build/release/AgentBox` with `HOME=$E2E_HOME`, not `open AgentBox.app`: `open` goes through launchd and drops `HOME`, and the bundle's Get started registers a login item.
- The tray shells `zsh -lc 'agentbox …'`, so the e2e `HOME` gets a `.zprofile` putting the e2e prefix's `bin` first on `PATH`.
- It follows the e2e hub through a remote `HubTarget` (`http://127.0.0.1:8797` plus the e2e token), forced by a launch argument so it never reads your real UserDefaults.
- Two status items are in the menu bar. The driver finds the test one by PID.
- UI driving sends keystrokes to the frontmost app, and a locked screen ends AX. The tray steps run only when the Mac is free (overnight or on request); everything else runs while you work.

## Parallelism

1. **Bake phase.** S1 runs on every target at once. The slowest bake sets the wall-clock time.
2. **Flow phase.** S2–S10 run per target, in parallel where they don't share a box: S2 → S3 chain on one box, S4, S5 and S6 each get their own box, S7 needs its two repos, S8 reads the boxes the others left, S9 holds at most two boxes, S10 one (on its own hub). Docker on the Mac is capped at 2 concurrent boxes.
3. **Sweep.** Destroy by prefix, verify with each provider's SDK, delete the `e2e/<runid>/*` branches on GitHub.

Everything is named `e2e-<runid>-<target>-<scenario>`: boxes, branches, PRs, workspaces. That keeps parallel runs from colliding and makes the sweep a prefix match.

The vz targets add no wall-clock time beyond their bakes: a `vz` bake is about 3 minutes, `vz-omarchy` about 2 (plus a 6 GB ISO once), `vz-macos` about 9 (plus a 26 GB IPSW once).

Expected wall-clock time: about 20–30 minutes for the full matrix. `--reuse-bake` skips S1's bake for re-runs after a fix.

## Report

Each run writes `e2e/runs/<sha>-<runid>/`:

- `summary.json`: target × scenario × step → `pass | fail | skip | expected-fail`, with durations and the covered test-plan IDs.
- `report.html`: a target × scenario grid. Each cell expands to its steps, each failing step to its log excerpt, and each judged step to its evidence (screenshot or screen dump) and the judge's reason.
- Per-target logs: the CLI's `~/.agentbox/logs`, the hub log, and the `pnpm drive` transcripts.
- API snapshots: `GET /api/v1/boxes`, the timeline and `managers`, saved as fixtures for the tray's `HubPayloadTests`.

## Layout

- `e2e/` is a new workspace package (add `'e2e'` to `pnpm-workspace.yaml`), kept out of `pnpm test`.
- `e2e/scenarios/s1-install.ts` … `s10-two-people.ts`: a scenario is an ordered list of `step(name, fn)` plus `edge(name, fn)` entries. A failed step skips the rest of the flow, but the edge cases that don't depend on it still run and the teardown always runs.
- `e2e/lib/`: the e2e `HOME` bootstrap and guard, the tarball install, an `/api/v1` client, `gh` helpers, provider-SDK sweep and leak checks, the tray AX driver, the Playwright helpers, the judge.
- `pnpm e2e --targets docker@mac,e2b --scenarios s2,s3 [--reuse-bake] [--keep] [--no-tray]`.

## Status

All seven phases are built (2026-09-21):

- **Harness** (`e2e/src/lib/`): isolated home + guard, tarball pack/install, runner with step groups and edges, hub/GitHub/provider-sweep helpers, the PTY driver wrapper, the AI judge (`claude -p`, one yes/no verdict per piece of evidence), `summary.json` + `report.html`.
- **Scenarios** (`e2e/src/scenarios/s1…s10`; S9 added 2026-12-02 with the multi-repo work, S10 on 2026-12-04 with multi-user). S10 passed on docker@linux (run inside an AgentBox Hetzner box as a `--worker`, 2026-12-04), and with B's second computer on docker@mac (2026-12-05, about 2.5 minutes, 80 s of it waiting out the first computer's presence window); the second-computer steps have not run on docker@linux yet. S11 passed on `team@hetzner` on 2026-12-05 (about 16.5 minutes), with its VM-terminal step expected-fail, and its teardown left the Hetzner account as it found it. Differences from the design above, found while building: S3 creates its own box instead of chaining off S2, so every scenario runs in parallel; S6 runs on docker, hetzner and remote-docker (the providers the service-agent surface supports); S7 and S8 exercise host-side layers and run once, on docker@mac.
- **Linux + remote-docker**: `docker@linux` ships the harness and the tarball to the Hetzner test VM and runs it there as a `--worker`; `remote-docker` drives the same VM's engine from the Mac as `docker:e2e-linux`.
- **Tray**: the tray's `feat/e2e-testability` branch builds a second bundle (`make e2e-app` → `AgentBoxE2E.app`, own bundle id and process name), adds accessibility identifiers (`agentbox.box.<name>`, …), honours `$HOME` for the setup marker, and decodes golden hub payloads in `HubFixtureTests`. The driver is `e2e/tray-driver` (AX + CGEvent, scoped by PID). The menu's AX tree is readable while closed, so lookups never touch the screen; it is opened for a screenshot only when the user has been idle for a minute.
- **Gate**: `/release-notes` step 0 refuses a stable tag without a green run of the released commit.
- **S13 and `remote@hetzner`** (2026-12-09): built from the report that "Open Web" and VNC on a control box's Hetzner box open the control box's own loopback. Only `--plan` has run (no Hetzner key where it was written); the first live run is still to come. The S11 helpers it shares moved to `e2e/src/lib/control-box.ts` unchanged in behaviour.
- **vz targets** (2026-12-06, Phase 8 of [`plans/apple-vz-provider-plan.md`](./plans/apple-vz-provider-plan.md)): `vz`, `vz-omarchy` and `vz-macos`, S12, the vz step in S3, and `--plan` (prints every target's scenarios and steps with each skip and its reason, runs nothing). Only the skip logic and `--plan` have run; the first live run of the vz gate is still to come.

## Fixes for bugs the suite found

### Vercel: the detached agent start fails on Node 26 (fix/vercel-sdk-detached-start)

Cause: the detached start and `logs` shelled out to the host's `sbx`. `sbx` 3.x bundles undici 7.26, and under Node 26 a userland undici < 7.27 dispatcher makes the built-in `fetch` skip content decoding, so `sbx exec` fails on a compressed 200 ("Sandbox API request failed").

Plan:

1. `packages/sandbox-vercel/src/exec-helper.ts`, a CJS bundle like E2B's `attach-helper.cjs`: connects with the in-process `@vercel/sandbox` SDK, runs one command as `vscode`, streams stdout/stderr, exits with its code. Credentials ride the child env, never argv.
2. `buildVercelAttach` returns the helper argv for `detached` and `logs`. `sbx exec -i` stays only for the interactive PTY.
3. `detectSbx` parses the version and flags anything below major 4 as outdated. The interactive attach refuses an outdated `sbx` only when it runs on Node 26+ (it still works on older Node, so there it warns), naming the resolved binary and its package manager in the update command; `agentbox vercel login` offers to update it, like it offers the install. `installSbx` installs `sandbox@latest`.
4. Raise the `undici` floor to 7.30 so the in-process SDK is safe on Node 26 in the workspace lock as well as in npm installs.
5. Stage the helper in the CLI runtime (`runtime/vercel/exec-helper.cjs`) and the hub standalone.

Done when a `vercel` create with `-i` starts the claude session on Node 26 with `sbx` 3.x on PATH. Unit tests cover the version gate and the attach argv.

### Fix: opencode `-i` launch (`fix/opencode-prompt-launch`)

`agentbox opencode -i "<prompt>"` died on every cloud and silently on docker: the shared launcher passed the prompt as the first positional, which opencode reads as its project directory.

1. **Seed prompt as registry data.** `AgentSyncSpec.seedPromptFlag` names the flag an agent takes its seed turn behind; absent means a leading positional. opencode declares `--prompt`, emitted as `--prompt=<msg>` so a prompt starting with `-` is not parsed as flags; claude, codex and pi stay positional (checked against each CLI's `--help`: `claude [prompt]`, `codex [PROMPT]`, `pi [messages...]`, `opencode [project]` + `--prompt`). `resolveAgentLauncher(kind, spec)` reads it, so a plugin agent can declare one too. `buildPromptArgs` and the hub worker pass the spec.
2. **Docker verifies the session.** The queued docker start runs the cloud path's stay-up probe (`verifyAgentSessionStaysUp`, refactored onto an exec callback), so an agent that exits at launch fails the job instead of reporting `done`. Stay-up only: no pane auth scan, since docker checks the login before create and the scan's markers also match the agent's own output.
3. **Credential push under a credential volume.** `pushCredentialToBox` treats a failed `chown`/`chmod` as success when the file resolves under `BOX_CREDS_DIR` (Daytona's virtiofs refuses both even for root), and its error carries stdout as well as stderr.

Done: `agentbox opencode -i "say hi" --provider daytona` and the same on docker start a session that runs the turn; unit tests cover the launcher per agent.

## Open questions

- **Clean-Mac install test.** A macOS VM (Tart locally, or Daytona's use.computer Macs) would test the tray's first-run wizard and login item on a machine that has never seen AgentBox. Needs a one-hour PoC of each before choosing; not needed for Phases 1–7.
- **Agent rotation.** Running codex and opencode on every cloud every release roughly triples S2's spend. The plan rotates them; revisit if a regression slips through.
