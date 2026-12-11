/* Every AgentBox screen under shots/, and how it was taken.
   `pnpm screens` turns this file into the gallery (screens/index.html) and
   checks it against the files; `pnpm screens retake [id or prefix]` runs the
   `shoot` commands again. See README.md.

   One entry per screen. A screen with several pictures (a menu, then the same
   menu with a submenu open) is one entry with several `files`, in order.

     id        "<surface>/<name>", used in links: index.html#<id>
     title     what the screen is called in the gallery
     topic     one of TOPICS: the gallery's sections
     what      one line on what it shows
     files     the pictures, under shots/ (or `docs:` + a path under
               apps/web/public/screenshots/), each with its `state` and the
               `shoot` command that takes it again. A file's scenario
               (fixtures/scenarios.mjs) is its shoot's `--scenario`, default
               full, and its name carries it: hub/skills.png is full,
               hub/skills.simple.png is simple. A file may have its own
               `check`; one starting "Not taken yet" may be missing.
     cover     which of `files` the gallery shows first (default 0)
     social    defaults for `pnpm export`: { title, crop: [x, y, w, h] in image pixels, kind }

   Where it is in the product:
     from      the id of the screen you come from (none: a place you start at)
     via       what you click or do there to get here

   How it was taken:
     setup     the environment, from setups.mjs
     url       the page or command
     edits     everything that differs from what the product shows on its own
     notes     what is uncertain, and what will differ on a new run
     check     a warning shown in red: read it before posting the picture

   All data is the made-up Acme company in fixtures/acme.mjs (and, for the
   tray, the same story in the tray's own fixture mode). */

/* The scenario a shoot command takes its picture in. */
const scenarioOf = (shoot) => / --scenario (\S+)/.exec(shoot)?.[1] ?? "full";

/* A hub page: the fixture hub, 1440x900 @2x, light theme. */
const hub = ({ files, ...entry }) => ({
  topic: "Web hub",
  setup: "fixture-hub",
  url: files[0].shoot.split(" ")[3],
  ...entry,
  files: files.map((f) => ({ ...f, file: f.shoot.split(" ")[2], scenario: scenarioOf(f.shoot) })),
});

/* A page of the hub with users: the fixture hub --team, signed in as Maya
   (or signed out, for the sign-in and invitation pages). */
const team = (entry) => hub({ topic: "Web hub: team and sign-in", setup: "fixture-hub-team", ...entry });

/* A tray screen: AgentBoxE2E.app --fixtures, captured window by window. */
const tray = ({ files, ...entry }) => ({
  topic: "macOS tray",
  setup: "fixture-tray",
  ...entry,
  social: { kind: "cutout", ...entry.social },
  files: files.map((f) => ({ ...f, file: f.shoot.split(" ")[2], scenario: scenarioOf(f.shoot) })),
});

/* A CLI screen: the real CLI in a PTY, drawn into a terminal window. */
const cli = ({ files, ...entry }) => ({
  topic: "CLI",
  setup: "fixture-cli",
  url: "agentbox " + files[0].shoot.split(" -- ")[1],
  ...entry,
  social: { kind: "cutout", ...entry.social },
  files: files.map((f) => ({ ...f, file: f.shoot.split(" ")[2], scenario: scenarioOf(f.shoot) })),
});

export const TOPICS = ["Web hub", "Web hub: skills and accounts", "Web hub: team and sign-in", "Public site", "macOS tray", "CLI", "From the docs"];

