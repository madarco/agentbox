# Run boxes from a deployed hub

Deploy the hub to an always-on VPS so cloud boxes keep working — and you can spawn and manage them from a browser — with your laptop off

The [hub](hub.md) normally runs on your laptop. Deploy that same hub to an always-on VPS and it becomes a **control box**: a small server that holds the shared state your boxes need (registry, approvals, git credentials, agent logins, SSH keys) and can **create and run cloud boxes itself**. Cloud boxes keep pushing and opening PRs with your laptop off, and you can spawn new ones from the web UI on your phone.

> **Experimental**
>
> The deployed hub / control box is under active development. Its commands live under `agentbox hub`
> (setup/deploy/boxes/approvals/credentials/custody/…), self-documented via `agentbox hub --help`;
> expect rough edges.

It's the same `@agentbox/relay` core you already run locally — the relay daemon, the web UI, and a resident create worker — deployed to a **Hetzner VPS** on **SQLite** (no database to manage), reachable over HTTPS. The control box takes over the _centralized_ concerns so a sleeping laptop no longer stops your cloud boxes; it is **not** a proxy for your boxes' traffic (more on that below).

> **Cloud boxes only**
>
> Only **cloud** boxes (e2b, daytona, hetzner, vercel) get the laptop-off guarantee. A local
>   **docker** box bind-mounts your host `.git`, so it's simply offline when the laptop is — it stays
>   on your laptop relay and is never sent to the control box.
>
> With a control box configured, `docker` (and `vz` on a Mac) still work: the box is built by this
> machine's own hub, which owns it, and `agentbox ls` lists it under `This Mac` next to the control
> box's boxes. Every box command (`git`, `stop`, `start`, `destroy`, approvals) reaches the hub that
> owns the box. Docker is offered in the provider pickers, `doctor` and the hub's provider list
> whenever a docker engine is installed. The menu-bar app lists this Mac's docker boxes and VMs beside
> the control box's boxes, and its Create Box panel offers Docker, Ubuntu, macOS and Omarchy under
> **Local**. A box created there is built by this Mac's hub, from the folder on this Mac that has the
> project's repo (add it with **Add Project** first). The control box itself never lists the VM
> providers. A create built here
> prints one line:
>
> ```
> Built on this Mac: it stops when this Mac sleeps or shuts down, and the control box does not run it.
> ```
>
> For a docker box the control box keeps running, share a real docker engine with it
> (`agentbox remote-docker share <host>`) so it builds there. (`agentbox hub expose`, where the
> control box IS this machine, prints no such line.)

## Two ways to get one

A control box is a _role_, not necessarily a separate machine:

