# Testing the hub and the control box

> Part of the AgentBox docs. Start at [CLAUDE.md](../CLAUDE.md). The user-facing guide is
> [`deployed-hub.mdx`](../apps/web/content/docs/deployed-hub.mdx); provider-wide regression
> checks are the `pnpm e2e` scenarios in [`test-plan.md`](./test-plan.md).

Every way to exercise the hub — from a 30-second local flip to a real VPS driven from a virgin
machine. **Start at the top and only go down when the cheaper environment can't prove the thing
you changed.**

## Which environment

| | Setup | Cost | Proves | Can't prove |
|---|---|---|---|---|
| **[1. Your host](#1-your-host--hub-expose)** (`hub expose`) | seconds | free | the whole exposed/control-box code path: deployed profile, password auth, SQLite store, resident worker, `/api/v1`, approvals, web UI | nothing reaches it from a cloud box **unless you add a tunnel** |
| **[2. Inside a box](#2-inside-an-agentbox)** | ~1 min | free | the same, isolated from your real `~/.agentbox` — plus the **VPS image itself** via `docker build` | no real cloud creates from in-box; no Caddy/TLS |
| **[3. A real VPS](#3-a-real-hetzner-vps)** (`hub deploy hetzner`) | ~3 min | ~€4/mo | the deploy itself: cloud-init, compose, Caddy + Let's Encrypt, firewall, npm install, update/destroy | nothing about a *clean* client machine |
| **[4. The clean-PC VM](#4-a-clean-pc--the-hub-test-vm)** | ~2 min (reused) | ~€9/mo | the published CLI from **virgin state** — no laptop config leaking in | slowest loop; shares your cloud accounts |

A useful rule: **1 and 2 test the hub; 3 tests the deploy; 4 tests the user's first run.**

> **Why "both modes" is the whole point.** Since the thin-CLI consolidation
> ([`hub-api-single-path-plan.md`](./hub-api-single-path-plan.md)) the CLI drives
> every box/fleet operation through the hub's `/api/v1` — same client, same routes —
> so a change must be exercised against a **local hub** (no control box) *and* a
> **remote-shaped** hub (`hub expose`, environment 1). The cheapest remote-shaped
> check is almost always `hub expose` on your own machine: it runs the real password
> profile + `AGENTBOX_HUB_API_KEY` path in seconds. Every `/api/v1` route is
> asserted present in the OpenAPI doc by `apps/hub/test/openapi-coverage.test.ts`, so
> a new route can't ship undocumented.

---

## 1. Your host — `hub expose`

The fastest loop, and the one to reach for when changing hub behaviour rather than deploy
mechanics. `agentbox hub expose` flips the hub you already run into the control box — same
process, deployed profile.

```sh
agentbox hub setup --deploy none        # mint credentials, provision nothing
agentbox hub expose --bind 127.0.0.1 --no-autostart
agentbox hub status                     # mode: exposed (control box, worker on)
```

`--bind 127.0.0.1 --no-autostart` is the polite test shape: loopback only, and no launchd/systemd
unit left behind on your own machine.

Undo it — this restores the plain localhost hub and clears the config:

```sh
agentbox hub unexpose -y
agentbox hub start
```

### Making it non-interactive

`hub setup` prompts for an admin email/password. To script it, pre-seed the env file and it
short-circuits:

```sh
mkdir -p ~/.agentbox/control-plane
cat > ~/.agentbox/control-plane/control-plane.env <<EOF
AGENTBOX_RELAY_ADMIN_TOKEN=$(openssl rand -hex 32)
AGENTBOX_HUB_API_KEY=$(openssl rand -hex 32)
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
AGENTBOX_HUB_ADMIN_EMAIL=test@example.com
AGENTBOX_HUB_ADMIN_PASSWORD=$(openssl rand -hex 12)
EOF
chmod 600 ~/.agentbox/control-plane/control-plane.env
```

### Testing the parts that need a real cloud box

Loopback and LAN are unreachable from a Firecracker microVM, so a cloud box will not register.
Add a tunnel and the whole remote-hub story works from your laptop, no VPS:

```sh
agentbox hub expose --tunnel cloudflare      # zero-account, ephemeral hostname
agentbox create --provider e2b               # routes to the hub; box calls home over the tunnel
```

This is the cheap way to exercise registration, approvals, `agentbox-ctl git push` through the
hub, and the queue — the things that only happen when a box can actually reach it.

### Snapshot before, compare after

`hub expose` writes real state on your machine. Capture it first so you can prove the teardown
was clean:

```sh
agentbox hub status; agentbox config get relay.controlPlaneUrl
ls ~/.agentbox/control-plane 2>/dev/null; ls ~/Library/LaunchAgents | grep -i agentbox
```

After `hub unexpose` all four should be back where they started.

### A second PC on the same machine (device enrollment)

`agentbox hub login` needs two "computers". A scratch `$HOME` is enough — it gets its
own machine id, and with its own `relay.port` its relay never fights the real one:

```sh
B=$(mktemp -d); mkdir -p "$B/.agentbox"
printf 'schema: 1\nrelay:\n  port: 8899\n' > "$B/.agentbox/config.yaml"
cp ~/.agentbox/setup-complete.json "$B/.agentbox/"          # skip the first-run wizard
HOME=$B agentbox hub login http://127.0.0.1:8787 --no-browser   # prints XXXX-XXXX
agentbox hub devices approve XXXX-XXXX                       # as the operator (API key + admin token)
TOKEN=$(jq -r .token "$B/.agentbox/control-plane/device.json")
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1/boxes
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/admin/hostreach/poll?wait=0&poller=t"
agentbox hub devices revoke <id>                             # both curls now 401
```

The device is stored in `~/.agentbox/hub/devices.db` on the hub; pending codes are in
memory only, so a hub restart drops them (`hub login` says to re-run).

### Signing in as each person (sign-in links, for agents)

Testing anything with two or more people (invitations, device approvals, profile settings,
removal) needs a browser session per person. An agent driving `agent-browser` must not type
passwords: mint a **one-time sign-in link** on the hub's host and open it. Off by default
(`hub.signInLinks`); the code is `apps/hub/lib/sign-in-links.ts`, the route
`POST /api/v1/members/sign-in-link`.

```sh
# 1. Turn it on where the hub runs (read per request, no restart needed)
agentbox config set hub.signInLinks true --global   # exposed hub (this machine)
agentbox hub update --sign-in-links                 # a real control box (writes its config.yaml)

# 2. A second person: invite through the API as the env admin, register from the link
H=http://127.0.0.1:8787
curl -s -c admin.jar -H 'content-type: application/json' -H "origin: $H" \
  -d '{"email":"test@example.com","password":"<env admin password>"}' $H/api/auth/sign-in/email
curl -s -b admin.jar -H 'content-type: application/json' -H "origin: $H" -H 'sec-fetch-site: same-origin' \
  -d '{"email":"bob@example.com","role":"member"}' $H/api/v1/invitations      # -> {"path":"/invite/<token>"}
curl -s -H 'content-type: application/json' -H "origin: $H" -H 'sec-fetch-site: same-origin' \
  -d '{"token":"<token, url-decoded>","name":"bob","password":"<any>"}' $H/api/v1/invitations/register

# 3. One link per person, on the machine that ran `hub setup` / `hub expose` (it holds the admin token)
A=$(agentbox hub sign-in-link test@example.com --redirect /settings/profile)
B=$(agentbox hub sign-in-link bob@example.com --redirect /settings/profile)

# 4. One isolated browser session per person
agent-browser --session alice open "$A"
agent-browser --session bob open "$B"
agent-browser --session bob get url        # .../settings/profile
agent-browser --session bob eval "fetch('/api/auth/get-session').then(r=>r.json()).then(j=>j.user.email)"
```

Stdout is the bare URL (the expiry note goes to stderr), so `$(...)` works. The link goes only to
the caller: the hub's log records `sign-in link <fingerprint> minted for <email>` and, on use,
`sign-in link used for <fingerprint> for <email>`, never the token, so the log cannot be used to
sign in. `~/.agentbox` is 0700 and `hub.log` 0600 (tightened on every hub start).

What to expect, and what to assert when you change this area:

- A link works once (a second open lands on `/signin?reason=link-invalid`), for 10 minutes
  (`--ttl`, max 60). A `Sec-Purpose: prefetch` request does not spend it.
- A member with TOTP on lands on `/signin/two-factor`: generate the code from the secret the test
  enrolled. A removed member gets `/signin?reason=link-refused`.
- Minting answers `403` to the API key alone, a signed-in owner's cookie and a device token (even
  with the admin token beside it); `404` with the setting off.
- No link outlives a change of the setting or a restart. Every `config set` / `hub update
  --sign-in-links` write stamps `hub.signInLinksSince`, and the hub ends every pending link when
  the stamp changes, so off-then-on kills old links even if the hub never saw the off state. A
  restart (including the one `hub update --rotate-keys` does) deletes them all.
- The setting is read from the GLOBAL config file only: `config set hub.signInLinks true` without
  `--global` is refused, and a project config or `agentbox.yaml` value is ignored with a warning.
- Unlike better-auth's own magic-link plugin, opening a link never touches the member's password
  or passkeys (that plugin deletes them for an `emailVerified: false` user, which every hub member
  is). `apps/hub/test/sign-in-links.test.ts` pins all of the above.

Turn it off again when you are done (`agentbox config set hub.signInLinks false --global`, or
`hub update --no-sign-in-links`): anyone holding the admin credential can become any member while
it is on. Open items: [`hub-sign-in-links-backlog.md`](./hub-sign-in-links-backlog.md).

---

## 2. Inside an agentbox

Same as above but isolated from your real `~/.agentbox`, which makes it the right place for
anything that writes credentials or fights over port 8787.

```sh
agentbox claude --shared-docker-cache --carry-yes    # box with agentbox built and on PATH
```

Then inside the box, the section-1 recipe works as-is. Two box-specific notes:

- The box has no cloud credentials unless you carried them, so hub-driven **creates** will fail;
  registration, approvals and the API surface all still work.
- Build images with `docker build --network=host -t agentbox/box:dev -f apps/cli/runtime/docker/Dockerfile.box apps/cli/runtime/docker`
  rather than `agentbox prepare` (prepare inside a box is untested; boxes created before #396 also
  lack `CAP_SYS_PTRACE`, so their dockerd can't run non-root containers).

### Testing the VPS image itself, without a VPS

A box has docker, so it can build and run the *actual* hub image the deploy ships. This catches
Dockerfile and boot problems in a minute instead of a five-minute deploy:

```sh
docker build --network=host -f apps/hub/Dockerfile -t agentbox-hub .
docker run --rm -p 8787:8787 \
  -e AGENTBOX_HUB_PROFILE=hetzner -e AGENTBOX_HUB_WORKER=on -e AGENTBOX_HUB_WORKER_MOCK=1 \
  -e AGENTBOX_RELAY_ADMIN_TOKEN=t -e BETTER_AUTH_SECRET=$(openssl rand -base64 32) \
  -e AGENTBOX_HUB_ADMIN_EMAIL=a@b.c -e AGENTBOX_HUB_ADMIN_PASSWORD=pw \
  -v "$HOME/.agentbox:/root/.agentbox" agentbox-hub
```

`/healthz` should answer `ok:true` with `profile:"hetzner"`, better-auth should accept the admin
login, and a `docker restart` should preserve `store.db` / `auth.db` / `custody/` on the volume.
Use `-f apps/hub/Dockerfile.package` to test the **npm-install** image the deploy actually uses by
default (pass `--build-arg AGENTBOX_SPEC=<version>`).

---

## 3. A real Hetzner VPS

The only way to test the deploy itself. Needs `agentbox hetzner login`.

```sh
agentbox hub setup --deploy hetzner     # first time: credentials + provision
agentbox hub deploy hetzner             # thereafter: reuses ~/.agentbox/control-plane
```

### Choosing what the VPS runs

By default it installs `@madarco/agentbox` pinned to your CLI's exact version — so the two sides
always match, which is also what makes shared bake fingerprints line up.

```sh
agentbox hub deploy hetzner                          # this CLI's version (default)
agentbox hub deploy hetzner --package nightly        # a different npm spec
agentbox hub deploy hetzner --ref my-branch          # build from source on the VPS
agentbox hub deploy hetzner --repo me/fork           # a fork (implies --ref)
agentbox hub deploy hetzner --domain hub.example.com # your own hostname
```

**`--ref` is how you test unreleased code**, and a CLI you built yourself falls back to it
automatically (a dev version has nothing published to install).

> **A from-source deploy gets swap automatically.** `--ref` builds the monorepo on the VPS, and
> the Next build does not fit in 4 GB with no swap (seen 2026-09-18: the kernel OOM-killed the
> build, compose restarted it, and the box thrashed with `sshd` too starved to answer). The
> control-box cloud-init now makes a `/swapfile` before anything else
> (`docs/cloud-providers.md` §3.5.1). A control box deployed before that change still needs it by
> hand: `fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile`,
> plus an `/etc/fstab` line.

### Lifecycle

```sh
agentbox hub status      # url, live version, channel, drift nudge
agentbox hub update      # move it to a new build in place, keeping its data volume
agentbox hub destroy     # VPS + firewall + this machine's control-plane state
```

`hub update --package <older-version>` is a good deliberate-downgrade test: a build that can't run
with the current config must **fail**, not report success.

### The control box's own engine (`docker:hub`)

A docker box built on your PC stops when the PC sleeps, so setup hands you the VPS's own engine
as the always-on docker: the deploy registers it hub-side as the
remote-docker host `hub`, the PC registers `hub` -> the `agentbox-hub` ssh alias, and a
`box.provider` that was still plain `docker` (or unset) moves to `docker:hub` — which is stored
as the PAIR `box.provider: remote-docker` + `box.remoteDockerHost: hub`, so that is what you
assert on.

`hub expose` is **not** the way to test this. There the hub is this machine, so `ensureHubDockerTarget`
deliberately does nothing and plain local docker stays enabled — the honest test needs a real VPS.

```sh
agentbox config get box.provider                # remote-docker after setup/deploy/update
agentbox config get box.remoteDockerHost        # hub
agentbox remote-docker list                     # hub -> agentbox-hub
ssh agentbox-hub cat /opt/agentbox/hub-data/remote-docker-hosts.json   # hub-side entry
agentbox create -y -n hubsmoke                  # built by the control box
ssh agentbox-hub docker ps                      # the container is on the VPS
agentbox ls -j | jq -r '.[]|select(.name=="hubsmoke")|.cloud.sandboxId'  # hub/agentbox-hubsmoke
```

All three of `hub setup`, `hub deploy` and `hub update` re-assert both halves, and they are
idempotent — so the way to re-test the flip is to undo it and run one of them again:

```sh
agentbox config unset box.provider --global && agentbox config unset box.remoteDockerHost --global
agentbox remote-docker rm hub -y
agentbox hub update
```

`hub destroy` / `hub unexpose` / `hub unset-url` revert it: the alias goes, and both config keys
are cleared if (and only if) they still name the `hub` engine.

### Gotchas specific to the VPS

- **Let's Encrypt rate limits bite on recycled IPs.** An sslip.io hostname is derived from the IP,
  and Hetzner reuses released addresses. Land on one that already had five certs this week and
  HTTPS never comes up on a perfectly healthy hub. Destroy and redeploy for a different address,
  or use `--domain`. The deploy now names this explicitly instead of blaming the upstream port.
- **A failed deploy is not torn down** — the VPS and its firewall keep billing. `agentbox hub
  destroy` clears them; otherwise check the [Hetzner console](https://console.hetzner.cloud) for
  servers labelled `agentbox.role=control-plane`.
- **Deploy logs** are at `~/.agentbox/logs/hub-deploy.log` (`hub-update.log` for updates), and the
  VPS is reachable at `ssh agentbox-hub`. Only `:22` is IP-locked; `:80`/`:443` are open so boxes
  can reach the hub from anywhere.

---

## 4. A clean PC — the hub test VM

An always-on, **clean Ubuntu VPS that plays the role of a user's PC**, so the remote-hub flow can
be tested from a virgin machine — published CLI, real `gh` credentials, no laptop state leaking
in. Driven by [`scripts/hub-test-vm.sh`](../scripts/hub-test-vm.sh).

It is **not** an agentbox box: a bare `cx33` Hetzner VM (nbg1, Ubuntu 24.04) with node 20, docker,
git, gh, tmux and a non-root `dev` user. ~€9/mo — keep it up, it is meant to be reused.

The point is the **vault**: `/home/dev/testkit` holds the credentials (provider keys, the test
account's gh token, agent logins), so `reset` can `rm -rf ~/.agentbox` and re-seed in a second.
Every test therefore starts from a virgin AgentBox state — no registry, no bakes, no hub config.

### Setup (once)

```sh
scripts/hub-test-vm.sh up                 # provision (~2 min)
printf %s '<PAT>' > ~/.agentbox/hub-test-vm/gh-token && chmod 600 $_
scripts/hub-test-vm.sh creds              # vault: provider keys + gh token + agent logins
scripts/hub-test-vm.sh install nightly    # or: install latest | install 0.28.0
scripts/hub-test-vm.sh testrepo           # non-LFS repo, cloned at ~/projects/agentbox-hubtest
```

- The PAT belongs to the **test account** (`madawaldos@gmail.com`), scopes `repo` + `workflow`. It
  is re-applied by every `creds`/`reset`, so `gh` is never manually logged in on the VM.
- `creds` copies only the [provider key allow-list](../packages/sandbox-hetzner/src/control-plane-secrets.ts)
  (`HCLOUD_TOKEN`, `E2B_API_KEY`, …) from your `~/.agentbox/secrets.env`, plus
  `~/.agentbox/*-credentials.json` (the agent logins — `--no-agent-creds` to skip).
- To test **unreleased** code instead of a published tag: `scripts/hub-test-vm.sh deploy` (builds
  this checkout, `npm pack`, installs it).

Other subcommands: `ssh` (shell, or `ssh -- <cmd>`), `run` (long command detached in tmux, from
the test project dir), `log` (tail `~/.agentbox/logs/latest.log`), `info`, `down` (destroys the VM).

```sh
scripts/hub-test-vm.sh run 'agentbox create -y -n smoke'
scripts/hub-test-vm.sh log
scripts/hub-test-vm.sh ssh -- tmux attach -t work   # answer a prompt
```

### Before every test

```sh
scripts/hub-test-vm.sh reset
```

Destroys the VM's boxes by name, deletes the control box it deployed (ids read from its own
`~/.agentbox/control-plane/deploy.json`), wipes `~/.agentbox`, and re-applies the vault.
`--keep-hub` keeps the control box.

> **Never run `agentbox prune --provider <cloud>` on the VM.** It shares your provider accounts,
> and after a reset its `state.json` is empty — prune would see *your laptop's* sandboxes as
> orphans and delete them.

### The matrix

Run everything from `~/projects/agentbox-hubtest` — `hub-test-vm.sh run '<cmd>'` puts you there.
Long commands tee to `~/.agentbox/logs/<cmd>.log`; don't block on them.

#### A. Baseline — the CLI on a clean Linux host

| # | Run | Expect |
|---|---|---|
| A0 | first `agentbox create` after a reset, **with a TTY** | the first-run wizard opens (provider picker → "build the box image now?") — `-y` does not skip it. Answer it, or run through `ssh -- <cmd>` (no TTY) to auto-skip |
| A1 | `agentbox doctor` | docker ok; hetzner + e2b credentials ok; the rest warn ("not baked"/"not configured") |
| A2 | `agentbox create -y -n smoke` | pulls `agentbox/box:dev` from GHCR (no local build), ends `box smoke ready` |
| A3 | `agentbox ls` / `agentbox shell smoke -- git status` | box `running`, on branch `agentbox/smoke` |
| A4 | `agentbox url smoke` then `curl -sI <url>` | the `web` service answers (200/301) |
| A5 | `agentbox shell smoke -- 'touch f && git add -A && git commit -qm t && agentbox-ctl git push'` | pushes with no prompt (an ordinary push is silent); branch on GitHub. Add `--delete <branch>` to exercise the approval path instead |
| A6 | `agentbox destroy smoke -y` | container + volumes gone |

#### B. Baseline — a cloud provider (e2b)

| # | Run | Expect |
|---|---|---|
| B1 | `agentbox prepare --provider e2b` | builds the template from the Dockerfile, writes `~/.agentbox/e2b-prepared.json` (~10 min). `prepare` writes **no** log file — watch with `hub-test-vm.sh ssh -- tmux capture-pane -p -t work` |
| B2 | `agentbox create -y -n cloud --provider e2b --local` | box ready; `--local` forces the PC-side build |
| B3 | `agentbox claude cloud` | Claude starts **logged in** (the vault's `claude-credentials.json` travelled) |
| B4 | `agentbox destroy cloud -y` | sandbox gone from `Sandbox.list()` |

#### C. Remote hub — deploy

| # | Run | Expect |
|---|---|---|
| C1 | `AGENTBOX_HUB_ADMIN_EMAIL=… AGENTBOX_HUB_ADMIN_PASSWORD=… agentbox hub setup --deploy hetzner` | finds the gh token, asks to copy it, provisions the VPS, ends with `https://<ip>.sslip.io` |
| C2 | `curl -sf https://<ip>.sslip.io/healthz` | 200 (a 502 means Caddy is up but the hub container isn't) |
| C3 | `agentbox hub status` / `agentbox hub target` | reachable; version + channel shown; `relay.controlPlaneUrl` set |
| C4 | open `https://<ip>.sslip.io`, sign in | dashboard loads; Settings shows hetzner + e2b **configured** |

Set the admin env vars inline — otherwise the deploy prompts and the run can't be scripted.

#### D. Remote hub — the payoff

| # | Run | Expect |
|---|---|---|
| D1 | `agentbox hub credentials push` then `agentbox hub custody list` | the agent logins are in custody |
| D2 | `agentbox hub project push` | project seed uploaded (untracked + env) |
| D3 | `agentbox create --provider e2b` (no `--local`) | routed to the control box (`cloud.viaHub` default): job enqueued, worker provisions it, `agentbox hub jobs list` shows it done. **Needs a base template the control box can see** — with neither side baked it fails fast with `no E2B base template found` (do B1 first, or bake from the hub's Settings page) |
| D4 | Web UI → **Add project** (clone the test repo on the VPS) → **Create box** | box appears in the dashboard with live status, nothing ran on the VM |
| D5 | `agentbox ls -g` | the web-created box shows as `on hub`; `agentbox attach <box>` adopts it |
| D6 | **stop the VM's relay** (`agentbox relay stop`), then in the box: `agentbox-ctl git push` | push succeeds via the control box's `gh` token, with no prompt. For the approval half, run a destructive push (`agentbox-ctl git push --delete <branch>`) and see it in the web UI and `agentbox hub approvals list` |
| D7 | `agentbox hub boxes list`, then `agentbox stop <box>` / `agentbox destroy <box>` | drive + destroy from the CLI over `/api/v1` (top-level lifecycle commands route through the hub in both modes; the `hub boxes` group is list-only). Names resolve (adopting the box first if unseen); `hub boxes list` shows the ids |

D6 is the whole reason the control box exists: with the laptop (here: the VM's relay) down, the
box still pushes.

#### F. Workspaces on the control box

The store (workspaces, tasks, managers, timeline) lives on the hub that owns the boxes, so with a
control box configured every workspace call goes there and this machine's own rows are forwarded to
it. Run the rows below from the PC side (the laptop, or the test VM) with `agentbox hub target`
reporting `mode: remote`; read the control box's side over `ssh agentbox-hub cat
/opt/agentbox/hub-data/workspaces/*/…` or the web UI's timeline.

| # | Run | Expect |
|---|---|---|
| F1 | `agentbox workspace add .` in the test repo, then `agentbox workspace list` | the workspace is on the VPS (`ssh agentbox-hub cat /opt/agentbox/hub-data/workspaces/*/workspace.json`), with **this machine's** folder under `hosts.<hostname>.root`; nothing new under the PC's own `~/.agentbox/workspaces` |
| F2 | `agentbox tasks add "…"` ×2, `agentbox tasks list` | both tasks listed, from the control box (`tasks.json` on the VPS) |
| F3 | `agentbox claude --provider e2b --tasks T-1` (hub-routed create) | the task shows the box in `agentbox tasks list`; the timeline has `box.created` **and** `box.ready`, both on one lane, with `base` = the branch you were on |
| F4 | `agentbox create -y -n p2smoke --provider docker --tasks T-2` | the box is built on the PC, the task is assigned on the control box, and its `box.created`/`box.ready`/`box.destroyed` rows are forwarded there |
| F5 | in the box: `gh pr create …` (or `agentbox-ctl git push`) | `git.push` / `pr.opened` land on the control box's timeline, not on the PC |
| F6 | stop the control box (`agentbox hub stop`, or block it), then `agentbox create -y -n p2offline` with no `--tasks` | the create still succeeds; the queue-worker log carries one `could not reach the control box` line and no timeline row. With `--tasks` it refuses up front instead |
| F7 | `agentbox tasks add` from **inside** a manager's own claude session | the row on the control box carries `turn` + `prompt` (the PC reads its own transcript and sends `X-AgentBox-Session-Turn`) |
| F8 | `agentbox manager start --agent claude` on the PC | the tmux session is **here** (`tmux ls` shows `agentbox-manager-<id>`), the record is on the VPS (`ssh agentbox-hub cat /opt/agentbox/hub-data/workspaces/*/managers.json`) with `kind: "tmux"` and `host` = this machine, and a `manager.started` row on its timeline |
| F9 | `agentbox manager list` (goes to the control box) | the manager reads `running`, `hostIsHub: false` from the VPS's point of view, and `host` naming the PC. Kill the tmux session and it reads `stopped` within one heartbeat (30 s); stop the PC's hub and it reads `stopped` 30 min after its last detect |
| F10 | `curl -sX POST -H "Authorization: Bearer $AGENTBOX_HUB_API_KEY" -H 'content-type: application/json' -d '{"text":"hello"}' https://<ip>.sslip.io/api/v1/managers/<id>/message` | `409` with `{"code":"manager_unreachable","details":{"host":"<the PC>"}}` — the control box holds the record, not the session |
| F11 | `agentbox manager message <id> "hello"` on the PC | the text is typed into the tmux pane here (`pnpm drive` to watch it), and the `manager.message` row lands on the VPS |
| F12 | `agentbox manager stop <id>` then `manager forget <id> -y` | the session is killed here, the record on the VPS reads `stopped` and then disappears |
| F13 | `agentbox manager start` on the VPS itself (`agentbox --url https://… manager start`) | refused `409 wrong_host` — a control box never runs a manager |
| F14 | stop the PC's relay, then in an e2b box `agentbox-ctl git push` | the `git.push` row lands on the control box with `+N −M`, measured inside the box — nothing ran on the PC. A repeated push adds a second row unless the box LEASES (`AGENTBOX_GIT_LEASE=1`, i.e. an `app`-mode hub): only that path reports a row keyed on the pushed commit. A default `gh`-mode control box does not lease — backlog item 14 |
| F15 | `agentbox git push <box>` for a box the control box built (no checkout on the PC) | same row with `+N −M`: the host half is skipped because the hub holds no folder for that repo |
| F16 | open the control box's timeline for a workspace whose projects are repos only | `github` reads `ok` (not `unavailable`) and an existing PR is labelled; `ssh agentbox-hub` shows no `gh` process with a cwd in a job clone |
| F17 | a docker create from a manager session | the manager's row on the control box lists the create's job id (`boxJobIds`), and the `box.created` row lands there stamped with that manager and its turn. The job id is NOT yet promoted to the box id — the control box has no record of a PC-local job (backlog item 13) |

Rows **F4** and **F17** need a box built on the PC while a control box is configured: a docker (or
vz) create does that, owned by the PC's hub and listed under `This Mac` in `agentbox ls`
(docs/plans/local-hub-exception-plan.md).

The cheap loop for all of these is `agentbox hub expose` (§1) with a second `~/.agentbox` playing
the PC; the gate for merging is the same matrix against a real deployed hub (§3).

#### E. Teardown

```sh
scripts/hub-test-vm.sh reset       # boxes + control box + ~/.agentbox
```

Then check the Hetzner console for leftovers.

### First pass — 2026-07-26

Run on `0.28.0-nightly.202607260716` (npm `nightly`), from a virgin `~/.agentbox`.

- **Passed:** A0–A6 · B1 · C1–C3 · D1–D3, D5–D6 (including **push with the VM's own relay
  stopped** — the payoff) · `reset` back to virgin.
- **Not run:** B2–B4, C4 (browser sign-in), D4 (web-UI create), D7 `agentbox destroy`.
- **Found:** a hub create fails fast when neither side has a base bake (D3) — bake first;
  `agentbox url` can't open a browser on Linux (known gap).

### §F pass — 2026-09-18

Run from a Mac (the PC) against a real Hetzner control box built from source at
`wip/remote-hub-p2-4`, with the test repo `agentbox-hubtest` (non-LFS).

- **Passed:** F1–F13, F15, F16 · F14 and F17 on their asserted substance (see the rows).
- **Not run:** F9's "stop the PC's hub → stopped 30 min after its last detect" (a 30-minute wait).
- **Found and fixed on the branch:** the forwarded-event route refused `actor: human` — a **stale
  image**, not stale source: the VPS checkout was already at the fix while the running container
  predated it, so re-run `hub update` and check `docker image inspect hub-app --format '{{.Created}}'`
  before believing a symptom. A local hub spawned by a create inherited the DEPLOYED box's
  `hetzner` profile and API key from `control-plane.env` and then rejected this machine's own token.
  A stale local workspace record shadowed the control box's on the create-row join, so `box.created`
  was posted under an id the control box has never heard of.
- **Found, filed:** backlog items 13 (a manager's `boxJobIds` never promote to `boxIds` across the
  host split) and 14 (a relay-executed push row carries no dedupe key).

---

## Gotchas that bite in every environment

- **The hub is a daemon — rebuild AND restart it.** A running hub keeps serving stale code after
  you edit `apps/hub/**` or anything it imports (`@agentbox/relay`, `@agentbox/sandbox-docker`, …).
  The staged bundle the CLI spawns is refreshed by `build:standalone`, **not** by a plain CLI
  build, so:
  ```sh
  pnpm --filter @agentbox/hub build:standalone
  pnpm --filter @madarco/agentbox stage
  agentbox hub restart
  ```
  Symptom when you forget: a change that is definitely in the source doesn't show up — e.g.
  `hub status` missing a field the running hub never learned to report.
- **Every provider "unverified"? Check the hub child's env, not the bakes.** Hub-side base
  freshness (`/settings/system`, `/settings`) and custody bake adoption both hash the staged `runtime/`
  tree, which the hub bundle can't find on its own — `spawnHub` passes `AGENTBOX_RUNTIME_ROOT`
  (and `AGENTBOX_DOCKER_CONTEXT`) for it. If every cloud provider reads "baked · unverified"
  (`baseStatus: unknown`), or a control box re-bakes something custody already holds, confirm
  with `ps eww <hub pid> | tr ' ' '\n' | grep AGENTBOX_RUNTIME_ROOT`. A dev tree masks this by
  falling back to the monorepo sources; an npm install has no such fallback.
- **Nothing run on a deployed control box may stop or replace its hub.** Its CLI children (a box's
  checkpoint RPC, the worker, `docker exec`) carry `AGENTBOX_HUB_WORKER=on` without
  `AGENTBOX_HUB_EXPOSED`; `ensureHub`/`ensureRelay` then only reuse the running hub and
  `stopHub`/`stopRelay` refuse (`packages/sandbox-core/src/deployed-hub.ts`), and `resolveHubTarget`
  answers loopback + the inherited `AGENTBOX_HUB_API_KEY`. If `/api/v1/health` on a control box
  ever says `profile: localhost`, a child replaced the hub: find which call bypassed those.
- **Use a non-LFS repo** for anything the hub clones; the `agentbox-test-repo*` repos have git-LFS
  objects that break the control box's clone.
- **You can fake the control box for the PC-side paths.** The mirror and hub-routed bakes only
  need something that speaks `GET /api/v1/providers`, `POST /api/v1/providers/:id/prepare`,
  `GET /api/v1/jobs/:id(/logs)` and `GET|PUT /admin/custody/prepared/<p>.json`. A ~60-line stub on
  a spare port plus `relay.controlPlaneUrl` + a `~/.agentbox/control-plane/control-plane.env`
  holding `AGENTBOX_HUB_API_KEY` / `AGENTBOX_RELAY_ADMIN_TOKEN` exercises routing, the job SSE
  stream, custody adoption and the whole `agentbox.localhost` mirror without a VPS. Note the PC
  hub reads that env **file** (it is spawned without those vars), and remember to
  `config unset relay.controlPlaneUrl --global` afterwards.
- **`hub setup` needs a TTY** for the "copy this token?" confirm.
- **A cancelled login prompt now aborts the deploy**, it no longer warns and continues. A hub
  with no `BETTER_AUTH_SECRET` enters `locked` mode and answers 503 to everything (including
  the Bearer API key), so pre-seed the env file above for any scripted run.
- **A nightly CLI pairs with a nightly deploy.** The default (npm, pinned to your CLI's version)
  gets this right; only `--ref`/`--package` can put the two sides out of step.
- **Cloud accounts are shared** between your laptop, boxes and any test VM. Identify a control box
  by the ids in the relevant `deploy.json`, not by the `agentbox.role=control-plane` label — every
  control box wears it.