export const SCREENS = [
  /* ======== Web hub ======== */

  hub({
    id: "hub/dashboard",
    title: "Hub dashboard: the overview",
    what: "The overview a hub opens on: KPIs for today, \"Your day\" lanes of the last 12 hours, Live now, Recent activity, Shipped this week, Needs a hand, and every box in a table with facets. Light and dark.",
    files: [
      { state: "light", shoot: "pnpm shoot hub/dashboard.png / --full" },
      { state: "dark", shoot: "pnpm shoot hub/dashboard-dark.png / --full --dark" },
      { state: "light", shoot: "pnpm shoot hub/dashboard.simple.png / --full --scenario simple" },
      { state: "dark", shoot: "pnpm shoot hub/dashboard-dark.simple.png / --full --dark --scenario simple" },
      { state: "an approval waiting", shoot: "pnpm shoot hub/dashboard.simple-approval.png / --full --scenario simple-approval" },
    ],
    notes: ["The KPIs, lanes and Shipped this week come from GET /api/v1/usage/stats and /api/v1/activity, generated in fixtures/activity.mjs: six weeks of Acme sprints run through the real buildUsageStats."],
    social: { title: "Every coding agent in its own box", crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/boxes",
    title: "Your boxes, by project",
    what: "The dashboard's box table grouped by project: running, paused, creating, failed and stopped boxes on docker, vercel, hetzner and e2b, with tokens and context use.",
    from: "hub/dashboard",
    via: "By project, above the box table",
    files: [{ shoot: "pnpm shoot hub/boxes.png / --click 'text=By project' --scroll-to 'h2:text-is(\"Your boxes\")'" }],
  }),
  hub({
    id: "hub/sidebar-collapsed",
    title: "The collapsed sidebar rail",
    what: "The dashboard with the sidebar folded to its icon rail.",
    from: "hub/dashboard",
    via: "The sidebar button left of the breadcrumbs (remembered per browser)",
    files: [
      { shoot: "pnpm shoot hub/sidebar-collapsed.png / --storage hub-sidebar=collapsed" },
      { shoot: "pnpm shoot hub/sidebar-collapsed.simple.png / --storage hub-sidebar=collapsed --scenario simple" },
    ],
    edits: ["The collapsed state is set in localStorage (hub-sidebar=collapsed) before the page loads, as the toggle would."],
  }),
  hub({
    id: "hub/box-detail",
    title: "Box detail",
    url: "/boxes/<box id>",
    what: "One box: status, git, services, the skills it holds, access links and its approvals.",
    from: "hub/dashboard",
    via: "Click a box row",
    files: [
      { shoot: "pnpm shoot hub/box-detail.png /boxes/7f3a9c21b8d4 --full" },
      { state: "checkout-copy, working", shoot: "pnpm shoot hub/box-detail.simple.png /boxes/c41e07a95b2f --full --scenario simple" },
    ],
    social: { crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/account-switch",
    topic: "Web hub: skills and accounts",
    title: "Switching a box to another account",
    url: "/boxes/<box id>",
    what: "The box page's account row: a selector of the agent's accounts (each with its kind, and a note at its limit) and the box's recent switches. A switch writes the new login into the box's own credential file and the agent keeps running.",
    from: "hub/dashboard",
    via: "Click a box row, then the Details card at the bottom",
    files: [{ shoot: "pnpm shoot hub/account-switch.png /boxes/a3c9e61d20f4 --full" }],
    social: { title: "Move a box to another subscription; the conversation carries on" },
  }),
  hub({
    id: "hub/project",
    title: "Project page",
    url: "/projects/<project id>",
    what: "A project's boxes, its seed in custody and its service bot with backups.",
    from: "hub/dashboard",
    via: "Click a project in the sidebar",
    files: [{ shoot: "pnpm shoot hub/project-detail.png /projects/fx-payments-worker --full" }],
    social: { crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/create-box",
    title: "Create a box",
    url: "/projects/<project id>, then Create box",
    what: "The create modal over a project page: provider, agent, account and first prompt.",
    from: "hub/project",
    via: "Create box",
    files: [{ shoot: "pnpm shoot hub/create-box.png /projects/fx-payments-worker --click text=Create\\ box" }],
    notes: ["The modal opens over the project page; the click is the first \"Create box\" button on the page."],
  }),
  hub({
    id: "hub/approvals",
    title: "Approvals",
    what: "Host actions boxes asked for, waiting on a yes: a shell command on the host and a git push.",
    from: "hub/dashboard",
    via: "Approvals in the sidebar, or View all on the banner",
    files: [
      { shoot: "pnpm shoot hub/approvals.png /approvals" },
      { state: "one gh pr create", shoot: "pnpm shoot hub/approvals.simple-approval.png /approvals --scenario simple-approval" },
    ],
  }),
  hub({
    id: "hub/usage",
    title: "Usage: work, side by side",
    what: "The Work view of the last 30 days: the hero sentence, KPIs, the busiest day's Gantt, boxes at once, tokens per day, the 30-day activity grid, providers, lines changed, Recently merged and the leaderboard.",
    files: [
      { shoot: "pnpm shoot hub/usage.png /usage --full" },
      { shoot: "pnpm shoot hub/usage.simple.png /usage --full --scenario simple" },
    ],
    notes: ["Generated by fixtures/activity.mjs through the real buildUsageStats; the session lanes named session:… are the host sessions, as the hub names them."],
    social: { title: "What your agents did side by side, and what they shipped", crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/usage-ai",
    title: "Usage: AI usage",
    what: "The AI usage view: tokens by day, agent, subscription, box and model, with the Subscription filter.",
    from: "hub/usage",
    via: "AI usage, in the page header",
    files: [
      { shoot: "pnpm shoot hub/usage-ai.png /usage --click 'text=AI usage' --full" },
      { shoot: "pnpm shoot hub/usage-ai.simple.png /usage --click 'text=AI usage' --full --scenario simple" },
    ],
    social: { title: "Where the tokens went, per box and per account", crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/usage-activity",
    title: "Usage: the 30-day activity grid and Recently merged",
    what: "Two cards of the Usage page on their own: a square per day of the last 30, darker for more work, and the last pull requests the agents landed, with titles and line counts.",
    from: "hub/usage",
    files: [
      { state: "activity grid", shoot: "pnpm shoot hub/usage-activity.png /usage --el .wall-card" },
      { state: "Recently merged", shoot: "pnpm shoot hub/usage-merged.png /usage --size 1800x900 --el '.card:has(h2:text-is(\"Recently merged\"))'" },
    ],
    social: { title: "Six weeks of sprints, one square a day" },
  }),
  hub({
    id: "hub/share-dialog",
    title: "Share the Usage page",
    what: "The Share dialog: the link it will make, a Page preview of exactly what is published (numbers only, no repo, box or session names), the name to show, and the shares made before. JSON shows the body that is posted.",
    from: "hub/usage",
    via: "Share, in the page header",
    files: [
      { state: "Page preview", shoot: "pnpm shoot hub/share-dialog.png /usage --size 1440x1100 --click 'button:text-is(\"Share\")' --wait 500" },
      { state: "JSON preview", shoot: "pnpm shoot hub/share-json.png /usage --size 1440x1100 --click 'button:text-is(\"Share\")' --click 'text=JSON' --wait 500" },
      { state: "Page preview", shoot: "pnpm shoot hub/share-dialog.simple.png /usage --size 1440x1100 --click 'button:text-is(\"Share\")' --wait 500 --scenario simple" },
    ],
    edits: ["The fixture hub answers POST /api/v1/usage/share itself: the preview comes from the real toShare(), and nothing is ever posted to agent-box.sh."],
    social: { title: "Share what your agents shipped, without the code" },
  }),
  hub({
    id: "hub/files",
    title: "Files: what the hub holds for boxes",
    what: "Project files per project, agent logins per account, the skills library, bakes and box keys, with size and last update; metadata only.",
    files: [{ shoot: "pnpm shoot hub/files.png /settings/files --full" }],
  }),
  hub({
    id: "hub/devices",
    title: "Devices: the PCs enrolled on this hub",
    what: "Five enrolled machines, a revoked one, and an enrollment code waiting for approval. A local hub has no users, so no owners.",
    files: [{ shoot: "pnpm shoot hub/devices.png /settings/devices --full" }],
  }),
  hub({
    id: "hub/settings",
    title: "Settings: General (providers)",
    what: "Docker, Hetzner and Vercel ready; E2B, Daytona and DigitalOcean not set up. Below them, what the hub does when a box's subscription hits its limit: ask, or switch on its own.",
    files: [{ shoot: "pnpm shoot hub/settings.png /settings --full" }],
  }),
  hub({
    id: "hub/system",
    title: "System: hub version, bakes and the box image",
    what: "The hub's own state: version, deploy record, which provider bases are baked, the docker image.",
    files: [{ shoot: "pnpm shoot hub/system.png /settings/system --full" }],
  }),

  /* ======== Web hub: skills and accounts ======== */

  hub({
    id: "hub/skills",
    topic: "Web hub: skills and accounts",
    title: "Skills library",
    what: "The hub-owned skills library next to this machine's skills: git, marketplace, linked-folder and uploaded skills, every sync state (same, only on Hub, only on the PC, differs), two updates waiting for approval, and sql-style skipped.",
    files: [
      { shoot: "pnpm shoot hub/skills.png /settings/skills --full" },
      { state: "all in sync", shoot: "pnpm shoot hub/skills.simple.png /settings/skills --full --scenario simple" },
      { state: "the Mac is newer", shoot: "pnpm shoot hub/skills.simple-skill-behind.png /settings/skills --full --scenario simple-skill-behind" },
      { state: "new on the Hub", shoot: "pnpm shoot hub/skills.simple-skill-new.png /settings/skills --full --scenario simple-skill-new" },
    ],
    social: { title: "One skills library for every box" },
  }),
  hub({
    id: "hub/skills-update",
    topic: "Web hub: skills and accounts",
    title: "Review a skill update",
    what: "The update dialog of a library skill: the file diff between the current and the pending version, and the secret scan.",
    from: "hub/skills",
    via: "Review update on a skill with an update waiting",
    files: [{ shoot: "pnpm shoot hub/skills-update.png /settings/skills --size 1440x1500 --click text=Review\\ update" }],
    notes: ["Taken 1500px tall: at 900 the dialog squeezes each file panel."],
  }),
  hub({
    id: "hub/subscriptions",
    topic: "Web hub: skills and accounts",
    title: "Subscriptions: plans and keys",
    what: "Logins and setup tokens grouped by Anthropic and OpenAI Codex, plus API keys: each card with its Name, tier, the Default badge, boxes, one meter per limit window the plan reports, and an amber note at the limit.",
    files: [
      { shoot: "pnpm shoot hub/subscriptions.png /settings/subscriptions --full" },
      { shoot: "pnpm shoot hub/subscriptions.simple.png /settings/subscriptions --full --scenario simple" },
    ],
    social: { title: "Several Claude and Codex accounts, with their plan limits", crop: [0, 0, 2880, 1800] },
  }),
  hub({
    id: "hub/quota-meter",
    topic: "Web hub: skills and accounts",
    title: "Quota meter in the top bar",
    what: "The two subscriptions in use closest to a limit, one bar per window; the card lists every in-use subscription's windows and resets.",
    via: "Hover or click the meter at the right of the top bar.",
    files: [
      { shoot: "pnpm shoot hub/quota-meter.png / --click button[aria-haspopup=dialog] --wait 300" },
      { shoot: "pnpm shoot hub/quota-meter.simple.png / --click button[aria-haspopup=dialog] --wait 300 --scenario simple" },
    ],
    social: { title: "Every plan limit, one glance from any page" },
  }),

  /* ======== Web hub: team and sign-in ======== */

  team({
    id: "hub/signin",
    title: "Sign in",
    what: "The sign-in page of a hub with user accounts (a control box): email and password.",
    files: [{ state: "signed out", shoot: "pnpm shoot hub/signin.png /signin --team --signed-out" }],
  }),
  team({
    id: "hub/invite-accept",
    title: "Accept an invitation",
    what: "What an invitation link opens: who invited whom, to which organization and team, as which role, until when; then a name and a password.",
    from: "hub/invitations",
    via: "Open the link the invite dialog made",
    files: [{ state: "signed out", shoot: "pnpm shoot hub/invite-accept.png /invite/fx-invite-sam-3k9q7m2x4p8w --team --signed-out" }],
    notes: ["/signin/invite/<token> renders the same page (kept for links that went through the sign-in redirect), so it has no picture of its own."],
  }),
  team({
    id: "hub/dashboard-team",
    title: "Hub dashboard on a hub with users",
    what: "The overview as the owner sees it: an approval from Jonas's box, Live now with each box's owner, the Team section of the sidebar and the signed-in person at its foot.",
    files: [{ shoot: "pnpm shoot hub/dashboard-team.png / --team" }],
  }),
  team({
    id: "hub/boxes-team",
    title: "Team boxes with the Owner column",
    what: "Every box in the organization with its owner (\"you\" for Maya's), the Mine / Team switch, and the facets.",
    files: [
      { shoot: `pnpm shoot hub/boxes-team.png / --team --size 1800x1100 --scroll-to 'h2:text-is("Team boxes")'` },
      { shoot: `pnpm shoot hub/boxes-team.simple.png / --team --size 1800x1100 --scenario simple --scroll-to 'h2:text-is("Team boxes")'` },
    ],
    notes: ["Taken 1800 wide: at 1440 the Owner column squeezes the Task column to a few characters."],
  }),
  team({
    id: "hub/box-owner",
    title: "A box page: its owner and Assign",
    what: "Theo's box, created by Maya: the Running as card (his subscription, git identity and GitHub login), who may attach, and Assign to reassign it.",
    from: "hub/boxes-team",
    via: "Click a box someone else owns",
    files: [
      { shoot: "pnpm shoot hub/box-owner.png /boxes/2b98d6f1e0a7 --team --full" },
      { shoot: "pnpm shoot hub/box-owner.simple.png /boxes/2b98d6f1e0a7 --team --full --scenario simple" },
    ],
  }),
  team({
    id: "hub/box-account-switch",
    title: "Switch a box to another subscription",
    what: "Maya's box on claude/work, with claude/personal picked in the claude account row of Details and Switch ready.",
    from: "hub/boxes-team",
    via: "Open one of your boxes, pick another account in Details",
    files: [{ shoot: `pnpm shoot hub/box-account-switch.png /boxes/c41e07a95b2f --team --size 1440x1000 --scroll-to 'text="Running as"' --select 'select[aria-label="claude account"]=personal'` }],
    edits: ["The shoot picks personal in the select; nothing is switched."],
    notes: ["The select is narrow in the Details card, so the option reads \"personal · lo…\"."],
  }),
  team({
    id: "hub/members",
    title: "Members",
    what: "Four people with their roles (owner, admin, member), teams, second-factor state and when they joined.",
    files: [{ shoot: "pnpm shoot hub/members.png /settings/members --team --full" }],
  }),
  team({
    id: "hub/member-page",
    title: "A member's page",
    what: "Theo, an admin: what a box started as him gets (subscriptions, skills, git identity, GitHub login), then his boxes, past sessions and open tasks.",
    from: "hub/members",
    via: "Click a member",
    files: [{ shoot: "pnpm shoot hub/member-page.png /members/b034868a17ffede95ba8c7e061cff1d6 --team --full" }],
  }),
  team({
    id: "hub/invitations",
    title: "Invitations and the invite dialog",
    what: "The pending invitation (sam@example.com, Mobile team), then Invite member: the dialog, and the one-time link it makes.",
    files: [
      { state: "pending", shoot: "pnpm shoot hub/invitations.png /settings/invitations --team" },
      { state: "the link", shoot: `pnpm shoot hub/invite-dialog.png /settings/invitations --team --click 'button:has-text("Invite member")' --fill 'input[type=email]=sam@example.com' --click 'button:has-text("Create invitation")'` },
    ],
    notes: ["The link carries the fixture hub's own address, 127.0.0.1:3127."],
  }),
  team({
    id: "hub/teams",
    title: "Teams",
    what: "The Default team with everyone, Commerce and Mobile, with Add member, Rename and Delete.",
    files: [{ shoot: "pnpm shoot hub/teams.png /settings/teams --team --full" }],
  }),
  team({
    id: "hub/organization",
    title: "Organization",
    what: "The organization's name and the two-step sign-in policy, listing the two members with no second step yet.",
    files: [{ shoot: "pnpm shoot hub/organization.png /settings/organization --team --full" }],
  }),
  team({
    id: "hub/devices-team",
    title: "Devices on a hub with users",
    what: "Maya's two PCs (\"you\"), Theo's and Priya's, a CI runner, a revoked iMac, and build-server waiting for its code to be approved.",
    files: [{ shoot: "pnpm shoot hub/devices-team.png /settings/devices --team --full" }],
  }),
  team({
    id: "hub/subscriptions-team",
    title: "Subscriptions by owner",
    what: "Maya's own claude/work and claude/personal with their limit meters, then Priya's and Theo's, as the owner sees them.",
    files: [
      { shoot: "pnpm shoot hub/subscriptions-team.png /settings/subscriptions --team --full" },
      { shoot: "pnpm shoot hub/subscriptions-team.simple.png /settings/subscriptions --team --full --scenario simple" },
    ],
  }),

  /* ======== Public site ======== */

  {
    id: "web/share-page",
    topic: "Public site",
    title: "A shared Usage page on agent-box.sh",
    what: "What a Share publishes: the Usage page's numbers under the name typed, with no repository, box or session names.",
    from: "hub/share-dialog",
    via: "Share, then open the link",
    setup: "web-dev",
    url: "/s/example",
    files: [{ file: "web/share-page.png", shoot: "pnpm shoot web/share-page.png /s/example --base http://127.0.0.1:3140 --full --hide nextjs-portal" }],
    notes: ["/s/example draws the usage-view design fixture (November, 26 days in), not the Acme numbers of the hub screens."],
    social: { kind: "page", title: "Share what your agents shipped", crop: [0, 0, 2880, 1800] },
  },

  /* ======== macOS tray ======== */

  /* The setup wizard reads no scenario data (canned system check, providers and folders in
     fixture mode), so its three steps are taken once; the menu it hands off to and the New Box
     card do differ, so those have a simple picture too. */
  tray({
    id: "tray/setup-welcome",
    title: "Tray setup: Welcome",
    what: "The setup wizard's first step: what AgentBox does in three cards, the System check (Docker, git and gh, sshfs, Portless) and the Open at Login switch.",
    via: "Opens on its own the first time the app runs, or Finish Setup… in the menu",
    files: [{ shoot: "pnpm shoot:tray tray/setup-welcome.png --setup welcome" }],
    notes: ["Fixture mode fills the System check with canned rows; the wizard looks the same in every scenario."],
  }),
  tray({
    id: "tray/setup-provider",
    title: "Tray setup: Provider",
    what: "Where boxes run: Docker recommended on top, then a card per cloud provider (Daytona, Hetzner, Vercel, E2B, DigitalOcean, Remote Docker) with its strength and whether its image is ready or how long the bake takes.",
    from: "tray/setup-welcome",
    via: "Get started",
    files: [{ shoot: "pnpm shoot:tray tray/setup-provider.png --setup provider" }],
    notes: ["shoot:tray switches Open at Login off before Get started, so the fixture app is never registered as a login item; that switch is on the Welcome step only."],
  }),
  tray({
    id: "tray/setup-project",
    title: "Tray setup: Project",
    what: "The last step: try the demo project or pick one of your own recent folders, choose the agent to start the Manager with, and the first prompt to give it, with Copy.",
    from: "tray/setup-provider",
    via: "Continue",
    files: [
      { state: "demo project", shoot: "pnpm shoot:tray tray/setup-project.png --setup project" },
      { state: "own folder", shoot: "pnpm shoot:tray tray/setup-project-folder.png --setup project-folder" },
    ],
    notes: ["The recent folders (acme-saas, storefront-web, docs) are the tray's canned fixture list, not read from the Mac."],
    social: { title: "From install to a running Manager in three steps" },
  }),
  tray({
    id: "tray/setup-menu-tip",
    title: "Tray setup: the New Box tip",
    what: "Where the wizard hands off: the Manager starts, then the tray menu drops down with New Box ringed and a \"Start a box here\" tip beside it.",
    from: "tray/setup-project",
    via: "Start Manager",
    files: [
      { shoot: "pnpm shoot:tray tray/setup-menu-tip.png --menu-tip" },
      { shoot: "pnpm shoot:tray tray/setup-menu-tip.simple.png --menu-tip --scenario simple" },
    ],
    edits: ["The menu and the tip are two windows, captured one by one and put back together at their screen positions."],
    notes: ["--menu-tip shows the tip in its longest form (Claude Code, prompt not prefilled), so it includes the line about the copied prompt."],
  }),
  tray({
    id: "tray/new-box",
    title: "Tray: New Box",
    what: "The New Box card: project, provider, branch, agent and name. For a project with no agentbox.yaml yet, a Run setup wizard checkbox under Project, with a help button.",
    from: "tray/setup-menu-tip",
    via: "New Box (also in the menu's header)",
    files: [
      { state: "project without agentbox.yaml", shoot: "pnpm shoot:tray tray/new-box.png --restart --press agentbox.header.newBox --select agentbox.create.project ios-app --window" },
      { state: "project already set up", shoot: "pnpm shoot:tray tray/new-box.simple.png --restart --press agentbox.header.newBox --window --scenario simple" },
    ],
    notes: ["In simple every project has an agentbox.yaml, so the setup wizard row does not show there."],
  }),

  tray({
    id: "tray/menu",
    title: "Tray menu",
    what: "Approval cards with Approve/Deny, then boxes grouped under their manager session and project, with tickets, PRs and limit states.",
    files: [
      { shoot: "pnpm shoot:tray tray/menu.png --restart" },
      { shoot: "pnpm shoot:tray tray/menu.simple.png --restart --scenario simple" },
      { state: "an approval waiting", shoot: "pnpm shoot:tray tray/menu.simple-approval.png --restart --scenario simple-approval" },
    ],
    social: { title: "Every box, one click from the menu bar" },
  }),
  tray({
    id: "tray/skill-updates",
    title: "Tray: Subscriptions band and skill updates",
    what: "The bottom of the menu: the Subscriptions band (each account with its limit meters, the default per agent, revoked and expiring logins), then the Environment row with \"3 not in sync\" and its submenu of skill updates waiting for approval.",
    from: "tray/menu",
    via: "The Environment row at the bottom",
    files: [
      { shoot: "pnpm shoot:tray tray/skill-updates.png --press agentbox.environment" },
      { state: "1 not in sync", shoot: "pnpm shoot:tray tray/skill-updates.simple-skill-behind.png --restart --scenario simple-skill-behind" },
    ],
  }),
  tray({
    id: "tray/skill-approve",
    title: "Tray: approve a skill update",
    what: "The confirmation before a version becomes current: running boxes sync it now, stopped ones on their next start.",
    from: "tray/skill-updates",
    via: "A row under Environment › Waiting for approval (skill → version)",
    files: [{ shoot: "pnpm shoot:tray tray/skill-approve-confirm.png --restart --press agentbox.environment --press agentbox.skillUpdates.review-pr --alert" }],
    notes: ["--alert quits the fixture app after the shot: the alert is modal, and a relaunch resets the demo."],
  }),
  tray({
    id: "tray/box-skills-behind",
    title: "Tray: a box that is behind on skills",
    what: "A box's submenu: its live state and tokens, the Subscription it runs on (switchable), Git, and a \"Skills behind: …\" line naming the skills it lacks, with Sync Skills.",
    from: "tray/menu",
    via: "Hover a box row",
    files: [{ shoot: "pnpm shoot:tray tray/box-skills-behind.png --press agentbox.box.queue-retries" }],
  }),
  tray({
    id: "tray/subscriptions",
    title: "Tray: Settings › Subscriptions",
    what: "Every login, setup token and API key per agent, with plan meters, the Default badge and Make default, revoked and expiring states, and what to do when a box hits its limit (pause and ask, or switch to the next available).",
    from: "tray/menu",
    via: "Manage… on the Subscriptions band",
    files: [
      { shoot: "pnpm shoot:tray tray/subscriptions.png --settings subscriptions" },
      { shoot: "pnpm shoot:tray tray/subscriptions.simple.png --settings subscriptions --scenario simple" },
    ],
    notes: ["Opened at launch (--settings) rather than through Manage…: the same page, captured as a plain window, with no menu backdrop drawn over the Settings palette."],
  }),
  tray({
    id: "tray/settings-skills",
    title: "Tray: Settings › Skills",
    what: "This Mac's skills next to the Hub library: updates waiting for approval, a drift summary with Sync Global, and per skill its sync state (only on this Mac, on both, Mac or Hub newer, skipped) with Upload, Update, Skip and Sync again.",
    from: "tray/skill-updates",
    via: "Open Skills Settings… under the Environment row",
    files: [
      { shoot: "pnpm shoot:tray tray/settings-skills.png --settings skills" },
      { state: "Mac is newer", shoot: "pnpm shoot:tray tray/settings-skills.simple-skill-behind.png --settings skills --scenario simple-skill-behind" },
      { state: "new on the Hub", shoot: "pnpm shoot:tray tray/settings-skills.simple-skill-new.png --settings skills --scenario simple-skill-new" },
    ],
  }),
  tray({
    id: "tray/manager",
    title: "Manager window",
    what: "Tasks grouped by box with progress, the latest activity (a PR ready to merge with Approve), and the manager session pane.",
    from: "tray/menu",
    via: "Open Manager (⌘M)",
    files: [
      { shoot: "pnpm shoot:tray tray/manager.png --manager fx-commerce" },
      { shoot: "pnpm shoot:tray tray/manager.simple.png --manager fx-commerce --scenario simple" },
    ],
    social: { kind: "cutout", title: "Plan the work, watch every box, approve the merge" },
  }),

  /* ======== CLI ======== */

  cli({
    id: "cli/install",
    title: "Setup wizard",
    what: "`agentbox install` (and the first command on a new machine): the system check, then the provider choice.",
    files: [
      { state: "pick a provider", shoot: "pnpm shoot:cli cli/install-provider.png --first-run --cols 122 --rows 40 --wait-for 'Set up Portless' --send '<Right>' --send '<Enter>' --wait-for Which -- install" },
      { state: "Hetzner API token", shoot: "pnpm shoot:cli cli/install-hetzner.png --first-run --cols 110 --rows 48 --wait-for 'Set up Portless' --send '<Right>' --send '<Enter>' --wait-for Which --send '<Down><Down>' --send '<Enter>' --settle 2500 -- install" },
    ],
    notes: [
      "The \"system warn: optional sshfs, macfuse\" line is this Mac's real check result.",
      "The Portless step shows because the scratch HOME has no Portless set up; the shoot answers No.",
    ],
    social: { title: "Set up in one command" },
  }),
  cli({
    id: "cli/ls",
    title: "agentbox ls",
    what: "Every box on the hub: state, agent activity (and its account), provider, URL and project.",
    files: [
      { shoot: "pnpm shoot:cli cli/ls.png --cols 150 --rows 20 -- ls --global" },
      { shoot: "pnpm shoot:cli cli/ls.simple.png --cols 150 --rows 12 --scenario simple -- ls --global" },
    ],
  }),
  cli({
    id: "cli/credentials",
    title: "agentbox credentials",
    what: "The subscriptions table TUI: each account's Name, kind, identity, status (ok, expiring, at limit), plan limits, whether it is the default for new boxes, and the boxes on it.",
    files: [
      { shoot: "pnpm shoot:cli cli/credentials.png --cols 172 --rows 22 --settle 2500 -- credentials" },
      { shoot: "pnpm shoot:cli cli/credentials.simple.png --cols 150 --rows 16 --settle 2500 --scenario simple -- credentials" },
    ],
    notes: ["The BOXES column runs to the terminal's edge: the TUI does not wrap it."],
    social: { title: "Every Claude and Codex login, one table" },
  }),
  cli({
    id: "cli/skills",
    title: "agentbox skills",
    what: "The skills table TUI: this PC's skills next to the hub's library (differs, hub only, local only, an update pending, sql-style skipped), and the upload, download, choose and discard actions.",
    files: [
      { shoot: "pnpm shoot:cli cli/skills.png --cols 140 --rows 26 --settle 3000 -- skills" },
      { state: "all in sync", shoot: "pnpm shoot:cli cli/skills.simple.png --cols 140 --rows 20 --settle 3000 --scenario simple -- skills" },
      { state: "the Mac is newer", shoot: "pnpm shoot:cli cli/skills.simple-skill-behind.png --cols 140 --rows 20 --settle 3000 --scenario simple-skill-behind -- skills" },
      { state: "new on the Hub", shoot: "pnpm shoot:cli cli/skills.simple-skill-new.png --cols 140 --rows 20 --settle 3000 --scenario simple-skill-new -- skills" },
    ],
    edits: ["shoot-cli writes Acme's PC skills (the scenario's studio-mac comparison) into the scratch HOME first. In full they are short stand-ins, so the TUI counts each as differing from the hub's copy and none as the same; the simple scenarios write the exact files, so the in-sync ones read same."],
  }),
  cli({
    id: "cli/hub-login",
    title: "agentbox hub login",
    what: "Enrolling a PC on a hub: the code to approve on the hub's Devices page, and the wait for it.",
    setup: "fixture-cli-team",
    files: [{ shoot: `pnpm shoot:cli cli/hub-login.png --team --hostname build-server --replace http://127.0.0.1:3127=https://hub.acme.test --cols 100 --rows 20 --wait-for "waiting for approval" --settle 1500 -- hub login http://127.0.0.1:3127 --no-browser` }],
    edits: ["The hub's address, 127.0.0.1:3127, reads https://hub.acme.test (--replace).", "The computer's name is build-server, not this Mac's (--hostname)."],
  }),
  cli({
    id: "cli/hub-devices",
    title: "agentbox hub devices list",
    what: "The PCs enrolled on the hub, with their state and owner.",
    setup: "fixture-cli-team",
    files: [{ shoot: "pnpm shoot:cli cli/hub-devices.png --team --cols 130 --rows 14 -- hub devices list" }],
  }),
  cli({
    id: "cli/credentials-list",
    title: "agentbox credentials list",
    what: "Every subscription on the hub with its owner, kind, identity, status, limits, whether it is a default, and its boxes.",
    setup: "fixture-cli-team",
    files: [{ shoot: "pnpm shoot:cli cli/credentials-list.png --team --cols 200 --rows 14 -- credentials list" }],
  }),
  cli({
    id: "cli/help",
    title: "agentbox --help",
    what: "The command list.",
    files: [{ shoot: "pnpm shoot:cli cli/help.png --cols 100 --rows 60 -- --help" }],
  }),

  /* ======== From the docs ======== */

  {
    id: "firstrun/app-welcome-clean",
    topic: "From the docs",
    title: "Setup wizard: a Mac with no Node.js",
    what: "The wizard's Welcome step on a new Mac. Node.js is missing, so the CLI row cannot install yet.",
    setup: "clean-mac-vm",
    files: [{ file: "docs:firstrun/app-welcome-clean.webp" }],
  },
  {
    id: "firstrun/app-cli-install",
    topic: "From the docs",
    title: "Setup wizard: Node.js found, CLI not installed",
    what: "Welcome after Node.js is installed: the CLI row offers Install.",
    setup: "clean-mac-vm",
    from: "firstrun/app-welcome-clean",
    via: "Install Node.js from nodejs.org",
    files: [{ file: "docs:firstrun/app-cli-install.webp" }],
  },
  {
    id: "firstrun/app-cli-admin",
    topic: "From the docs",
    title: "Setup wizard: the CLI install needs admin rights",
    what: "After Install: npm's global folder belongs to root, so the row says needs admin rights and offers Open Terminal.",
    setup: "clean-mac-vm",
    from: "firstrun/app-cli-install",
    via: "Click Install",
    files: [{ file: "docs:firstrun/app-cli-admin.webp" }],
  },
  {
    id: "firstrun/app-system-check",
    topic: "From the docs",
    title: "Setup wizard: the full system check",
    what: "Welcome once the CLI is installed: Docker, git and gh, sshfs, Portless, Open at Login.",
    setup: "clean-mac-vm",
    from: "firstrun/app-cli-admin",
    via: "Finish the install in Terminal",
    files: [{ file: "docs:firstrun/app-system-check.webp" }],
  },
  {
    id: "firstrun/app-provider",
    topic: "From the docs",
    title: "Setup wizard: the Provider step, Hetzner selected",
    what: "Where should boxes run, with a cloud provider selected and its credentials saved.",
    setup: "clean-mac-vm",
    from: "firstrun/app-system-check",
    via: "Click Get started, then pick Hetzner",
    files: [{ file: "docs:firstrun/app-provider.webp" }],
  },
  {
    id: "firstrun/app-project",
    topic: "From the docs",
    title: "Setup wizard: the Project step",
    what: "Now, start working: the demo project or your own folder, the agent to start as Manager, and the first prompt. The base image is ready.",
    setup: "clean-mac-vm",
    from: "firstrun/app-provider",
    via: "Click Set up Hetzner and wait for the image",
    files: [{ file: "docs:firstrun/app-project.webp" }],
  },
  {
    id: "firstrun/app-tray-menu",
    topic: "From the docs",
    title: "Menu-bar app on a new Mac with its first box",
    what: "The tray menu after the first box: one running box, the subscription's usage, the skills environment.",
    setup: "clean-mac-vm",
    from: "firstrun/app-project",
    via: "Start a box, then click the menu-bar icon",
    files: [{ file: "docs:firstrun/app-tray-menu.webp" }],
    notes: ["Shows the real usage percentages of the subscription that was copied into the VM. The owner chose to keep them (2026-12-11)."],
  },
  {
    id: "firstrun/cli-first-run",
    topic: "From the docs",
    title: "CLI first run: system check and Portless",
    what: "agentbox claude on a Mac that never ran setup: the banner, the system check and the Portless question, in iTerm.",
    setup: "clean-mac-vm",
    files: [{ file: "docs:firstrun/cli-first-run.webp" }],
  },
  {
    id: "firstrun/cli-provider",
    topic: "From the docs",
    title: "CLI first run: which provider to set up",
    what: "The provider list of the setup wizard.",
    setup: "clean-mac-vm",
    from: "firstrun/cli-first-run",
    via: "Answer the Portless question",
    files: [{ file: "docs:firstrun/cli-provider.webp" }],
  },
  {
    id: "firstrun/cli-setup-complete",
    topic: "From the docs",
    title: "CLI first run: setup complete",
    what: "The Next steps box, then the command continues and starts the box.",
    setup: "clean-mac-vm",
    from: "firstrun/cli-provider",
    via: "Pick Hetzner and make it the default",
    files: [{ file: "docs:firstrun/cli-setup-complete.webp" }],
  },
  {
    id: "firstrun/cli-box-ready",
    topic: "From the docs",
    title: "CLI first run: the first box, Claude attached",
    what: "box ready, with Claude Code attached in a new iTerm split.",
    setup: "clean-mac-vm",
    from: "firstrun/cli-setup-complete",
    via: "Skip the project setup wizard",
    files: [{ file: "docs:firstrun/cli-box-ready.webp" }],
    notes: ["The box summary in the left pane is white on white with iTerm's light colors: retake after that is fixed, or with a dark profile. The header names the plan of the login."],
  },
  {
    id: "firstrun/cli-ls",
    topic: "From the docs",
    title: "agentbox ls on a new Mac",
    what: "One box on Hetzner, Claude idle.",
    setup: "clean-mac-vm",
    from: "firstrun/cli-box-ready",
    via: "Run agentbox ls in the project",
    files: [{ file: "docs:firstrun/cli-ls.webp" }],
  },
  {
    id: "docs/dashboard",
    topic: "From the docs",
    title: "agentbox dashboard (docs capture)",
    what: "The terminal dashboard: the box list on the left, the selected box's live agent session on the right.",
    setup: "docs-site",
    files: [{ file: "docs:dashboard.png" }],
    notes: ["Needs live tmux sessions in real boxes, which the fixtures cannot provide, so it comes from the docs. Real boxes from the docs test environment (2026-06-02)."],
    social: { kind: "page" },
  },
  {
    id: "docs/claude-tui",
    topic: "From the docs",
    title: "Claude Code in a box (docs capture)",
    what: "An attached Claude Code session running inside a docker box.",
    setup: "docs-site",
    files: [{ file: "docs:claude-tui.png" }],
  },
  {
    id: "docs/push-approval",
    topic: "From the docs",
    title: "Push approval in the terminal (docs capture)",
    what: "The approval band a box raises when its agent runs gh pr create.",
    setup: "docs-site",
    files: [{ file: "docs:push-approval.png" }],
  },
  {
    id: "docs/novnc-desktop",
    topic: "From the docs",
    title: "A box's desktop over noVNC (docs capture)",
    what: "The in-box browser and desktop.",
    setup: "docs-site",
    files: [{ file: "docs:novnc-desktop.png" }],
    check: "apps/web/images.md marks this one stale: it predates the window manager and the dock.",
  },
  {
    id: "docs/herdr",
    topic: "From the docs",
    title: "Herdr: a box blocked on an approval (docs capture)",
    what: "Claude in a box inside Herdr, waiting on a gh pr create approval, with the agents sidebar.",
    setup: "docs-site",
    files: [{ file: "docs:herdr-permission-prompt.png" }],
  },
  {
    id: "docs/cmux",
    topic: "From the docs",
    title: "cmux: box status in the sidebar (docs capture)",
    what: "Box state as colour and description in the cmux sidebar.",
    setup: "docs-site",
    files: [{ file: "docs:cmux-sidebar-state.png" }],
  },
];
