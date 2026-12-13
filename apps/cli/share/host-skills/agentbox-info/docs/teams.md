<!-- Generated from apps/web/content/docs/(scale)/teams.mdx by scripts/gen-skill-docs.mjs. Do not edit by hand. -->

# Work as a team on one hub

Invite colleagues to your control box, give each person their own computers, subscriptions and git identity, and hand boxes and tasks between people.

A [control box](deployed-hub.md) (a deployed hub, or your own machine after
`agentbox hub expose`) has **users**. The person who deploys it is its first owner, and everyone else joins
through an invitation. From then on every box has an owner: it runs on that person's
subscription, commits as them, gets their skills, and only they attach to it. Everyone in the
organization can see and work on every box, and any member can hand a box or a task to someone else.

This page walks through it from the deployer's side: invite a colleague, let them enroll their
computer, start a box for them, take it over, and remove them. The details live in the reference
sections it links to.

> **Members are trusted**
>
> Everyone in the organization holds the hub's shared keys, and a member who uses the admin token
> can bypass the attach rule and read any person's custody slot, so only invite people you would
> give your hub's keys to.

## Before you start

- A hub with users: [deploy one](deployed-hub.md#deploy-the-control-box) (`agentbox hub setup`)
  or run `agentbox hub expose` on a machine you own. Both seed one admin account, the
  organization's owner.
- The hub on `localhost` that `agentbox` starts on your laptop has **no users**. Nothing on this
  page applies to it: it answers with a token, boxes have no owner, and anyone holding the token
  attaches to any box. See [The localhost hub](#the-localhost-hub).

## Invite someone

Sign in to the hub as the owner and open **Team > Members > Invite**. Enter their email, pick a
role and a team, and choose how long the link works (1, 7 or 30 days). The hub sends no email:
copy the link it shows you (only once) and send it yourself. They open it, choose a name and a
password, and are signed in. There is no sign-up page; an invitation is the only way in.

| Role   | What they do                                                                                                          |
| ------ | --------------------------------------------------------------------------------------------------------------------- |
| Owner  | Everything, including roles, the two-step requirement and everyone's computers.                                       |
| Admin  | Projects, settings, anyone's subscriptions; invites and removes admins and members.                                   |
| Member | Creates boxes and works on every box, reassigns them, answers approvals, keeps their own subscriptions and computers. |

Only an owner changes roles. The full rules, teams, two-step sign-in and passkeys are in
[Members, teams and invitations](deployed-hub.md#members-teams-and-invitations); the API is
[`/invitations` and `/members`](api.md#organization-members-and-invitations).

## Each person enrolls their own computer

Your colleague's laptop gets its own revocable token, never a copy of the hub's keys:

```bash
agentbox hub login https://hub.example.com
```

It prints a link and a code. They open the link, sign in as themselves and approve the code. The
computer then belongs to them and acts with their role: a member's laptop can do what a member
can do. The token lands in `~/.agentbox/control-plane/device.json` and every command on that laptop
uses it. When they have no commit identity on the hub yet, `hub login` sets it from that laptop's
global git config (see [Git identity and GitHub](#git-identity-and-github)).

**Settings > Devices** lists every computer with its owner. Each person renames and revokes their
own; an owner can revoke anyone's. From the CLI:

```bash
agentbox hub devices list
agentbox hub devices revoke <id>
```

A revoked computer's next request is refused. See
[Using the hub from another computer](deployed-hub.md#using-the-hub-from-another-computer).

## Whose subscription a box runs on

Each person's agent logins are their own. `agentbox hub credentials push` from your colleague's
laptop stores their Claude, Codex, OpenCode or Pi login in their own slot on the hub. A setup token
or an API key added with `agentbox credentials add` belongs to whoever added it.

Names are per person. When your colleague adds `claude work` and you already have a `claude work`,
theirs is stored as `claude work_2`: `credentials add` prints the stored name, `credentials list`
and the removal preview show it, and `--account work` still finds theirs for them.

A new token for a setup token or API key (`agentbox credentials renew claude work`, or
`credentials add --replace`) is written into every running box on it at once; each agent uses it
from its next start. `credentials renew claude work --skip-sign-in --box <box>` restarts that box's
agent on it now, and so does `agentbox credentials switch <box> claude work` on a box already on
it. A paused box keeps its agent, and the old token with it, until it is resumed and restarted.

**A box runs on its owner's subscription**, whoever started it: the owner's chosen account for
that agent (**Make default** on the Subscriptions page), else their default login. It never uses
the hub's login or another person's. A box for someone who has no login for its agent is refused
before anything is built, with the command they need to run. The box page's **Running as** card
names the subscription each agent runs on. Details: [Each person's
logins](deployed-hub.md#each-persons-logins).

## Starting a box for someone else

A box you create is yours. To create one for a colleague, pick them in **Run for** on **New box**,
or:

```bash
agentbox create --owner <user-id|email>
agentbox claude --owner ada@example.com      # also codex, opencode, pi, openclaw
```

The box is theirs (its **owner**), and you are recorded as its **creator**. Both show on the box
page, in `agentbox ls` (the OWNER column) and in the API (`owner`, `createdBy`). The hub refuses a
user who is not in the organization. A box a manager session creates belongs to the manager's
owner, and a clone belongs to its source's owner. An agent command with `--owner` builds the box on
the hub and does not attach you to it: its owner starts the agent with `agentbox <agent> attach
<box>`. It refuses a create it would build on your computer (a docker box, no control box, a
`--resume` run), which would make the box yours. See [Who a box belongs
to](deployed-hub.md#who-a-box-belongs-to).

## Only the owner attaches; anyone can reassign

Every member can start, stop, push from and destroy every box, but only its owner opens a
terminal on it. `attach`, `shell`, `open`, `code` and the agent commands ask the hub first, and
anyone else is told whose box it is:

```text
box api-fix is assigned to Ada; run `agentbox assign api-fix` to take it
```

To work in it, take it:

```bash
agentbox assign api-fix                 # make it yours
agentbox assign api-fix --to <user-id>  # hand it to someone else
```

or **Assign** on the box page. Any member may reassign any box, and the activity log records who
did it. A reassign is a job of steps, and nobody attaches until it has finished:

- **Owner.** The box becomes the new owner's.
- **Detach.** Whoever was attached is detached.
- **Skills.** The box gets the new owner's own skills and drops the previous owner's (the team's
  stay).
- **Subscriptions.** Each agent moves onto the new owner's account. The previous owner's login
  leaves the box: another login overwrites it, and a move onto an API key or a setup token deletes
  the login file. When the new owner has no login for one of the box's agents, or a cloud box that
  must lose a login file is not running, the reassign stops before anything changes and says so.
- **Git identity.** The box's commits move to the new owner's identity (a box that is not running
  keeps the old one: start it and reassign again).
- **Box instructions.** The box's system prompt drops the previous owner's
  [own instructions](configuration.md#your-own-box-instructions) and takes the new owner's, or
  none (a box that is not running stops here too). Each person keeps their own text, and a box only
  ever carries its owner's.

When a step fails after the owner has moved, the box can still run on the previous owner's
subscription. The hub keeps it in that state, a hub restart included: `agentbox ls` shows
`(assign incomplete)` next to the owner, the box page names the failed step, and nobody attaches.
Only the hub's operator key can still attach, to repair the box. Fix the cause, then run the same
`agentbox assign` again, or **Assign** to the same person on the box page. That runs the failed
steps again. Assigning it to someone else runs the whole reassign again from the previous owner.

A move onto an API key or a setup token restarts the agent with the new token. For Claude, the key
is approved in the box first, so Claude does not stop to ask whether to use it.

After a reassign, the box's file copies and host tools go to the new owner's computers. A box
created for someone through the API or the web UI has no creating computer, so its copies go to its
owner's computers from the start; a computer that is not the one the box was created from asks
before every copy (see [With several computers](deployed-hub.md#with-several-computers)).

## Approvals

An approval (a destructive push, a file copy to a computer) goes to the box's owner first: the
Approvals page, `agentbox hub approvals` and the menu-bar app list your own boxes' approvals first,
then the ones **Waiting on teammates**, each naming the box's owner. Any member may answer any
approval, and the activity log records who did.

## Git identity and GitHub

**Commits.** A box commits as its owner: the identity in **My profile > Account > Commits** (also
`PUT /api/v1/me/git-identity`, or from an enrolled computer `agentbox hub git-identity --name <name>
--email <email>`), else the owner's name with the noreply address of their linked
GitHub account. `agentbox hub login` sets it from the computer's git config when it is empty. A box the owner creates from their own computer commits as that computer's git
config. When the owner has neither, a create for them fails and says whose identity is missing.
See [Who the box commits as](deployed-hub.md#who-the-box-commits-as).

**GitHub.** For a team, give the hub a [GitHub App](deployed-hub.md#github-for-a-team-the-github-app):

- Clone, fetch and push use the App's installation token for that one repo.
- Each person links their own GitHub under **My profile > GitHub > Link GitHub** (a device code).
  PRs, comments and `gh` in their boxes then run as them, so they are the PR author. Without a
  link they run as the App, and the PR body ends with `Opened for @<login> by agentbox.`
- A box never uses another person's GitHub login.

**Git accounts.** Without the App, the hub reaches GitHub through git accounts: a token that serves
the repos of the owners it lists. `agentbox hub git-account add --owner <org>` adds one. The token
`hub setup` was given becomes an account of its own (source `hub-default`) on a hub with users,
listed by `agentbox hub git-account ls`. On a hub with two or more members the hub never extends
that account to a new owner by itself: a teammate's repo that no account or App installation
serves fails the create and names the fix. See [Repos only another GitHub account can
read](deployed-hub.md#repos-only-another-github-account-can-read).

## Tasks for another person

A workspace task is on one person's list. Anyone can put a task on a colleague's list:

```bash
agentbox tasks add "Review the retry PR" --for ada@example.com
agentbox tasks add "Fix the flaky test" --for Ada   # a display name, when only one member has it
agentbox tasks update T-12 --for <user-id>     # move it
agentbox tasks list --for-me                   # your own list
```

The task's **assignee** is that person and its **author** is you (the workspace timeline's
`task.created` row names you too), and the assignee's live-update
stream gets a `task.assigned` event. A task runs as its assignee, so it goes only to a box of theirs: their own
manager session picks it up, and `--tasks` on a create refuses a teammate's task before anything is
built. A box created for someone else's task shows the task's author as `triggeredBy`. On a
member's page, **New task** does the same from the web. See [Tasks](api.md#tasks) and
[`agentbox tasks`](cli.md).

## Removing someone

**Remove** on **Team > Members** first shows everything it will do, then runs as a job:

1. Their computers are revoked, their browsers signed out and their invitations cancelled. Their
   account is deactivated, not deleted, so history, transcripts, activity and commits keep their
   name.
2. Their subscriptions are deleted from the hub, then their logins are removed from every box
   that ran on them.
3. Their GitHub link and the git accounts they added are removed.
4. Their boxes and managers are stopped and left with **no owner**, never destroyed. Reassign
   each one or destroy it. Their open tasks are listed. A stopped Hetzner or E2B box shows as
   `paused` in `agentbox ls`, because on those providers a stop and a pause are the same thing.
   A box that ran on one of their deleted accounts shows `none` in the SUBSCRIPTION column until
   it is reassigned.

Removing an owner or an admin ends **waiting for the key rotation**: they may have held the hub's
shared keys (the API key and admin token in the deploying machine's `control-plane.env`), so run
`agentbox hub update --rotate-keys` on the machine that deployed the hub, then confirm on the
Members page. A member's removal ends at once: a member's computers held only their own device
tokens, which step 1 revoked. If you gave a member `~/.agentbox/control-plane` yourself, rotate the
keys anyway. Full details: [Removing someone](deployed-hub.md#removing-someone).

## Testing a team hub

To test a hub with several people without typing their passwords, turn on one-time sign-in links
and mint one for each person on the computer that deployed the hub:
`agentbox hub sign-in-link <email>`. They are off by default, and anyone holding the hub's admin
credential can use them to become any member. See
[Sign-in links for testing](deployed-hub.md#sign-in-links-for-testing).

## The localhost hub

The hub on your laptop (`agentbox hub`, on `127.0.0.1:8787`) has no users and none of this
applies: it answers to its token, boxes have no owner or creator, `assign` has nothing to do, any
holder of the token attaches, and the box's git identity comes from your own git config. Moving to
a team means deploying a control box or running `agentbox hub expose`; your boxes on the localhost
hub stay where they are.