|                          | **Deploy a VPS** (`hub deploy hetzner`) | **Expose a machine you own** (`hub expose`) |
| ------------------------ | --------------------------------------- | ------------------------------------------- |
| Runs on                  | a Hetzner VPS AgentBox provisions       | your Mac mini / NAS / desktop / spare box   |
| Costs                    | ~€4/mo                                  | nothing                                     |
| HTTPS                    | automatic (Let's Encrypt + sslip.io)    | via a tunnel, or your own proxy             |
| Reachable by cloud boxes | always                                  | needs a tunnel unless they're on your LAN   |
| Best when                | you have no always-on machine           | you already have one that's always on       |

Both end up as the same hub with the same commands — `hub status`, `hub update`, `hub destroy` work either way. Deploying a VPS is covered next; [exposing your own machine](#use-a-machine-you-already-own) is further down.

## Deploy the control box

One-time setup picks up the GitHub token you already have and provisions the VPS. You need [`agentbox hetzner login`](hetzner.md) first, and a working `gh auth login` (or any git credential helper) so there's a token to reuse.

```bash
agentbox hub setup                 # reuse your gh token, then deploy (pick Hetzner)
```

It shows which token it found, which account it belongs to, and what it can do, then asks before copying it. **Nothing has to be installed or approved on GitHub** — which is the point: it works on repos you only collaborate on, and in orgs where you can't install an App.

Already set up from a previous run? Deploy (or redeploy) the control box directly:

```bash
agentbox hub deploy hetzner        # reuses ~/.agentbox/control-plane creds
```

### Location and size

After you pick Hetzner or DigitalOcean, `hub setup` asks **where** the control box runs and **how big** it is, from the same lists the create pickers use, with the defaults preselected (Hetzner `cx23` in `nbg1`, DigitalOcean `s-2vcpu-4gb` in `nyc3`). Pick **Custom...** to type any server type or size slug. Flags skip the prompts, and `-y` takes the defaults:

```bash
agentbox hub setup --deploy hetzner --location hel1 --size cx33
agentbox hub setup --deploy digitalocean -y            # s-2vcpu-4gb in nyc3, no prompts
agentbox hub deploy hetzner --location ash --size cpx31
agentbox hub deploy digitalocean --location fra1 --size s-4vcpu-8gb
```

Both values are the cloud's own names: a Hetzner location (`nbg1`, `fsn1`, `hel1`, `ash`, `hil`, `sin`) and server type, or a DigitalOcean region and size slug. Hetzner's `cx` types exist only in the EU locations, so the Hetzner size follows the location: the default is `cpx21` in `ash`/`hil` and `cpx22` in `sin`, and the prompt offers that line there. A size the location doesn't offer gets a warning. The defaults are also the floor: the control box runs the hub and Docker, so setup and deploy **warn** on a size smaller than 2 vCPU / 4 GB (a DigitalOcean slug says its shape; on Hetzner, the known smaller types) and on Hetzner's Arm `cax` types, since the hub is deployed for amd64, but do not refuse. With `--deploy hetzner|digitalocean`, setup checks the cloud token before it asks anything; when you pick the cloud in the prompt, it checks right after, before the location and size questions. Locations are case-insensitive (`--location ASH` is `ash`). The chosen location and size are recorded in `~/.agentbox/control-plane/deploy.json`.

This provisions a small VPS, installs the hub over Docker + Caddy, and serves it at **`https://<ip>.sslip.io`** with an automatic Let's Encrypt certificate — no DNS to configure. A persistent volume holds the hub's state (SQLite store, logins, custody, box SSH keys), so the hub and its create queue **survive a VPS reboot**. The deploy also records **your laptop's egress IP** (so a hetzner box the control box creates still allows direct SSH from you), points your CLI at it (`relay.controlPlaneUrl`), and prompts for a web-UI admin email + password. Once the hub is up, setup also **enrolls your laptop as a device** on it, approving the enrollment itself with the keys it just minted, so the hub can reach your laptop like any other computer (the Skills page compares the library with it, `cp` and host tools reach it). `hub update` re-checks this: a laptop already enrolled is left alone, and one you revoked stays revoked (run `agentbox hub login` to enroll it again).

> **Prefer DigitalOcean? Same deploy, different cloud**
>
> `agentbox hub deploy digitalocean` provisions a **DigitalOcean Droplet** instead of a Hetzner VPS — the hub, Docker + Caddy stack, `<ip>.sslip.io` HTTPS, firewall (`:22` locked to your egress, `:80`/`:443` open), persistent state, and every `hub status`/`update`/`destroy` command are identical. Run [`agentbox digitalocean login`](digitalocean.md) first, then pick **DigitalOcean** in the `hub setup` deploy prompt or deploy directly. Override the placement with `--location <slug>` (default `nyc3`; `--region` still works as an alias) and `--size <slug>` (default `s-2vcpu-4gb`); `--ref`/`--repo`/`--package`/`--domain` work the same as Hetzner. A failed Droplet and its firewall keep billing — `agentbox hub destroy` clears them.

When it finishes, open `https://<ip>.sslip.io`, sign in with those credentials, and you'll see the dashboard.

> **The admin login is required**
>
> The email + password prompt is not optional: skipping it leaves the hub with no signing secret,
> and a hub that can't authenticate anyone **refuses every request with 503** rather than serving
> itself open. `hub setup`, `hub deploy` and `hub expose` all stop if you cancel it. To script a
> deploy, pre-seed `AGENTBOX_HUB_ADMIN_EMAIL`, `AGENTBOX_HUB_ADMIN_PASSWORD` and
> `BETTER_AUTH_SECRET` in `~/.agentbox/control-plane/control-plane.env` and the prompt is skipped.
> There is **no signup page**: the seeded admin is the first account, everyone else joins through an
> invitation (below), and changing the env vars later does not rotate the admin's password.

### The organization and its owner

A deployed hub has one **organization**, named "Default", with one **team**. The seeded admin is
its **owner**. A hub that already had accounts before this arrived keeps them when it upgrades:
the accounts, their passwords and their signed-in browsers stay as they were, and every account
that was there becomes an owner of the organization. Renaming the organization survives updates,
and a restart never changes who belongs to it, except that the seeded admin is made an owner again
if it no longer is a member.

Each account has a role in the organization. An **owner** does everything, including members and
enrolled computers. An **admin** also changes projects and settings, the on-limit policy, and
anyone's subscriptions. A **member** creates boxes and works on every box of the organization:
starts, stops, pauses and destroys it, pushes from it, restarts its services, opens VNC, takes
checkpoints and backups, reassigns it, moves it between its owner's subscriptions and answers its
approvals. Members keep their own subscriptions (see [Each person's logins](#each-persons-logins));
projects and settings stay closed to them. The pages hide or switch off the controls a role cannot
use and say which role they need.
A role change or a removal applies to that person's next request. The API key acts as an owner and
an enrolled computer with its owner's role; see [Roles](api.md#roles) for the full table.

The hub's sign-in also supports **two-factor sign-in** with an authenticator app (with one-time
backup codes) and **passkeys**. Once an account has an authenticator app, its password alone no
longer signs it in, on any of the hub's sign-in paths. Passkeys need the hub on https: a Vercel hub
always is, and a VPS hub offers them only when `BETTER_AUTH_URL` is an `https://` address. To turn
them on for a control box, add its address to `~/.agentbox/control-plane/control-plane.env` and
run `agentbox hub update`:

```sh
BETTER_AUTH_URL=https://<ip>.sslip.io
```

On plain http the passkey endpoints answer 404. A passkey must verify you (a PIN or a biometric)
each time it is used: a security key with no PIN set cannot be added or used.

### Members, teams and invitations

For a walkthrough from the first invitation to removing someone, see
[Work as a team on one hub](teams.md).

Owners and admins add people from **Team > Members** (or **Team > Invitations**): enter an email,
pick a role and a team, and choose how long the link works (1, 7 or 30 days). The hub sends no
email, so it shows you a link to copy and send yourself. The person opens it, picks a name and a
password, and is signed in. Someone who already has an account enters its password instead. The
link is shown only once (the hub keeps a hash of it); if it is lost, **New link** makes another and
the old one stops working. A link works once, and **Revoke** stops it at once.

| Role   | Can                                                                                                                               |
| ------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Owner  | Everything, including roles, the two-step requirement and everyone's devices.                                                     |
| Admin  | Every write on projects and settings, anyone's subscriptions; invite and remove admins and members.                               |
| Member | Create and work on every box, reassign it, answer approvals; keep their own subscriptions; read the rest; enroll their computers. |

Only an owner changes roles, and an admin cannot invite or make owners. The organization always
keeps an owner: the last one cannot be removed, demoted, or leave. Changing someone's role changes
what their computers may do from the next request on. Demoting someone also cancels the pending
invitations they made that their role no longer allows, and an admin never sees the link of an
owner invitation.

#### Removing someone

**Remove** on the Members page first lists everything the removal will do, and nothing runs until
you confirm. Then it runs as a job, in this order:

1. **Access.** Every computer they enrolled is revoked (its next request is refused and its open
   streams close). Then they are signed out of every browser and their pending invitations are
   cancelled (the ones they sent and the ones sent to them). Their account is **deactivated**, never
   deleted, so their history, transcripts, activity and commits keep their name. This step has
   finished before the Remove button answers.
2. **Subscriptions.** Every subscription they own is deleted from the hub: the stored login or key,
   custody copies, and their choice of account for new boxes. This happens before any box is
   touched, so no box can refresh their login back in. Deleting it on the hub does not sign it out
   at the provider: the login itself stays valid until they sign out there or it expires.
3. **Logins in boxes.** Every box running on one of those subscriptions loses that login, and its
   agent session is ended. A stopped cloud box keeps the login on its disk for now. The hub deletes
   it before that box runs its agent again, whether it is started from the hub, attached to, or
   resumes on its own. **Retry** with "start stopped cloud boxes" deletes it at once.
   An agent that borrowed one of their logins (`--model-auth`, such as openclaw on a Codex login)
   has imported it into its own store, which the hub can neither undo nor replace. That agent is
   stopped and the box never runs it again: it is stopped on every start and resume through the
   hub, and attaching is refused. A reassign does not lift this. Destroy the box and create a new
   one. (A box restarted outside the hub, by a reboot of its machine, runs it until the hub next
   starts or attaches to it.)
4. **GitHub.** Their GitHub App link is removed from the hub, and so is every git account they
   added. GitHub keeps their authorization of the App until it expires or they revoke it under
   **Settings > Applications**: revoking it needs the App's client secret, which the hub does not
   hold. A git account added before accounts recorded who added them is listed, not deleted.
5. **Boxes and managers.** Theirs are stopped and left with no owner, never destroyed. The job lists
   them: reassign each one to someone, or destroy it. On Hetzner and E2B, where a stop is a pause,
   the job says so and `agentbox ls` shows the box as `paused`. A box that ran on one of their
   deleted subscriptions shows `none` as its subscription until it is reassigned. Pending approvals of those boxes stay, and any
   member can answer them. Their open tasks are listed too: nothing runs them until someone takes
   them.

A box the hub cannot reach is marked to retry. The job says which one, and the hub retries it every
10 minutes and when it restarts. The Members page lists unfinished removals under **Removing**.

Removing an owner or an admin ends **waiting for the key rotation**. The shared hub keys (the API
key and the admin token) live in the `control-plane.env` of whoever set the hub up or deployed it,
which is an owner's or an admin's job, so a removed owner or admin who copied them is locked out
only when they change. No route hands the keys out, and a member's computers hold only their own
device tokens (revoked in step 1), so a member's removal ends without waiting; its note names the
command, in case you gave them `~/.agentbox/control-plane` yourself. Run `agentbox hub update --rotate-keys` on the computer that deployed the hub,
then click **The keys are rotated**. The hub refuses that while it still runs with the old keys.

Leaving runs the same job for yourself; an owner confirms the rotation. A removed person comes back
only through a new invitation, which starts them with no computers, subscriptions or links.

**Teams** group members. For now a team is a label: everyone in the organization sees every box.
The default team cannot be deleted.

### Sign-in links for testing

Testing a hub with several people (invitations, device approvals, profile settings) needs a
browser signed in as each of them. An automated tester, such as a coding agent driving a browser,
should not type passwords, so the hub's owner can mint a **one-time sign-in link** for any member
instead. It is a testing aid and is off by default.

Turn it on where the hub runs:

```bash
agentbox hub update --sign-in-links          # a control box (--no-sign-in-links turns it off)
agentbox config set hub.signInLinks true --global   # a hub you exposed on this machine
```

`hub deploy hetzner|digitalocean` take the same flags. Then, on the computer that deployed the hub:

```bash
agentbox hub sign-in-link alice@example.com --redirect /settings/profile
```

It prints a link. Opening it signs Alice in and lands on that page. The link goes only to you: the
hub's log names the member and a short fingerprint of the link, never the link itself. The rules:

- A link works once, for 10 minutes by default (`--ttl`, at most 60).
- No link outlives a change of the setting or a hub restart. Turning the setting off refuses every
  link at once, and turning it off and on again (with `config set` or `hub update`) ends every link
  minted before. Rotating the hub's keys restarts it, so it ends them too.
- The setting is read from the hub machine's global config only. A project config or
  `agentbox.yaml` cannot turn it on.
- It signs in an existing member only. It never creates an account, and a removed person gets
  nothing.
- It stands in for the password only. A member with two-step sign-in on is sent to the code page,
  and a passkey-only member of an organization that requires two steps is refused, as with a
  password.
- Only the hub's admin credential mints: the API key together with the admin token, which only the
  computer that deployed or exposed the hub holds. A signed-in owner in the browser and an enrolled
  computer's device token are both refused.
- A link opened in a browser creates a session like any other sign-in, listed with its address and
  browser, and the hub logs each use.

**The risk:** anyone who holds the admin credential can become any member. Leave the setting off on
a hub real people use. A vercel hub never offers links.

### Who a box belongs to

On a hub with accounts every box has an **owner**: the person whose box it is. A box you create
is yours. You can create one for another member instead, with `agentbox create --owner <user-id|email>`
(the agent commands take `--owner` too) or `ownerUserId` / `ownerEmail` on [`POST /boxes`](api.md#creating-a-box). The hub refuses a user who is not
a member of the organization. Whoever asked is recorded beside the owner as the box's creator. A
box a manager session asks for belongs to that manager's owner, and a clone belongs to its
source's owner.

The box page, `agentbox ls` (an OWNER column) and the API show the owner and the creator.
Re-registering a box (a start, a resume, a hub restart) never changes its owner. Manager sessions
and create jobs have an owner too.

**Only the owner attaches.** `agentbox attach`, `shell`, `open` and `code`, and the agent commands'
`attach` and `start`, ask the hub first. Anyone else is told whose box it is:

```text
box api-fix is assigned to Ada; run `agentbox assign api-fix` to take it
```

A box with no owner can be attached by anyone. To work in someone's box, **reassign** it to
yourself: `agentbox assign <box>` (or `--to <user-id>` for someone else), or **Assign** in the box's
menu on the web. Any member may reassign any box. The hub records who did it in the activity log
(`box.assigned`), and it detaches whoever was attached, so two people never type into one session.
Nobody attaches while a reassign is running. After a reassign, the box's file copies and host
requests go to the new owner's computers, never the previous owner's.

> The attach rule keeps teammates from stepping on each other. It is not a security boundary.
> Members share the hub's keys and, on cloud providers, the provider's own key, and a CLI older than
> this release attaches without asking. Treat everyone in the organization as trusted.

**Approvals** go to the box's owner first: their own are listed first, and every approval names
its box's owner. Any member may answer any approval, and the activity log records who did
(`approval.answered`).

A box also gets the team skills plus its owner's own
[library skills](skills.md#your-skills-and-the-team-library), and every agent session it records
in the hub's history names its owner (a computer's own sessions name the computer's owner;
everyone in the organization still reads every session). A reassign makes the box pull its new
owner's skills and drop the previous owner's.

**In the web UI**, the box lists on the dashboard and on a project page switch between **Mine** (your
boxes) and **Team** (everyone's, with an Owner column); the browser remembers your choice. A box's
page names its owner and who created it, says who attaches, and offers **Assign** to anyone who may
take it. Its terminal and editor buttons say whose box it is until you reassign it. **New box** has a
**Run for** field to create the box for another member. The Approvals page lists your boxes' first,
then **Waiting on teammates**, each marked with whose box it is.

A box's page has a **Running as** card: whose box it is, the subscription each agent runs on, the
owner's git identity and the GitHub account its PRs open as. The git identity is the one a box of
theirs gets when someone else creates it, or it is created from the web; a box the owner creates from
their own PC commits as that PC's git config (see [Who the box commits as](#who-the-box-commits-as)). The owner's name opens their
**member page** (also reached from **Team > Members**): what a box started as them gets (their
subscriptions, as far as you may list them, their own skills next to the team's, past sessions, commit
identity and GitHub link), their boxes, their recorded sessions and their tasks. **New task** there
puts a task on that person's list (any member may), and **Move** puts one on someone else's (admins).
**Start a box as** opens **New box** with **Run for** already on them.

Your own pages sit under **My profile** in the sidebar: Overview (your member page), Account (name,
password, GitHub link, commit identity), Subscriptions, Skills, Files, Devices and Security. Settings
keeps the hub-wide General and System pages. On the Subscriptions page your own come first; an admin
also sees everyone else's, under each person's name. The Skills page marks each skill **yours**, a
teammate's or **team**, and offers **Ask for team** (its owner) or **Move to team** and **Decline**
(admins). A hub without users keeps its single Settings group.

A box commits, pushes and opens PRs as its owner (see
[GitHub for a team](#github-for-a-team-the-github-app) and
[Who the box commits as](#who-the-box-commits-as)); a reassign rewrites its git identity to the new
owner's.

A box also runs on its owner's subscription (see [Each person's logins](#each-persons-logins)). When a hub that already had accounts upgrades, it gives every box, job and
manager it holds from before owners to its first owner (the seeded admin) once. A local hub has no
accounts, so its boxes have no owner.

Each person manages their own sign-in under **You > Security** (authenticator app, backup codes,
passkeys) and their name and password under **You > My profile**. Turning the authenticator app
off, making new backup codes or adding a passkey asks for the password (and a current code when the
authenticator app is on). Changing the password signs out every other session and forgets every
browser that was trusted to skip the code.

An owner can **require two-step sign-in** for everyone from **Team > Organization**, once they
have it themselves. Members without an authenticator app or a passkey are then sent to Security
and can read but not change anything until they set one up (the hub refuses their writes on every
route, the API included); nobody is signed out. Someone whose only
second step is a passkey must then sign in with it, not with the password: turning the requirement
on signs them out everywhere, so they do. A local hub has
no accounts and shows none of these pages.

The deploy also mints a headless **API key** (`AGENTBOX_HUB_API_KEY`) and records it alongside the other deploy secrets in `~/.agentbox/control-plane/control-plane.env` (mode `0600`). It's the `Authorization: Bearer` credential for the hub's public [REST API](api.md) on the control box — so scripts and the menu-bar app can call `/api/v1` on the deployed hub without a browser login. It gates only `/api/v1`, never the web UI (that still needs your admin password).

### Which build the control box runs

The VPS installs **`@madarco/agentbox` from npm, pinned to your CLI's exact version**, and runs the hub that package already ships — the same one `agentbox hub` starts on your laptop. So the control box and the machine that deployed it always run the identical published build, and there's nothing to keep in sync.

That matters beyond deploy speed: a shared **base-image bake record** is only adopted when the two sides compute the same build fingerprint, and pinning the version makes them match by construction (see the snapshot note below).

`agentbox hub status` shows what a control box is running:

```bash
agentbox hub status
# hub: remote (reachable)
#   url:    https://<ip>.sslip.io
#   build:  @madarco/agentbox@0.28.0 (npm)
```

To deploy **unreleased** code instead — a feature branch you want to verify live — pass `--ref`, and the VPS clones and builds the monorepo the way it used to:

```bash
agentbox hub deploy hetzner --ref my-feature-branch     # build from source
agentbox hub deploy hetzner --repo me/agentbox-fork     # a fork (implies --ref)
agentbox hub deploy hetzner --package nightly           # a different npm spec
```

A CLI you built yourself from the monorepo has no published version to install, so it falls back to building `nightly` automatically.

A source build packs the CLI it just built and installs that package with npm, the same way the default deploy installs the published one, so `--ref` and `--package` run the hub from the same kind of install. Like the published package, it takes the newest dependency versions the CLI's ranges allow at build time, not the versions in the ref's lockfile. The image build stops, naming the module, if the hub could not load one of its dependencies there. The control box's data directory and its `.env` stay out of the image: the build never copies them, even though they live inside the clone on the VPS.

> **Building from source pins you to that ref**
>
> The deploy is a two-sided contract: with `--ref`, the VPS builds `apps/hub` from the cloned ref
> while your CLI generates the Caddy config and `.env` that wrap it, and they only line up when both
> come from the same code. Pin an **older** ref and the deploy stops before building, with an error
> naming `--ref`. The default (npm) has no such failure mode — the version is the contract.

### How the control box reaches GitHub

`gh` is required for the remote hub: the control box leases the push tokens its boxes use through it, so `agentbox hub setup` stops with an install hint if `gh` isn't on your PATH. It holds **your own GitHub token** (found via `gh auth login`, or your git credential helper) and does the git work itself.

The box runs `git push`, the hub pulls the branch out of it as a git bundle, and the hub does the real push with its own token — the same path your laptop already uses for cloud boxes. A credential never enters the box or any snapshot of it.

> **Which token the hub holds**
>
> The hub holds a normal user token, so it can reach every repo you can, though it never leaves the
> server. Prefer a **fine-grained** token limited to the repos you'll actually use; `hub setup`
> warns if the one it finds carries scopes like `admin:org` or `delete_repo`. Revoke it any time at
> [github.com/settings/tokens](https://github.com/settings/tokens) (or `gh auth logout`), then
> re-run `hub setup`.

**Settings → General → Git** on the hub shows which account the token pushes as, and says so when
GitHub rejects it (a revoked or expired token). The hub reads the token when it starts, and
`hub update` does not send a new one: re-running `hub setup` is the only way to replace it today. On
a hub with users, that also gives the `hub-default` account below the new token, as long as it
belongs to the same GitHub login.

A deployed hub has users (you, the owner it creates, and anyone you invite), and on a hub with users
the token is used as a [git account](#repos-only-another-github-account-can-read) of the person who
deployed it. `hub setup` and `hub deploy` register it that way, with the source `hub-default`: the
hub adds the token's login, its organizations, and the owners of the repos it already knows (boxes,
projects, workspaces) that the token can push to (a public repo it can only read does not count). A hub set up before this does the same by itself the
first time it starts after `hub update`, and its log says so in one line:

```text
agentbox-hub: git accounts: the default GitHub token is now account @you on github.com (owners: acme, you)
```

Nothing needs to be run by hand. An owner that another account already serves keeps that account.
A token without `read:org` sees only your public organization memberships; add a missing one with
`agentbox hub git-account add --owner <org>`. On GitHub Enterprise Server, `hub setup` stores the
token's host as `GH_HOST` next to the token, and the hub uses it. A hub set up with a GHES token before
this has no `GH_HOST`: add `GH_HOST=<your GHES host>` to `secrets.env` on the hub and restart it.

If GitHub does not answer while the hub works out the owners (an outage or a rate limit), the hub
keeps what it found and checks again at its next start. On a hub that already has several members
when it is updated, it looks only at the repos of boxes owned by the person the token belongs to.
The hub checks at most 20 repo owners; it logs any it skipped, and you can add those with
`git-account add`. On a hub without users the default token already serves every repo, so the hub
does not store it as an account.

### Repos cloned through an ssh host alias

A remote like `git@github-work:org/repo.git` uses a host alias from your `~/.ssh/config`
(`Host github-work` / `HostName github.com`), usually to pick a second key for a second account.
Only your machine can resolve that alias. So the CLI expands it before it talks to the control box:
the box is cloned, pushed, linked to its pull requests and grouped in its workspace under
`git@github.com:org/repo.git`. Your own checkout keeps the alias, so pushes made on your machine
still use the key it selects. A remote whose host is real (including the
`Host github.com` / `HostName ssh.github.com` / `Port 443` setup) is sent unchanged. GitLab and
Bitbucket aliases are expanded the same way.

The control box uses **its own** GitHub credential on the real host, not your second key. If that
credential cannot read the repo, the create stops before any box is built, and the error names the
alias and the real host. Build that box on your machine instead:

```bash
agentbox create --provider e2b --local
```

Workspaces and boxes registered by an older CLI keep the alias until their next rescan or
registration. To reach a second account's repos from the control box, give it that account (next
section) instead of the ssh key.

### Repos only another GitHub account can read

The control box's default token serves the owners of its `hub-default` account (previous
section). For repos owned by someone only your **other** GitHub account can reach (say `acme/*`, readable by `second-user`), add that account
for those owners:

```bash
agentbox hub git-account add --owner acme      # GitHub device sign-in, run by the hub
agentbox hub git-account ls                    # host, login, owners, source, last check
agentbox hub git-account rm second-user        # or: rm --owner acme
```

The default way is a device sign-in the hub runs: the CLI prints a one-time code and
`https://github.com/login/device`; open it in any browser, sign in as the account that owns those
repos, and enter the code (it expires after 15 minutes; Ctrl-C cancels). Two other ways:

- `--token-stdin`: pipe a classic or fine-grained token (`... | agentbox hub git-account add --owner acme --token-stdin`).
- `--gh-user <login>`: send this PC's `gh` token for `<login>` (`gh auth login` added it). The
  CLI shows the login, its scopes and the hub it goes to, and always asks first.

Before saving, the hub checks the token: it shows the login and its scopes (warning about
`admin:org`, `delete_repo` and the like), and tries to read the repos of those owners it already
knows. A repo it cannot read is a warning, usually a sign-in as the wrong account. Every repo of a
listed owner (case does not matter) then uses that account for clone, fetch, push, Git LFS and
`gh`, PR sync included. One owner belongs to one account
per host: adding an owner another account serves is refused unless you pass `--replace`, and
adding the same login again replaces its token. `--host <ghes-host>` adds an account on a GitHub
Enterprise Server.

The account is chosen from the repo the box was **registered** with, never from what the box asks
for: a box on a repo of the default account cannot use the other account's token, even by naming
an `acme/*` URL. A box's `gh` calls stay on its own repo's GitHub host: one that names another
host (a full URL, `--hostname`, `-R host/owner/repo`) is refused. Tokens are kept in a `0600` file
on the control box's data volume, separate from `secrets.env`, so `hub update` keeps them. The CLI,
the API and the logs never show them again.

This needs a control box (a deployed one or `hub expose`) with `hub.gitAuth=gh`. A local hub uses
your own `gh` logins already; with `hub.gitAuth=app`, install the GitHub App on the other account's
repos instead. Replacing the **default** token still takes `hub setup`.

**The default token's account.** `git-account ls` shows it with the source `hub-default`. Removing
it (`git-account rm <login>`) is final: the hub does not add it again on a later start, and a repo of
its owners then fails until an account or the App serves it. Removing one owner
(`git-account rm <login> --owner <owner>`) is final too: the hub never puts that owner back on the
account by itself. Adding the owner again with `git-account add --owner <owner>` brings it back. Running
`hub setup` again with a new token of the same login (after you revoked or rotated it) replaces the
`hub-default` account's token and keeps its owners, including the ones removed by hand. A token of
another login gets its own account. If you added an account for that login yourself
(`git-account add`), it keeps its own token: the hub only adds owners it does not serve yet. When a box needs a repo of an owner no
account lists:

- on a hub with **one member**, the hub asks GitHub whether the default token can push to that repo,
  and if it can push to it, adds the owner to the `hub-default` account and goes on (the log names the owner);
- on a hub with **two or more members**, it never does: the token is the deployer's, and a teammate
  naming a URL must not reach what that person can read. The create fails with
  `no GitHub App installation or git account of this hub reaches <repo>`, and the fix it names
  (`agentbox hub git-account add --owner <owner>`, or the App for a team).

### GitHub for a team: the GitHub App

On a hub with accounts, a box acts on GitHub as **its owner**, whoever started it. The hub reaches
GitHub through a GitHub App:

- **Clone, fetch and push** use an installation token of the App, minted for that one repo (with
  `contents`, `pull_requests` and `workflows` write) and kept in memory only. A repo the App is not
  installed on uses a [per-owner git account](#repos-only-another-github-account-can-read) if one
  serves its owner. The hub's default token serves a hub with users only through its `hub-default`
  account, which `hub setup` creates and an updated hub creates by itself. When nothing
  matches, the create (or the push) fails and names the repo. A box with several repos gets one
  token per repo, so its repos may sit in different organizations or installations.
- **PRs, comments and `gh`** run with the owner's own GitHub login when they have linked it, so the
  PR author is that person. Without a link they run as the App, and the PR body ends with
  `Opened for @<login> by agentbox.` A box never uses another person's login.

Pushes show the App's bot as the pusher; the commits are linked to their author by email, so they
show the box owner.

**Set up the App for a company organization** (once, by an organization owner on GitHub):

1. GitHub, the organization's **Settings > Developer settings > GitHub Apps > New GitHub App**. Any
   name; a homepage URL (the hub's address works); **Webhook** off.
2. Turn **Enable Device Flow** on. No callback URL and no client secret are needed.
3. Repository permissions: **Contents**, **Pull requests** and **Workflows**: read and write;
   **Metadata**: read. Without Workflows, a push that changes `.github/workflows/` is refused.
4. "Where can this GitHub App be installed": **Only on this account** for one organization, or
   **Any account** to also install it on people's own accounts.
5. Create it, note the **App ID** and **Client ID**, and generate a **private key** (`.pem`).
6. **Install App** on the organization, for all repositories or the ones the team uses. Repeat on
   any other organization or account whose repos boxes should reach.
7. Give the hub the App: on the control box, write `~/.agentbox/hub/github-app.json` (mode `0600`,
   the data volume on a deployed hub):

   ```json
   {
     "appId": "123456",
     "clientId": "Iv23li...",
     "privateKeyPath": "/root/.agentbox/hub/github-app.pem"
   }
   ```

   or set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the PEM, raw or base64) and
   `GITHUB_APP_CLIENT_ID` in its environment, which wins over the file. Restart the hub; its log
   says `GitHub credentials: GitHub App 123456 (github.com), user links on`.

**Each person links their GitHub** under **You > My profile > GitHub > Link GitHub**: the hub shows
a one-time code to enter at `github.com/login/device`. The profile then lists the installations and
repos that person reaches through the App, checked live with GitHub each time, so someone removed
from the GitHub organization loses that access at once. The hub keeps their tokens in a `0600` file
per person, renews them by itself (the link lasts about six months from the last use) and asks to
link again if the renewal chain breaks. **Remove** forgets the tokens on the hub; to end the grant
itself, revoke the App on GitHub under **Settings > Applications > Authorized GitHub Apps**.

A person who can only read a repo can still open PRs on it with their link; the push itself always
goes through the App.

### Getting a shell on the control box

The deploy mints a dedicated SSH key for the VPS (`~/.agentbox/control-plane/ssh/<stamp>/`) — it's the **only** key that machine trusts — and adds a `Host agentbox-hub` entry to AgentBox's [managed SSH config](configuration.md#ssh), so you can just:

```bash
ssh agentbox-hub                                   # root shell on the control box
scp ~/.agentbox/daytona-prepared.json agentbox-hub:/opt/agentbox/hub-data/
```

The VPS firewall allows `:22` **only from the machine that deployed it**, so run this from that laptop. (Set `ssh.autoConfig false` and the entry isn't written; connect with `ssh -i ~/.agentbox/control-plane/ssh/<stamp>/id_ed25519 root@<ip>` instead.)

An `agentbox` command run on the control box (by a box, by the hub's create worker, or by you through `docker exec`) talks to the hub that is already running there, with the hub's own API key. It never stops, restarts or replaces that hub: `agentbox hub stop`, `hub restart` and `relay stop` refuse there. Restart the hub with `agentbox hub update` from your laptop, or `docker compose restart` on the VPS.

### When a deploy fails

Deploys are logged to `~/.agentbox/logs/hub-deploy.log` (`hub-setup.log` for `agentbox hub setup`), with `latest.log` pointing at the most recent run. The VPS is **not** torn down on failure — it stays up so you can inspect it, and its connection details are recorded in `~/.agentbox/control-plane/deploy.json` as soon as it boots. The command prints the same details when it fails.

Most failures land after the VPS is up, so the logs you want are on the machine itself:

```bash
ssh agentbox-hub
cd /opt/agentbox/apps/hub
docker compose -f docker-compose.yml -f docker-compose.package.yml -f docker-compose.caddy.yml ps
docker compose -f docker-compose.yml -f docker-compose.package.yml -f docker-compose.caddy.yml logs --tail=200 app
```

(Drop `-f docker-compose.package.yml` if you deployed with `--ref` — the failure message prints the right command for your deploy either way. Compose keys the project off that file list, so a mismatched one reports "no such service".)

A **502** at `https://<ip>.sslip.io/healthz` means Caddy and the certificate are fine but the hub container isn't answering on `:8787` — check `logs app` above. A **certificate or connection** error instead means Caddy never came up. `cloud-init status --long` and `/var/log/cloud-init-output.log` cover the earlier phase (the Docker install).

When the deploy fails the health check it now ssh's in and names the cause, distinguishing "the hub is down", "the hub is up but Caddy can't reach it", and "the hub is up but there's no certificate".

> **“too many certificates already issued”**
>
> An sslip.io hostname is derived from the IP, so it isn't really yours — and Hetzner reuses released addresses. Land on one that already had five certificates issued this week and Let's Encrypt refuses (rate limits are per exact hostname, and reset after 7 days), leaving a perfectly healthy hub with no working HTTPS. Destroy the VPS and deploy again to draw a different address, or pass `--domain <host>` with a name you control and point its DNS at the VPS first.

Retry with `agentbox hub deploy hetzner` — it reuses the git credential and env from the first run, so there's no need to run `hub setup` again. A failed VPS and its firewall keep billing; `agentbox hub destroy` clears them (or delete them from the [Hetzner console](https://console.hetzner.cloud) — they're labeled `agentbox.role=control-plane`).

### Updating the control box

`agentbox hub update` moves the **existing** VPS to a new build — no new machine, and the data volume (store, logins, custody, box SSH keys) is untouched:

```bash
agentbox hub update                     # match this CLI's version (the default)
agentbox hub update --channel nightly   # newest published nightly
agentbox hub update --channel stable    # newest published release
agentbox hub update --package 0.28.0    # an exact version
agentbox hub update --ref my-branch     # switch to building from source
```

A new build moves the build context, so the provider bases baked for the old one go stale. `hub
update` compares the hub's bases before and after and names the ones it made stale in one line,
with the `agentbox prepare --provider <name>` to run; at a terminal it offers to bake them on the
hub now, and `--rebake` queues those bakes without asking (watch them with `agentbox hub jobs`).

An update restarts the hub, so a bake running on the control box at that moment stops. It fails with a reason starting `interrupted:`, and the updated hub deletes the temporary server, firewall, builder sandbox or unrecorded snapshot it had created. Run the bake again from **Settings** or with `agentbox prepare`.

**Rotating the shared keys.** `agentbox hub update --rotate-keys` writes a new admin token and API
key into `control-plane.env`, keeping the old file as `control-plane.env.prev` until the hub
answers. It then ships the file and restarts the hub, and checks that the old keys are refused and
the new ones accepted. Add `--rotate-admin-password` to also give the env admin
(`AGENTBOX_HUB_ADMIN_EMAIL`) a new password. Their sessions end, and the new password is printed
once. Without that flag the hub never changes an existing password, whatever the env says.

After a rotation:

- Every computer that used the old keys needs the new `control-plane.env`.
- Computers enrolled with their own device token keep working.
- On this computer, `agentbox relay restart` makes a running relay use the new admin token.

It works the same on a local control box (`hub expose`). A removal of the env admin also survives a
restart: the hub no longer makes a deactivated env admin an owner again. Change
`AGENTBOX_HUB_ADMIN_EMAIL` to name a new recovery account.

The default matching _your CLI's_ version is deliberate: that parity is what makes the shared bake records line up (see the snapshot note above). You rarely have to remember it — **`agentbox self-update` offers this update as its last step** whenever a control box is configured and behind, so both sides move together. Decline it with `--skip-hub`, or run `hub update` on its own whenever you like.

An update re-runs the whole configuration a deploy does — it re-ships the compose stack, regenerates `.env` and the Caddy config, and re-pushes provider secrets — because a newer hub can need new env keys or a different internal port. The hub migrates its own auth + store on boot, so there is no separate migration step.

Provider secrets are **merged** into the control box's own `secrets.env`, never written over it: the update replaces only the provider keys it uploads (all of one provider's keys at once, so switching Daytona from a JWT to an API key on your laptop does not leave the old JWT behind) and keeps every other line, including keys the hub wrote itself and lines you added by hand. A provider your laptop has no credentials for keeps whatever the control box already has, and its scope or endpoint keys (`VERCEL_TEAM_ID`, `DAYTONA_V2_API_URL`, …) do not travel without its token or API key. The merge runs only after the new image has built, so an update that fails at the build leaves the file untouched.

> **It also repairs a stale firewall**
>
> Only `:22` is locked to the IP that deployed the box (`:80`/`:443` stay open so boxes anywhere can
> reach the hub). Move to a different network and you can no longer SSH in. `hub update` re-locks
> the firewall to your current egress IP **over the Hetzner API before it connects**, so it can fix
> a box that has already locked you out — and it refreshes the admin CIDR the hub applies to hetzner
> boxes it creates, so direct PC→box SSH keeps working too.

### Destroying the control box

```bash
agentbox hub destroy
```

It prints exactly what it will delete — the VPS, its firewall, `~/.agentbox/control-plane` (credentials, SSH key, deploy record), the `agentbox-hub` SSH alias, and `relay.controlPlaneUrl` — and asks before doing any of it. Afterwards, cloud boxes build on your machine again.

Two flags: `--keep-credentials` leaves `control-plane.env` in place so a later `hub deploy hetzner` needs no `hub setup`, and `--force` is required if the hub still has boxes registered.

> **Boxes outlive the hub**
>
> Cloud boxes the control box created keep running in their provider, and the hub's store is often the only record they exist. So `hub destroy` asks the hub what it owns first and refuses if the list isn't empty — destroy them with `agentbox destroy <box>` (or accept the orphans with `--force`). If the hub can't be reached it says so rather than blocking, since a broken deploy is exactly what you'd want to delete.

Teardown needs no SSH, so it works from a different network than the one that deployed the box. If a resource is already gone, it says so and still clears the local state — a half-deleted control box must never leave your config pointing at nothing.

To stop _using_ a hub without deleting it (e.g. one someone else runs), use `agentbox hub unset-url` instead.

## Use a machine you already own

If you have something that's always on — a Mac mini, a NAS, a desktop, a spare Linux box — it can be the control box instead of a VPS. `agentbox hub expose` flips **the hub you already run** into the deployed profile: same process, now with password auth, the SQLite store and the resident create worker, reachable to your boxes.

```bash
agentbox hub setup --deploy none    # mint the credentials, don't provision anything
agentbox hub expose                 # flip this machine's hub into the control box
```

That's it — no second machine and no VPS bill. `hub status`, `hub update` and `hub destroy` behave the same as for a deployed box.

### Letting cloud boxes reach it

This is the part a VPS gets for free. A cloud box lives in a Firecracker microVM somewhere on the internet, so it cannot call `http://192.168.1.x:8787`. Three ways to solve it:

```bash
agentbox hub expose --tunnel cloudflare       # zero-account, ephemeral hostname
agentbox hub expose --tunnel tailscale        # stable, needs an authed tailnet
agentbox hub expose --public-url https://hub.example.com   # your own proxy/DNS
```

- **cloudflare** runs a `cloudflared` quick tunnel — no account, but the `https://<random>.trycloudflare.com` hostname **changes on every restart**. AgentBox re-reads it and updates your config each time, so it keeps working; pass `--tunnel-token` for a named tunnel with a stable hostname.
- **tailscale** uses `tailscale funnel` for a stable `https://<node>.<tailnet>.ts.net`. Needs an authenticated tailscale daemon and HTTPS enabled on the tailnet.
- **`--public-url`** skips tunnelling entirely when you already terminate TLS yourself.

> **Without a tunnel, only LAN boxes can reach it**
>
> With no tunnel the hub is advertised at its **LAN** address, which cloud boxes cannot route to —
> `hub expose` says so explicitly rather than leaving you to discover it at the first create. That's
> fine if you only run docker boxes, or if your boxes are on the same network; otherwise pick a
> tunnel.

By default the hub binds `0.0.0.0` so your LAN can reach it. `--bind 127.0.0.1` keeps it loopback-only, which only makes sense together with a tunnel. On Linux it also cuts off this machine's own docker boxes, which reach the hub through the docker bridge rather than loopback.

A tunnel connects to the hub from this machine's loopback, so the hub does not treat loopback alone as "local": the internal `/admin/*` routes skip the admin token only when the request names this machine in `Host` (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) and carries no tunnel or proxy headers. Anything arriving through the tunnel needs the admin token, like any other remote caller. If you put your own reverse proxy in front instead (`--public-url`), have it keep the public `Host` or add `X-Forwarded-For` (Caddy and most proxies do by default; nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`), and do not expose the hub port through a plain TCP forward.

### Surviving a reboot

`hub expose` installs an autostart unit — a launchd agent on macOS, a systemd user unit on Linux — that runs `agentbox hub start` on login/boot. The unit carries no secrets and no flags: it just starts the hub, which reads how it was exposed from `~/.agentbox/control-plane/deploy.json` and comes back in the same mode, tunnel included. Skip it with `--no-autostart`.

> **A user agent, not a system service**
>
> On macOS the LaunchAgent runs at *login*, so a Mac mini that reboots needs to reach the desktop before the hub returns — enable automatic login if it's headless. On Linux, `loginctl enable-linger <user>` makes the systemd user unit start at boot rather than at your first login.

### Stopping

```bash
agentbox hub unexpose        # or: agentbox hub destroy
```

Both run the same teardown — `unexpose` is just the honest name for it here, since nothing is destroyed but the exposed mode. It stops the tunnel, removes the autostart unit, drops the control-plane state and unsets `relay.controlPlaneUrl`, leaving the plain localhost hub for the next `agentbox hub start`. Your shared `~/.agentbox` (store, custody, box records) is kept, and `--keep-credentials` keeps `control-plane.env` so re-exposing needs no `hub setup`.

Like the VPS path, it refuses while the hub still has boxes registered unless you pass `--force`.

## Configure cloud providers on the control box

The control box's resident worker provisions boxes with **your provider credentials**, so it needs them — and these are separate from agent logins (see [credentials and secrets](#credentials-and-secrets)). Two ways to get them there:

**1. At deploy time (automatic).** Configure the provider on your laptop the normal way first (e.g. `agentbox daytona login`, which writes to `~/.agentbox/secrets.env`), then deploy — the deploy copies a **filtered** set of provider keys into the VPS (never the whole file), merging them into the VPS's `secrets.env` so keys already there are kept:

`HCLOUD_TOKEN` · `E2B_API_KEY` · `DAYTONA_API_KEY` / `DAYTONA_JWT_TOKEN` / `DAYTONA_PROJECT_ID` · `VERCEL_TOKEN` / `VERCEL_TEAM_ID` / `VERCEL_PROJECT_ID` · `DIGITALOCEAN_TOKEN` (plus any endpoint/region overrides you set — `HCLOUD_ENDPOINT`, `E2B_DOMAIN`, `DAYTONA_V2_API_URL`, `DIGITALOCEAN_API_URL`)

**2. After deploy, in-place (web UI).** The dashboard → **Settings** → the provider's **Credentials** button, which opens a dialog with its token/key fields. This writes to the VPS's own `~/.agentbox/secrets.env` and the worker picks it up live — so you can add or rotate a provider on a running control box without redeploying.

> **Vercel needs a real token**
>
> Vercel has two auth modes. A **CLI login** (`agentbox vercel login` interactively) keeps the
> access token in the Vercel CLI's own store, **not** in `secrets.env` — so it can't travel to a
> headless server. For the control box, give Vercel a real **access token**: either set a
> `VERCEL_TOKEN` (+ team/project) in your host `secrets.env` before deploying, or paste one into the
> control box's **Settings** form. Token-based providers (DigitalOcean, E2B, Hetzner, Daytona)
> travel automatically.

> **Daytona / E2B / Hetzner need a base snapshot**
>
> Providers that boot from a baked base (e2b template, hetzner snapshot, daytona snapshot) read a `~/.agentbox/<provider>-prepared.json` to know the base id. **`agentbox hub setup` (and `hub deploy`) share your local bake records** with the control box, which adopts one automatically **when its build context matches** the control box's version — so a matching setup needs no re-bake. The base is agentless, so both machines compute the same fingerprint for the same build context whatever their agent settings are; the deploy still carries any bake-affecting [agent setting](configuration.md#agent-settings) over — `claude.install: npm` matters there, since the native installer's CDN sometimes 403s datacenter IPs — so a bake the control box runs itself uses the same recipe. Because the control box installs the **same npm version** your CLI runs, a matching fingerprint is now the normal case. It can still differ if you deployed with `--ref`/`--package`, or baked with an older CLI and haven't redeployed since — and **when it can't match, setup says so, naming each provider** ("configured, but the hub will need to bake them again") rather than leaving you to discover it on the first failed create. Fix a mismatch by baking from the control box's own **Settings** page — or create the first box from the web UI, which bakes for you. Sharing runs **both ways**: a bake done on the control box is recorded in its custody too, so your machine adopts it (on the next `agentbox prepare`) instead of re-baking the same base. You can also copy a record up: `scp ~/.agentbox/daytona-prepared.json agentbox-hub:/opt/agentbox/hub-data/`.

## What runs where — and what the control box can drive

A provider can be driven **by the control box** only if it can reach the machine the box runs on. A cloud API token is a portable secret it can hold; a host bind-mount (local docker) is not, and your `~/.ssh/config` is not — but a remote-docker engine can be **shared** with it, which mints a key of its own for exactly this.

| Command                                           | Where the box runs               | Control box role                                                                                        |
| ------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `agentbox claude` (docker, default)               | **Your PC's Docker**             | none — never a control-box target                                                                       |
| `agentbox docker:<host> …` (remote-docker)        | **Your** remote machine          | **built there** once the host is shared (`agentbox remote-docker share <host>`); otherwise from your PC |
| `agentbox docker:hub …`                           | The control box's **own** Docker | full custody — registered by setup, and the default when your default was plain docker                  |
| `agentbox <cloud> …` (e2b/daytona/hetzner/vercel) | The cloud provider               | full custody — registers automatically; **built on the control box by default** when one is configured  |

A `docker:hub` box runs on the control box's engine, which only the computer that deployed it can
reach over SSH. From that computer, `agentbox cp`, `attach` and `shell` dial the engine directly.
From any other computer (or one whose own `hub` engine is a different control box), `agentbox cp`
both ways and a copy the box asks of your computer go **through the control box** instead
(`POST /api/v1/boxes/{id}/exec`, `GET`/`PUT /api/v1/boxes/{id}/file`); `attach` and `shell` say so
and point you to the web UI. A computer never dials an engine it merely calls `hub` for another
control box's box.

A docker box built on your laptop stops when your laptop does, so setup gives you a docker-shaped box that doesn't: it registers the control box's own Docker engine as the host `hub` and, if your default was still plain `docker`, sets `box.provider: docker:hub` (stored as `box.provider: remote-docker` + `box.remoteDockerHost: hub`). Plain `agentbox create` then keeps making the same kind of box, on the always-on machine. `agentbox hub destroy` puts the default back.

Your **own** remote machines can join the same model: `agentbox remote-docker share <alias>` gives the control box a connection and a key for that engine (see [Remote Docker](remote-docker.md)), after which those creates are built there too. **Cloud** providers are built on the control box by default once one is configured (see below).

### Workspaces, tasks and the timeline live on the control box

The store behind `agentbox workspace`, `agentbox tasks` and the timeline belongs to the hub that owns the boxes, so with a control box configured it is **there** — every workspace, task and manager-registration call from your laptop goes to it, and the tray reads the same one. Your folders stay yours: the scan runs on your machine and the record maps each host to its own path, so `agentbox tasks list` in a checkout resolves the same workspace a second machine's checkout of the same repos does.

**Multi-repo projects live there too.** A project that holds several repos (a folder of clones on your computer) is a record on the hub with its own id, linked to your folder by `agentbox project link`, or created in the web UI from repo URLs (**New project → Several repos**). The control box has no folder to read its `agentbox.yaml` from, so the project keeps one on the hub: edit it from the **agentbox.yaml** button on the project's page, or move it with `agentbox project config push | pull` (see [Multi-repo projects](cli.md#multi-repo-projects)). Keeping it in step with the file in your folder is explicit, never automatic. A box created on the control box from a multi-repo project (**New box** on its page, or `POST /api/v1/boxes` with its id) clones each repo into `/workspace/<folder>` with the GitHub account that serves it, writes the stored `agentbox.yaml` on top, and pushes each repo to its own origin. The **New box** form lists the project's repos, all ticked: untick one to leave it out of that box. `agentbox create` or an agent command run in the container folder does the same: the CLI links the folder to its project (the first time), then sends the folder's repos and its own `agentbox.yaml`, which wins over the stored one for that box; each checkout's untracked and `.env` files travel as for a single repo. A repo whose committed `agentbox.yaml` lists extra repos (`repos:`) the organization has never used asks first: the approval shows up in the approvals queue (web, tray, `agentbox agent approve`, or the terminal that asked for the box), and a no, or no answer within 15 minutes, fails the create. See [A repo's own `repos:`](agentbox-yaml.md#a-repos-own-repos-needs-your-approval).

**Managers stay on your machine.** A manager is a coding agent running in a folder, so the control box never starts one: `agentbox manager start | resume | stop | attach | sessions | message` go to the hub on the machine with the folder, which opens the tmux session there and registers it on the box. `manager list` and `manager status` come from the box and show every machine's managers, each with the `host` it runs on; the machine running one reports its status, title and turn every 30 seconds so the box's row stays live. An op sent to the wrong hub answers `409 wrong_host` naming the right one, and the CLI and the tray retry against `agentbox hub target --local`.

Events your laptop produces for its own boxes — a docker box starting, a background `-i` job reaching `box.ready`, a push an in-box agent made through your relay — are forwarded to the control box as they happen, so one timeline tells the whole story. The forward is best-effort and keyed: a control box that was briefly unreachable costs you a row, never a failed command, and a retried report lands once.

## Inspect custody and build state

Pages under **Settings** in the dashboard answer "what does this control box hold?" and "is it up to date?":

- **Files** (`/settings/files`) lists what the hub holds so a box can start without your PC, grouped for people: **Project files** (one section per project, named after the hub project when it can be matched: the seed and secrets from `agentbox hub project push` and files copied with `agentbox cp`), **Agent logins** (one row per agent and account, with the PC a named account came from, and one row per teammate for their own login), the **Skills library** (one row per skill, linking to **Skills**), **Bakes** (one row per provider) and **Box keys** (one row per box: its SSH key and the skills it was served). Every row shows its size and when it was last written. Untracked files are not stored here: they are copied into the box when it is created, straight from the PC. The page is read-only and shows **metadata only**: the bytes (credentials, `.env` files, keys) never leave the hub, the same contract as `agentbox hub custody list`. A localhost hub with no custody shows an explanatory empty state that links to **System** (which answers the same question for a laptop).
- **Skills** (`/settings/skills`) lists the hub's [skills library](skills.md#your-skills-library-on-the-hub) (size, file count, source PC, last update, kept versions): add skills from git or a marketplace, refresh them, set each one's update policy, approve a pending update, edit `SKILL.md`, and discard (see [The Skills page](skills.md#the-skills-page)). It compares the library with any enrolled computer whose AgentBox is connected (**Pull to Hub**, **Send to \<computer\>**, **Sync all**); each move is confirmed on that computer too. The update diff and the editor read skill content, which the signed-in owner may do; the API key alone may not. Comparing and moving take the owner too (or the admin token); an enrolled computer's own token can only compare that computer (the menu-bar app's skills row does this), and the deployed server itself is never offered as a computer. Each box's page has a **Skills** section with what the box holds, **Sync now** and a per-box on/off.
- **System** (`/settings/system`) shows the running hub version + channel, the deploy record, and — the actionable part — each provider's baked base with its fingerprint and a **freshness** verdict, so a `stale` row is exactly when to re-run `agentbox prepare --provider <id>` (or bake from **Settings → General**). The Docker row also carries the box-image registry, exact pull tag, and stamped fingerprint. Its **Carried into boxes** section answers "what will a box created here actually receive?": the per-agent credentials held in custody (with a link across to **Files**) alongside a summary of the [skills library](skills.md#your-skills-library-on-the-hub), linking to the **Skills** page. On a plain localhost hub the same section is titled **Carried from this machine** and lists the agent configs / skills / identity files in your home directory instead.

Both are pure REST clients over the hub's [`GET /custody` and `GET /system`](api.md) endpoints.

## Create a box from the web UI

Pick a project, **Create box** → choose a provider (e.g. E2B) and agent → **Create box**. The
resident worker provisions the sandbox, starts the agent detached, and it appears in the dashboard
with live status. Nothing runs on your laptop.

A project with **no folder on the VPS** — the normal case, including every project that came from a
PC-created box — is built the same way the CLI's `--via-hub` create is: the worker leases a push
token, clones the repo, overlays the project's [seed material](#adding-a-project-so-the-control-box-can-build-it),
and provisions from that checkout. You do not need to clone anything on the VPS first.

> **What a hub create needs**
>
> A **repo origin** (that is what gets cloned) and a **cloud provider** — docker boxes bind-mount a
> host folder, so they can only be created where that folder is. Optionally **Add project** with a
> path on the control box if you do want a long-lived checkout there.

## Create a box from your laptop — that runs with the laptop off

Once a control box is configured, spawning a **cloud** box from the CLI builds it **on the control box by default** — so it keeps working after you close your laptop. Just run a normal cloud create:

```bash
agentbox create --provider e2b               # built on the control box (default)
agentbox claude --provider e2b               # foreground: built on the control box, then attached here
agentbox claude --provider e2b -i "fix the …"  # background: created AND run on the control box
agentbox openclaw --provider hetzner         # a bot: built on the control box, then waits for its URL
```

The box is provisioned **VPS-side**, so it works even if the provider's credentials aren't configured on your laptop, and it keeps running once enqueued. It registers on the control box, so it shows in the web UI and its approvals are answerable from anywhere. (`agentbox create` streams the job to completion; a foreground `agentbox claude`/`codex`/`opencode` waits for the box, then **adopts + attaches** it here so the agent starts; a **background `-i`** run has the control box start the agent in-box with your prompt — nothing runs on, or waits for, your laptop.)

While you wait, the control box's own progress streams back to your terminal — the clone, the seed
overlay, the provider's create output — on the same self-updating line a local create uses. Add
`-v` to stream the full log instead of the collapsed line; either way the whole transcript is kept
in `~/.agentbox/logs/<command>.log` on your machine.

### What the control box is told, and what stays home

The box is shaped by **your** machine's config, not the control box's. A control box holds no
checkout and no `~/.agentbox/projects/<hash>/config.yaml` for your repo, so everything box-shaping —
`box.size<Provider>` and `box.<provider>Location`, the default checkpoint, the per-provider image
pin, `--snapshot`, `--image`, `-b`, `--with-env`, `--vnc`, the per-provider knobs like
`box.vercelTimeoutMs`, and your `<agent>.sessionName` — is resolved here and sent with the request.
Anything **not** sent is not "use the project's value": it is the provider's default. The one
exception is the checkpoint: with no `--snapshot` and no configured default, the control box uses
its own default for the repo, if you set one there (see
[checkpoints on a control box](checkpoints-and-pausing.md#checkpoints-on-a-control-box)). An
explicit `--snapshot` the control box does not have fails the create.

A few options cannot cross, and the CLI says so rather than letting them vanish:

| Option                                         | Why it stays home                                                                                                                                  |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--memory`, `--cpus`, `--pids-limit`, `--disk` | docker cgroup ceilings; a cloud box is sized with `--size` (they are still recorded on the box, so `agentbox show` lists a limit nothing enforces) |
| `--shared-docker-cache`                        | a docker volume on the build machine                                                                                                               |
| `--host-snapshot`                              | clones _this_ machine's workspace — use `--local` to build here                                                                                    |
| `--portless`                                   | would register the alias on the control box, not on your machine; reach the box by its public URL                                                  |
| `--build`                                      | forces a local docker base build; a cloud box boots from a snapshot `agentbox prepare` baked on the control box                                    |
| the `--with-env` file list                     | resolved here; the control box takes those files from the pushed seed (the bytes still travel)                                                     |

The warning fires only for a flag you actually typed — the same value coming from your config is a
preference, not a mistake. `--dangerously-with-credentials` is refused outright, on both sides:
it copies a git credential into a box on a machine you do not own.

You can force either side explicitly:

```bash
agentbox create --provider e2b --via-hub   # force the control box (even if cloud.viaHub is off)
agentbox create --provider e2b --local     # force a local build on this machine
```

> **Which creates route to the control box**
>
> Only **cloud** creates default to the control box, and only when one is configured — this covers
> `create`, foreground `claude`/`codex`/`opencode`, a **service agent** like `openclaw`, and
> background `-i` runs alike. A service agent's box is built cold (there is no session to start):
> the control box provisions it and registers the agent, and the box's own supervisor brings the
> daemon up, which is what this command waits for before printing the URL. Because a service box is
> [persistent](checkpoints-and-pausing.md#persistent-boxes) by default, `--provider e2b` /
> `--provider vercel` are refused here as they are locally — before anything is provisioned. Set
> **`cloud.viaHub=false`** (or pass `--local`) to keep building cloud boxes on your PC. Docker /
> remote-docker always build locally. A missing prerequisite (no git `origin`, no admin token) falls
> back to a local build with a notice. A background `-i` run needs the agent's login in custody
> (`agentbox hub credentials push`) so the control box can start it — if it's missing or stale, the
> job **fails with a clear "credentials rejected" message and the box id preserved**, so you can
> attach and re-login.

### Who the box commits as

**On a hub with accounts, a box commits as its owner**, both as author and committer, whoever
created it: the owner's commit identity from **You > My profile > Commits** (also
`GET`/`PUT /api/v1/me/git-identity`), else the owner's name with the noreply address of their
linked GitHub account (`<id>+<login>@users.noreply.github.com`, which GitHub links to them). The
identity a PC sends counts only when that PC's user is the owner. The hub default and the control
box's own git config are never used there: when the owner has neither, the create fails and says
whose identity is missing. The rest of this section is how a hub **without** accounts decides.

A box built on the control box commits as **you**, not as the control box. Every create from the
CLI sends the project's effective `git config user.name` / `user.email` (a repo-local override
included, exactly as a commit on your machine would use it), and the box is configured with it.
The control box's own git config has no identity, so without this every box would fall back to
`agentbox <agentbox@users.noreply.github.com>`. When the project has no complete identity, the CLI
warns that the box will commit as the hub's default instead.

A create with no PC behind it (the web UI, the menu-bar app) sends no identity. Those boxes use the
hub's default: **Settings → General → Git** on the hub, also `GET`/`PUT /api/v1/settings/git-identity`
(global config keys `git.identity.name` / `git.identity.email` on the control box). This applies to
every box the hub builds, including one from a project folder on the hub's own machine. The first
computer to run `agentbox hub login` (or the machine that ran `hub setup`) fills it with its own
global identity when it is empty, and never replaces one that is set. With neither, a box takes the
building machine's git config for that folder, then the generic identity above. The create log
names the source that won (`git: configured committer identity … (from the requesting machine)`).
Changing the default does not touch existing boxes.

A Docker box mounts the building machine's `~/.gitconfig` read-only, and its global git config is
a box-owned file (`GIT_CONFIG_GLOBAL`) that includes the mounted one, so its credential helpers and
aliases still apply. The requester's identity (or the hub default) is written after that include
and wins over the mounted identity. With neither, a mounted `~/.gitconfig` that sets both
`user.name` and `user.email` decides; otherwise the box gets the generic identity, so it never
commits as whoever a checkpoint was taken from. A repo-local identity still wins over all of it.

`agentbox clone` sends your identity the same way, so a clone commits as the person who cloned it,
not as the source box's owner or the hub default.

### Base images are baked on the control box too

Because a cloud box is built on the control box from **its** baked base, baking that base on your
laptop would spend minutes on a snapshot nothing boots. So `agentbox prepare` **always bakes on the
hub** — the control box when one is configured, this machine's local hub otherwise:

```bash
agentbox prepare --provider e2b            # bakes on the control box, then adopts the record here
```

The bake's log streams to your terminal, and when it finishes the resulting bake record is pulled
back into `~/.agentbox/<provider>-prepared.json`, so one bake leaves both machines current. The bake
inputs travel with the request, so `--force`, `--agent-setting`, `--build`, `--size`, `--location`,
and `--name` all work against the control box just as they do locally — a remote bake fills any you
omit from the control box's own config pins (`box.daytonaRegion`, `box.hetznerLocation`,
`box.digitaloceanRegion`).

**A bake deletes only a base it made itself.** When a bake replaces a base, it deletes the snapshot
it superseded only if this machine baked it and never shared it: every bake record names the machine
that baked it (`bakedBy`; Hetzner also labels the image `agentbox.baked-by`). A record shared from
another hub, a base this machine pushed to its control box (which may boot it), or a record an older
CLI wrote (it names no baker, and may have been shared unmarked), is left in place, and the bake log
says which snapshot it kept. Clean kept snapshots up by hand: list them in the provider's console
(on Hetzner, the images labelled `agentbox.role=base`), compare with the bases every hub records
(`agentbox prepare --status` on each machine, and the control box's **Settings**), and delete the
ones no hub names. Several hubs can then share one provider project without
a bake on one deleting the base another one boots. The machine id lives in `~/.agentbox/machine-id`,
so a machine set up from a copy of another's `~/.agentbox` counts as the same machine: give it a
fresh `~/.agentbox` instead.

**A base deleted at the provider is noticed.** When the hub adopts a shared bake record (a bake that
finds one for its build context, or a freshly deployed control box), it first asks the provider, with
its own credentials, whether the base still exists, and bakes instead when it is gone.
`agentbox prepare --status` marks a recorded base that is gone (`agentbox prepare --provider <name>
--force` bakes a new one).

**Stopping the CLI does not stop the hub.** Ctrl-C during a hub bake or a hub-built create leaves the
job running there (a laptop going to sleep must not cancel it). The CLI prints the job id and
`agentbox hub jobs show <id>` to follow it; there is no cancel yet, so remove an unwanted box with
`agentbox destroy` once it is ready.

**`docker` always bakes locally** — its base is an image on _this_ machine, so building it anywhere
else would leave this one untouched. **`remote-docker` does route to the control box**, when that box
has the same host alias registered — including the bake `agentbox remote-docker add` runs for you: the image lands on your remote host, which both machines reach,
and "is this host baked?" is answered by asking that engine rather than by a local file — so there is
nothing to sync back. (Its _creates_ still run from your machine, over your own `~/.ssh/config`.) If
the control box doesn't know the alias, the bake stays here with a notice.

```bash
agentbox prepare --provider docker:buildbox   # baked from the control box if it knows `buildbox`
```

> **The control box has to be able to reach the engine**
>
> `agentbox remote-docker add` registers the alias in `~/.agentbox/remote-docker-hosts.json` here
> **and hands it to the control box** — connection plus a key minted for it, since it dials the
> machine _as itself_, not as you. So the bake it runs right after lands on the control box, and so
> do that host's later bakes and creates. What doesn't travel is reachability: a control box on a
> VPS cannot dial an engine behind your home NAT. When it can't, the bake falls back to your machine
> with a printed reason rather than failing. `--no-share` keeps a host to yourself, and the local
> hub's Remote Docker settings list only ever shows **this** machine's hosts, since that is what its
> creates use.

The sync runs the other way too: `agentbox self-update` (and `agentbox hub setup` / `update`) now
**adopts** any base the control box has already baked for your new build context, instead of telling
you to re-bake. Whichever machine bakes first, the other one takes the result.

> **What agentbox.localhost shows**
>
> With a control box configured, your laptop's hub UI **mirrors it** for cloud providers: Settings
> and System report the control box's credentials and bake state, tagged `control box`, with links
> out to manage them there. Docker and remote-docker keep showing this machine's own state. Cloud
> creates are disabled in the local create dialog — use the control box's UI, or the CLI, which
> routes there. If the control box can't be reached, those rows read `unknown` rather than falling
> back to your laptop's state. Setting `cloud.viaHub=false` turns the mirror off along with the
> routing.

Now the payoff — the box pushes on its own, with your laptop fully off:

```bash
# inside the box (or via a detached agent run): commit + push as usual
agentbox-ctl git push
```

The box leases a 1-hour, single-repo token from the control box and pushes to GitHub directly. Your laptop relay is not involved, so it can be closed, asleep, or offline. Pushes to the box's own `agentbox/*` branch are auto-approved; any other branch raises an approval you answer from the web UI or CLI.

## Driving a box from your laptop

With a control box configured, your laptop becomes a **thin client**: the control box is the source of truth for cloud boxes, and your local state is a cache of the ones you actually drive. Boxes created either way are operable from either side.

`agentbox ls` reads the control box's `GET /api/v1/boxes` — a single listing, no client-side merge — so a box created from the web UI shows up alongside your own with its real state:

```bash
agentbox ls -g
```

```
N  NAME          STATE    AGENT   SHELLS  PROVIDER  URL
1  fix-login     running  claude  1       docker    …
-  from-web-ui   running  -       -       e2b       …
```

Every row comes from the hub, whether or not you've driven that box before. The first time you use a control-box box **by name**, the CLI **adopts** it — writes a local box record and downloads its per-box SSH key from custody — so the direct IO commands (`attach`, `cp`, `download`, `url`, `screen`) can reach it from your machine:

```bash
agentbox attach from-web-ui      # adopts it on first use, then attaches
```

`agentbox dashboard` lists these rows too; selecting one adopts it, then behaves like any other box. Adoption is what keeps the **direct IO plane** working from your laptop even though every _box/fleet_ operation goes through the hub (see [what still needs your laptop](#what-still-needs-your-laptop)). If the box's repo is also cloned on your laptop, adoption links it to that clone, so it appears in the project-scoped `agentbox ls` too, and its `git push` targets your local repo.

> **`git push --host-only` needs a host working copy**
>
> `agentbox git push <box> --host-only` lands the box's branch in the **host repo of the machine
> that runs the box** — for a control-box-created cloud box, that's the control box, which has no
> working copy (it clones each box as a bundle, not a checkout). So it fails with a clear
> `--host-only is unavailable … no working copy` message (exit 64); push to the remote instead
> (`agentbox git push <box>`). Host-only still works normally for a box whose host does have the
> checkout — a docker box, or a box on a machine you've `hub expose`d — regardless of whether you
> reach that hub locally or as a remote.

To adopt without attaching (or to refresh a record after the box's VPS IP changed):

```bash
agentbox hub adopt <box>
```

> **What you need per provider**
>
> For **hetzner/DigitalOcean**, adoption pulls the per-box SSH key from custody — the box's firewall
> already admits your egress IP. For **e2b/vercel/daytona**, there is no per-box key: the box is
> reached with the provider SDK, so that provider's API key must be configured on your laptop. Their
> [`url`](web-apps-and-tunnels.md) is a public HTTPS domain that works from anywhere regardless.

### Web app and desktop of a hetzner or DigitalOcean box

A hetzner or DigitalOcean box serves its web app and desktop through an SSH forward, and a forward
answers only on the machine that opened it. The control box's own answer (`http://127.0.0.1:<port>`)
is a port on the control box. So these links are resolved on **your** machine instead, the same way
as for a box your own hub built: `agentbox url`, `agentbox screen`, and the links in `agentbox ls`
go to the hub on this machine, which opens a forward over the adopted box's SSH key and serves it at
`https://<box>.localhost` (the desktop at `https://vnc-<box>.localhost`) through
[Portless](web-apps-and-tunnels.md#same-url-inside--out). Without Portless the URL is the
forward's `http://127.0.0.1:<port>` on your machine. Starting a stopped box still goes through the
control box. The desktop's password comes from the control box on the first click and is kept in
your machine's box record. A box nobody adopted on this machine yet is adopted by `url` and
`screen` (by name, as above). A remote Docker box a control box built is not covered: your machine
may not reach that engine.

When the control box is unreachable, `ls` renders its last known boxes from a local cache and says so.

## What still needs your laptop

Every **box and fleet operation** goes through the hub's `/api/v1`: `create`, lifecycle (start/stop/pause/unpause/destroy), listing, git, approvals, services, rename, checkpoints, prune, and custody. Enabling a control box is a base-URL swap — the same client code, the same routes, against a local hub or the remote one.

What deliberately stays on your machine, and why:

- **The direct IO plane.** `shell`, `attach`, `cp`, `download`, `code`, `open`, `url`, and `screen` talk to the box **from your laptop**, not through the hub (for `url` and `screen` on a hetzner or DigitalOcean box, through the hub on your laptop; see [web app and desktop](#web-app-and-desktop-of-a-hetzner-or-digitalocean-box)). Moving them behind the hub (a uniform tunnel with hub-side SSH termination) is future work, explicitly out of scope for now. So these commands need your laptop up and reachable to the box. The exceptions are the things a **box** starts and that only your machine can answer — `agentbox-ctl cp` and [host tools](host-tools.md) — which the hub brokers back to you; see [copying between a box and your files](#copying-between-a-box-and-your-files).
- **Local adoption.** Because the IO plane is direct, the CLI still materializes a local box record (and pulls per-box SSH keys) so those commands can resolve a box. Adoption is re-sourced from `/api/v1` — it is a cache of the hub's truth, not a second source.
- **`secrets.env` on both machines.** Your laptop needs the provider credentials to do direct SDK IO for **e2b / vercel / daytona** (`cp`, `attach`, `url`). So a provider login writes `~/.agentbox/secrets.env` **and** pushes the credential to the control box. This dual copy is intentional and temporary — it goes away when the IO plane moves behind the hub.
- **The agent launchers' local foreground create.** `agentbox claude`/`codex`/`opencode` with **no** control box (or with a project checked out here) still build the box **inline** on your machine, then attach. `agentbox create` and the launchers' `--via-hub`/control-box path already go through `POST /api/v1/boxes`; only this one create-then-attach path stays inline, because converting it means moving the create + attach boundary behind the hub — the same out-of-scope IO plane. Everything else the launchers do (queued `-i` runs, cloud creates) is on `/api/v1`.

> **A parked approval on a control box has no timeout**
>
> When a box's host action parks for approval on a control box, it waits **indefinitely** — there is
> no TTL. A `git push` (or any parked action) that nobody ever answers blocks that box silently
> until someone answers it from the web UI, the tray, or `agentbox hub approvals answer`. Per-box
> auto-approval (`box.autoApproveHostActions`) is the opt-in for a box you want to run unattended.

## Adding a project so the control box can build it

The control box's worker clones your repo with a leased GitHub-App token, so it gets everything you've committed — but by definition **not** your untracked files or `.env`/secrets. Those are stored as the project's **seed material** in custody.

Creating a cloud box from your laptop pushes the seed automatically. To register a project before creating a box from it, run this in the project's folder:

```bash
agentbox hub project push
```

It uploads the seed and adds the repo to the control box's projects, so the web UI and the macOS tray list the project and can create a box from it straight away. Boxes the control box builds from it group under it; once you create a box from a PC's folder, that folder's project takes its place, so the repo is listed once. The folder needs a git `origin`: the control box builds every box by cloning it, so the command refuses a folder without one. Running it again is safe: it reports the project as already registered.

The seed is filed under the repo's key (`projects/github.com__owner__repo/`), so every spelling of one origin (ssh or https, any case, an ssh host alias from your `~/.ssh/config`) lands in one place, and a GitHub and a GitLab repo of the same name stay apart. Your laptop expands its own ssh aliases and sends the key with the create, since the control box cannot read your ssh config. Seeds pushed by an older CLI under the old `owner__repo` name are still read, as long as the seed's recorded origin is the same repo; nothing needs re-pushing.

**Upgrade the control box before your laptops.** A new CLI files seeds under the new key, which an older control box does not look for. The other way round is fine: a new control box still reads seeds an older CLI pushed.

Re-pushes are hash-skipped: an unchanged working tree uploads nothing. When the control box creates a box, it overlays the seed onto the fresh clone — the **clone wins** on any conflict, so a file that has since been committed keeps the repo's version, and the job log records how old the seed is.

The seed captures files that are **untracked but not ignored** (`git ls-files --others --exclude-standard`), plus your `.env`/secret files. A **gitignored** path — a database dump under an ignored `backups/`, say — is deliberately not swept up. To send one, list it in your `agentbox.yaml` `carry:` block: approved `carry:` entries travel with the seed, so a control-box-built box gets exactly the files a locally-built one would.

Because `carry:` payloads can be large, they use custody's streaming API and are bounded by `relay.custodyMaxBlobBytes` (100 MiB by default, matching `box.cpMaxBytes`). If an approved entry doesn't fit, the create **fails** rather than quietly building a box without it — raise the cap on both sides, or drop the entry.

## Manage control-box boxes from your laptop

These commands speak the control box's public REST API (`/api/v1`) — the same surface the web UI and
the macOS tray use — over its hub API key (minted at `setup`/`deploy`). Local docker boxes are never
here; they stay on your laptop.

```bash
agentbox relay status                    # shows the configured control box + reachability
agentbox hub boxes list                  # boxes on the control box (from either side)
agentbox start|stop|pause|unpause <box>  # drive one remotely (laptop can be off)
agentbox destroy <box>                   # destroy it (cloud resource + control-box state)
agentbox hub approvals list              # pending host-action approvals
agentbox hub approvals answer <id> y     # answer one (also answerable in the web UI)
agentbox hub jobs list                   # the control box's box-creation queue
agentbox hub jobs show <jobId>
```

With boxes on this machine too (a [vz](vz.md) VM, a docker box built here), `hub approvals list`
also reads this machine's hub and prints one section per hub, `Control box <host>` then `This Mac`;
`--json` stays one flat array and tags each approval with `hub` (`remote` or `local`). `answer` looks
the id up on the control box, then on this machine's hub, and answers it where it is. `--url` asks
one hub only.

Lifecycle runs through the control box's `/api/v1` in both modes, so the **top-level** commands are
the hub commands — there is no separate `hub boxes start|stop|…|rm`. `agentbox start|stop|pause|unpause`
and `agentbox destroy` drive a control-box box directly, resolving it by name (adopting it first if
this PC has never seen it). `agentbox hub boxes list` stays as the PC's admin view of the registry.

`agentbox destroy <box>` performs a **real destroy** server-side — it tears down the cloud sandbox and
reaps the control box's state (registration, status, SSH-key custody) — including for boxes you created
on this PC and registered against the control box. The control box drives them by reconstructing their
record from its registry on demand (reverse-adoption), so no local record on the control box is
required. Afterwards the CLI also drops **this machine's** adopted record + ssh alias for the box, so a
box you destroy here doesn't linger locally or in the web UI / tray.

## Approvals reach you wherever you are

A control-plane box parks its host-action approvals **on the control box**, and the box polls there
until one is answered — so the whole loop runs with your laptop off, and you can answer from the web
UI, the menu-bar app, or `agentbox hub approvals answer`.

When your laptop _is_ on, the ordinary per-box surfaces work against a hub box too — they resolve the
box's own relay rather than assuming your laptop's:

```bash
agentbox agent approvals <box>           # includes approvals parked on the control box
agentbox agent approve <id>
```

And while attached (`agentbox claude <box>`, `agentbox shell <box>`), a pending approval appears in
the **attach footer** as usual — press `y`/`n` there instead of reaching for the web UI. This needs
the control box's admin token on your machine (written by `agentbox hub setup`; otherwise set
`AGENTBOX_RELAY_ADMIN_TOKEN`); without it the footer says so once and you answer from the web UI.

> **Approval is not execution**
>
> Answering is one thing, running is another. An approved `git push` executes **on the control box**
> with a leased token, so it works with your laptop off. A host action that inherently targets your
> laptop's filesystem runs **there**: `cp` is brokered back to your machine (or another computer
> with the same repo, or served from the hub's cache when none is on — see below), and its approval
> shows both there and in the hub's approvals. A box's `agentbox-ctl download` (every kind: the
> workspace, `env`, `config` and `claude`) is brokered to the computer the box was **created from**
> only, because it writes into that project (or, for `claude`, that computer's `~/.claude`): another
> computer with the same repo would have its working tree overwritten, and there is no cached copy.
> With that computer off, the box is told so. It always asks first, and the approval says what it
> writes and where (the workspace and `env`/`config` overwrite files in the project, nothing is
> backed up; `claude` only adds). A download never copies the box's `.git`: the box's commits reach
> your project through git (`agentbox git push`, or `--host-only`), and your checkout's git config,
> HEAD and refs stay yours.

## Copying between a box and your files

A box that runs `agentbox-ctl cp` is asking for files that live on **your machine**, not on the
control box — which holds no checkout of your project. So the hub brokers rather than executes: it
parks the copy, and your machine's relay (running whenever you use AgentBox here) picks it up, asks
you to approve it, and does the copy against the real files.

```bash
# inside a box
agentbox-ctl cp fromHost ./data/q3.csv /workspace/   # reads from YOUR machine
agentbox-ctl cp toHost /workspace/report.md ./out/   # writes to YOUR machine
```

With your machine **offline**, each direction degrades honestly rather than failing blind:

- **`fromHost`** is served from the hub's **cache** — a copy of what an earlier `cp` read, kept in
  custody. It still asks for approval (answerable from the web UI or the tray), and both the
  approval and the box's own output say the copy is cached and how old it is, so an agent is never
  handed a stale file that looks live. With nothing cached, the box is told both facts: your machine
  is offline **and** there is no cached copy.
- **`toHost`** has nowhere to land, so the hub takes the bytes out of the box and **parks** them.
  Your machine lands them — behind the usual confirm — the next time it connects. The box gets a
  non-zero exit meaning "accepted, not delivered yet", never a false success.

To make a file readable by your boxes with this machine off, upload it to the hub yourself:

```bash
agentbox cp ./data/q3.csv hub:      # readable by this project's boxes, laptop or no laptop
```

That writes the same cache entry a live copy would, keyed by the file's path, so a box asking for
`./data/q3.csv` finds it whether you pre-loaded it or an earlier copy warmed it. Uploads are bounded
by [`relay.custodyMaxBlobBytes`](configuration.md#relay) and appear in the hub's **Settings → Files** page.

[Host tools](host-tools.md) travel the same way and for the same reason: the grant is a file on
your machine and the binary it names is installed there, so `agentbox-ctl tool run jq` executes on
your machine, not on the VPS. There is no cached fallback for a tool — with your machine off the box
is told so and nothing runs, because a same-named binary somewhere else is a different program.
Granting is instant too: `agentbox tools add jq` tells every running box and reports which ones took
it.

### With several computers

When more than one computer is enrolled ([`agentbox hub login`](#using-the-hub-from-another-computer)),
the hub decides **which** computer serves a copy, in this order:

1. **The computer the box was created from.** It has the files the box was seeded with. A box the
   control box builds at your laptop's request (`--via-hub`, the default for cloud creates) records
   your laptop, and the folder you created it from, as that computer.
2. **Any other connected computer that has the same repo checked out**, most recently seen first.
   Each computer reports its checkouts to the hub (on `create`, every agent command, `workspace
add`/`rescan`), keyed by the repo, not the folder, so the same repo at a different path on each
   machine still counts. The hub hands that computer its **own** folder, and relative paths resolve
   against it. Such a computer serves only paths **inside** that checkout; anything else it refuses,
   and the next computer is tried. (The creating computer keeps using the folder the box was created
   from, even if it has other checkouts of the repo.)
3. **The box owner's other computers**, on a hub with users. A box created through the API or the
   web UI has no creating computer, and after a [reassign](teams.md) the creating computer is
   someone else's: the copy then goes to the computers its owner enrolled. One that never reported
   the repo looks for its own checkout of it (among the projects it created or linked boxes from)
   and serves only paths inside it; with none, it hands the copy on. Another person's computer is
   never asked.
4. **The hub's cache** (`fromHost` only), as above.

A computer with a different checkout, or none, is never asked. A copy that names a path outside the
repo (`/Users/you/Downloads/x`, `~/.npmrc`), and every host tool, goes to the creating computer only;
a copy that mixes such a path with a repo path is refused with a message (copy them separately). On
a hub with users, such a copy goes to the owner's computers when there is no creating computer or it
is no longer the owner's. A host tool never moves: after a reassign it is refused, as the grant lives
on the old owner's computer.
A box created before this routing existed, with no creating computer recorded and no computer
reporting its repo, is served as before, by any computer that knows the box. If no
computer serves it, the box is told which computers were tried and why ("laptop: not connected",
"desk: declined: its checkout /home/you/app is gone").

A computer that has the repo but never adopted the box can still serve it: it always asks for
approval (nothing remembered about that box yet), and only once you approve does it adopt the box
from the hub (the same as `agentbox hub adopt`). A denied copy leaves nothing behind on that
computer. The computer the box was created from is the exception: it gets the box's usual approval
rules (a contained copy needs no confirm), adopting the box if it has no record of it. Every other
computer asks for every copy, including one that already holds a record of the box (it adopted it
for an earlier copy, or ran a command on it by name) and the box owner's own computers. `agentbox
create` routed through the hub writes that record anyway, as `agentbox claude` and the other agent
commands do. Output parked for the creating computer (`toHost` while it was offline) is landed by that
computer only.

The approval for a copy is raised where it runs, and **also in the hub**: it appears in the web UI's
Approvals, the menu-bar app and `agentbox hub approvals`, and in the serving computer's attach footer.
Answer it in any of them; the others clear. The copy itself still runs on the computer that has the
files. Any enrolled computer can answer it, not only the one running the copy, and on a hub with
users that includes a teammate's computer: members are trusted (see [Work as a team](teams.md)).

How long the hub waits for your machine before falling back is
[`relay.hostReachTimeoutMs`](configuration.md#relay) (60s by default). Your machine long-polls the
hub while its relay runs, so that is a missed-heartbeat window, not a per-copy timeout: once the copy
reaches your machine it can sit on your approval for as long as you like. `agentbox hub status` says
when a control box is configured but this machine is not currently draining for it.

## Using the hub from another computer

The keys `hub setup` writes to `~/.agentbox/control-plane/control-plane.env` are the hub's own: whoever holds them is the hub. Keep them on the machine that deployed it, which setup enrolls as a device for you. **Every other computer enrolls with its own token instead**:

```bash
agentbox hub login https://<your-hub-url>
```

It prints a link and a short code (`XXXX-XXXX`), opens the link in your browser when the computer has one (a server without `xdg-open` just prints it; `--no-browser` never opens it) and waits. Open the link — on that computer or any other — and sign in as yourself: every member enrolls their own computers. The link opens the hub's **Settings → Devices** page (`/settings/devices`) with the **Approve a computer** dialog filled in with the code; check it matches the one on your screen and click **Approve**. Codes are never listed for one-click approval: anyone who can reach the hub can open a code labelled like your laptop, so the code you read on your own screen is the proof. Typing it in works too. The **Waiting** list shows each code's computer name, address and age so you can deny strangers (or **Deny all**); one address can hold at most three waiting codes. The CLI receives a token for this computer only, saves it per hub in `~/.agentbox/control-plane/devices.json` (`0600`; `device.json` keeps the latest login for older tools), points `relay.controlPlaneUrl` at the hub (unless the hub was added first with `hub add`, see [Several hubs](#several-hubs)) and restarts the local hub so its relay drains your `cp` and host-tool requests with it. From then on every command uses that token. It is never sent to a different hub.

**Your commit identity.** On a hub with users a box commits as its owner, so `hub login` sets your
own commit identity on the hub from this computer's global git `user.name` / `user.email` when you
have none (it never touches one you set). Show or change it with `agentbox hub git-identity`
(`--name <name> --email <email>`, `--from-git`, or `--clear`); a device token reaches only its
owner's own identity.

**A computer with no cloud token.** A teammate's computer needs no Hetzner, Vercel or other cloud
token of its own: a create goes to the hub and runs on the hub's credentials, and for a box the hub
manages (`agentbox hub adopt`) `shell`, `attach` and `claude start` ask the hub for the box's state,
and ask the hub to start it when it is down, then connect with the box's own SSH key.

**A computer belongs to whoever approves it**, and acts with that person's role: a member's computer reads what a member reads, an owner's does what an owner does, and a role change applies from its next request. The Devices page has an **Owner** column; everyone sees every computer, an owner can rename and revoke any of them, and everyone else only their own. A computer someone else holds cannot be enrolled by you until it is revoked (the approval answers `409`). If your organization requires two-step sign-in, set it up before you approve a computer.

A device is identified by the computer's machine id, so renaming the computer changes nothing. From the machine that ran `agentbox hub setup` (or `hub expose`), `agentbox hub devices approve <code>` approves without a browser: approving needs a signed-in session, or the hub API key **together with** the admin token that machine holds (that computer then belongs to the hub's first owner). That machine keeps this power after it is enrolled itself: `hub devices approve|revoke|rename` send its API key and admin token, not its device token. The API key alone, which the menu-bar app and other thin clients carry, cannot approve a device, since a device token reads custody. Elsewhere, approve the code on the Devices page.

**Revoking stops a computer's hub access.** Click **Revoke** on the Devices page (or run `agentbox hub devices revoke <id>`): that computer's next request is refused, and every request it holds open — live updates, an attach footer, a log follow, host-reach — is closed at once. `agentbox hub logout` does the same for the computer you are on, and gets its answer before the connection closes; `agentbox hub logout <name>` signs out of one named hub. The hub-wide keys need no rotation.

Computers enrolled before a hub knew owners belong to its first owner after the upgrade (the env admin, else the oldest owner). On a hub with several owners those rows show **check owner** on the Devices page until an owner clicks **Confirm**; if the owner is wrong, revoke the computer and let its person enroll it again.

A device token can do what a computer needs — the API, the live-update stream, host-reach, reading box SSH keys from custody to attach — but it cannot approve, revoke or rename another device (neither can the API key without the admin token), so a stolen one can neither mint itself a spare nor lock out your other computers before you revoke it. If a code claims to be a computer that is already enrolled but did not come with that computer's token, the Devices page warns you before you approve it.

> **Revoking does not take back what the computer already read**
>
> A device token can read box SSH private keys and agent logins from custody — that is how a
> computer attaches to a box directly. Revoking stops **future** hub access; it does not rotate a
> box key or an agent login the computer already fetched. For a lost laptop, also recreate the boxes
> it could reach (or rotate their keys) and sign the agents in again. Automatic key rotation on
> revoke is not built yet.

## Several hubs

A computer can know several hubs: its own, its control box, and hubs other people run. Each has a
name. This computer's own hub is always `local` (reserved). The control box set with `hub set-url`
or `hub login` shows as `remote` until you name it. Named hubs live in `~/.agentbox/hubs.json`
(`0600`), their device tokens in `~/.agentbox/control-plane/devices.json`, one per URL.

```bash
agentbox hub ls                             # * marks the hub in use, and the line under says why
agentbox hub ls --json                      # [{name, url, selected, controlBox, signedIn, onThisMachine}]
agentbox hub add work https://hub.acme.dev  # names: a-z, 0-9 and -, at most 32
agentbox hub login work                     # sign in to a named hub (by name or URL)
agentbox hub login https://x.example --name x   # a new URL becomes the control box, named x
agentbox hub rename work acme               # fixes hub.active / hub.default that named it
agentbox hub rm acme                        # forget it, sign out; refuses local and the control box
agentbox hub logout acme                    # sign out, keep the name
```

`hub login <url>` with a URL you haven't added still makes that hub this computer's control box
(`relay.controlPlaneUrl`), as before. A hub added first with `hub add` is only signed in to, so the
control box stays.

**Choosing the hub.** Every command takes a global `--hub <name>`, before or after the command name
(`agentbox --hub local ls`, `agentbox ls --hub local`). A `--hub` after `--` is passed on to the
box like any other argument. `agentbox git …` and `shell exec` pass unknown options through, so put
`--hub` before the command name there. An unknown name fails with the list of known hubs. The first match picks the hub:

1. `--hub <name>`
2. `hub.default` in this project's config (`agentbox hub use <name> --project`)
3. `hub.default` in the global config
4. `hub.active` in the global config (`agentbox hub use <name>`, what the menu-bar app writes)
5. the control box (`relay.controlPlaneUrl`)
6. `local`

`hub use --clear` (or `--project --clear`) removes the setting. `hub.default` and `hub.active` are
never read from a repo's `agentbox.yaml`. A `hub.default` naming a hub this computer doesn't know is
skipped with a warning; a `--hub` naming one is an error.

Choosing a hub only changes where each command goes. `relay.controlPlaneUrl` still names the
control box, and the local hub and relay keep running on its credentials.

**Limits.** A box asks for host actions (a push with your SSH key, `cp`, host tools, approvals that
need this computer) through your control box. A box on a hub that is not your control box gets no
answer to them yet.

## The menu-bar app follows your config

The macOS menu-bar app talks to the **same hub your CLI uses**. It resolves the hub by shelling
`agentbox hub target --json --all`, so with a control box in use it lists and drives the control
box's boxes (over the hub API key) and streams its live updates; with `local`, it uses this Mac's
hub. Choose another hub in the menu's **Hub** row, in the New Box form's **Hub** row, or in
**Settings > Hubs**, which also renames, removes, signs in to, connects (`hub add` + `hub login` in
Terminal) and creates (`hub setup` in Terminal) hubs. A choice there runs `agentbox hub use`, so the
CLI follows it. After `hub use` in a terminal, click **Refresh** in the menu. You can see (or script)
the resolved target yourself:

```bash
agentbox hub target            # e.g. "hub: remote — https://<ip>.sslip.io"
agentbox hub target --json     # {mode, url, token, onThisMachine} — the seam the tray reads
agentbox hub target --json --all  # every hub you know, the one in use first (+ controlBox)
agentbox hub target --local    # the hub on THIS machine, for the ops that need this filesystem
```

## Credentials and secrets

Custody is the control box's copy of what a box needs. Two kinds travel by different paths:

- **Provider credentials** (Daytona/E2B/Hetzner/Vercel/DO API keys) — the _worker's_ keys, carried by the **deploy** or the **Settings** form (see [Configure cloud providers](#configure-cloud-providers-on-the-control-box)). **Not** moved by `credentials push`.
- **Agent logins** (Claude / Codex / OpenCode) — the _box's_ logins, so hub-created boxes are signed in. This is what `credentials push` moves.

```bash
agentbox hub credentials push        # this computer's logins and keys → the hub (hub boxes log in)
agentbox hub credentials pull         # the hub's copies → ~/.agentbox (e.g. a box refreshed a token)
agentbox hub secrets push [--project]  # a project's .env → custody
agentbox hub custody list [prefix]   # manifest (paths + hashes; values never leave the box)
```

You rarely run `credentials push` by hand: **`agentbox hub setup` pushes your agent logins to the control box on its own** once the deploy is healthy (and reports what went up), so the first hub-created box is never launched signed-out. After that, the push repeats itself **only when a login actually changes** — after `agentbox claude login` refreshes a token, and before _any_ cloud create routed to the hub (`agentbox create`, and `agentbox claude|codex|opencode`). Every push is content-hashed, so an unchanged one sends nothing and stays silent. A push also never replaces a **newer** login: a hub box that refreshed claude's or codex's token has revoked your computer's older copy, so the control box keeps its own (compared by when each token expires). `credentials push` is still there for the manual case, and its `--force` pushes your copy regardless.

### Each person's logins

On a hub with accounts, each person's agent logins are their own. `agentbox hub credentials push`
from your computer stores your default Claude, Codex, OpenCode or Pi login in your own slot, and a
teammate's push stores theirs beside it: the two never overwrite each other, even for the same
agent. Nothing changes on your computer: the CLI sends the same paths it always has (an older CLI
included), and the hub files them under the person the computer belongs to. `credentials pull`
brings back your own login, never a teammate's.

- **Nobody writes another person's login.** Not even an owner or an admin: the hub refuses it.
  The shared API key and admin token (which every member holds for now) act for the hub's first
  owner, and may address any person's slot directly.
- **Every subscription has an owner.** A login added with `agentbox credentials add claude work`,
  a setup token or an API key is the person's who added it (an admin may add one for another
  member). Its owner, or an admin, signs it in, renews it and removes it; anyone else is refused.
  `agentbox credentials` lists your own, with the owner beside each id; an admin sees everyone's.
- **The same name twice.** When a second person adds `work`, theirs is stored as `work_2`, and
  `--account work` from them still means their own.
- **Your default login.** The hub's first owner keeps the agent's `default` login. Everyone else
  has their own default login per agent, listed as "Bob's default" for a person called Bob; `credentials push` from
  your computer fills it. **Make default** (or `PUT /accounts/default`) picks which of your own
  accounts your new boxes use.
- **A box runs on its owner's subscription**, whoever started it: the owner's choice for that
  agent, else their default login, never the hub's or another person's. A box for someone with no
  login for the agent is refused, naming them and the fix (`agentbox hub credentials push` from
  their computer). A box only switches to its owner's accounts, and a reassign moves it onto the
  new owner's (or stops before anything changes when they have none).
- **What a member may do in custody.** Write their own logins and read them back, read the box
  keys they need to reach any box, bake records and the skills library. Project secrets need an
  admin.
- **Upgrading.** A hub that already had accounts gives the logins and named accounts it held from
  before to its first owner (the seeded admin), once, at its first start. A local hub has no
  accounts and works as it always did.
- **Organizations.** Project seeds and secrets of the default organization stay where they were;
  any other organization's are kept apart from them and are not listed to it.

A box's refreshed login only ever lands in an account its owner owns. A login without the fields
that say whose it is (claude's `accountUuid`/`organizationUuid`, codex's `account_id`) is refused,
and a box that holds another login than its account's gets its account's login put back and is
marked on its page until it reports a matching one. To push a stored login into some boxes only:
`agentbox credentials renew claude work --skip-sign-in --box api-fix`.

This keeps everyone's logins in their own place; it is not a wall between members. Everyone in the
organization still holds the shared keys, which read any slot.

### Subscriptions on a remote hub

On a remote hub a subscription belongs to the **hub** (and, on a hub with accounts, to the person
whose computer pushed it), not to the computer that signed it in. Every push hands the hub this computer's default login, each named login (`agentbox credentials add claude work --login`) and each setup token or API key, and the hub keeps them in its own account store. Every enrolled computer, the web **Subscriptions** page and the menu-bar app then see the same list, and any of them can create a box on any entry:

```bash
agentbox credentials                        # the hub's list (--local: this computer's own)
agentbox claude --account work              # resolved on the hub
agentbox credentials rm claude work         # removes it from the hub and from custody
```

- **One subscription, one account.** Two computers signed in to the same subscription (the same Claude or ChatGPT account, read off the login itself, or the same email) become one hub account, whatever each called it. A named login that is the subscription the hub's own default login already runs on goes into that default.
- **Same name, different subscription.** It is never overwritten: the second one is added with a suffix (`work_2`), and the push says so. `--account work` from that computer still means its own `work`; from anywhere else, `work` is the first one.
- **The hub's copy is the live one.** A hub box that renews a login copies it to that account's other boxes, and the hub never takes back an older copy from a computer (whose copy that renewal signed out). Logins are ordered by when their access token expires (Codex's included), so a computer's stale copy never replaces a fresher one. Run `agentbox hub credentials pull` to bring the hub's current logins back to this computer, and `agentbox credentials renew claude work` to sign in again here and push the new login to every box on it.
- **A shared setup token or API key has one owner.** When two computers push the same token it becomes one hub account, and after that only the computer whose push last set it can change it by pushing a new one, so an old copy on the other computer never puts the old token back. A token replaced on the hub itself (`agentbox credentials add claude ci --replace` with the hub configured, or the Subscriptions page) is changed by no push.
- **Each computer pushes only its own accounts.** A computer signed in with its own device token (`agentbox hub login`) cannot import accounts as another computer; the hub answers `403`.
- **Removed on the hub stays removed.** After `credentials rm` against the hub, the next automatic push from a computer that still holds the account does not bring it back; `agentbox hub credentials push --force` does.
- **A create never starts signed out.** A box whose account the hub cannot seed (it does not have it, or has no login for it) fails before anything is cloned or built, with the reason. So does a box the hub starts the agent in itself (a background `-i` run, a web-UI create) on the default account when the hub holds no login for that agent; a box you attach to from your computer can still be signed in from inside. With no account chosen, a create uses the hub's own default (**Make default** on the Subscriptions page), then the default login.

Custody also keeps itself current from the other direction: a Claude refresh **rotates the refresh token**, so the moment a box refreshes, every older copy is dead rather than merely expired. When a hub-created box refreshes its own token, the control box records the new one in custody, and a create never replaces a credential with an older one. That combination is what keeps a box you create hours later from coming up signed-out.

## How it stays safe

- **Boxes never receive a git credential** — a box runs `git push`, the hub pulls the branch out as a git bundle and does the real push with its own token, which stays on the control box. A compromised box can't exfiltrate a token that was never there.
- The token is repo-scoped, not branch-scoped, so the push gate **auto-approves only `agentbox/*` branches**; any other branch needs your approval.
- The hub gates its admin and box-creation endpoints on a constant-time admin bearer, fail-closed, and the web UI on an email/password login — set at deploy time. Other computers use per-device tokens from `agentbox hub login`, each revocable on its own.

> **SSH keys leave your PC when a control box is configured**
>
> For an SSH provider (hetzner / DigitalOcean), a box you create from your PC mints its private key
> **on your PC** — but if a control box is configured, a **copy is auto-pushed to the control box's
> custody** so the hub/mobile can also reach the box. Custody stores it `0600` but **not encrypted
> at rest**, so the key's safety equals the control box's safety. If you'd rather keep PC-created
> box keys only on your PC, there's no opt-out flag yet.

See [sync and git](sync-and-git.md) for the laptop-relay credential model, the [hub](hub.md) page for the local Web UI, and the cloud providers ([e2b](e2b.md), [daytona](daytona.md), [hetzner](hetzner.md), [vercel](vercel.md)) for how each box is provisioned.
