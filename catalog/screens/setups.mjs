/* The environments the screens are taken in: what each one is and the
   commands that start it. An entry in catalog.mjs names one in `setup`.
   Paths are relative to catalog/ unless they start with ../ (the repo) or
   ../../ (a sibling repo). None of them touches the owner's ~/.agentbox or
   the hub on 8787. */

export const SETUPS = {
  "fixture-hub": {
    title: "Fixture hub: the real hub UI on the Acme demo data",
    what: "apps/hub's own production build, served by scripts/fixture-hub.mjs on 127.0.0.1:3126 with a fixture backend (fixtures/acme.mjs) and every /api/v1 route answered from fixtures/api.mjs. No relay, no boxes, no sign-in; HOME is .cache/home.",
    commands: [
      "pnpm --filter @agentbox/hub build   # only when apps/hub changed since the last build (from the repo root)",
      "pnpm --filter @agentbox/usage-view build   # fixtures/activity.mjs runs its buildUsageStats; after a usage-view change",
      "pnpm fixture-hub                    # http://127.0.0.1:3126, leave it running",
      "pnpm shoot <file> <path>            # in another terminal",
    ],
    notes: [
      "A route a page asks for that has no fixture prints \"unhandled GET ...\" in the fixture hub's log, and shoot warns \"answered 404\". Add it to fixtures/api.mjs.",
      "The hub reads the clock in the browser: shoot pins it to NOW in fixtures/acme.mjs, so \"3m ago\" is the same on every run.",
    ],
  },

  "fixture-hub-team": {
    title: "Fixture hub with users: the hub of a control box, signed in as Maya",
    what: "The same build and fixtures, served by `pnpm fixture-hub --team` on 127.0.0.1:3127 as a hub with password sign-in (profile hetzner). Before it starts, scripts/seed-team.mts writes the Acme people, teams and invitations (fixtures/acme.mjs) into a scratch auth database under .cache/team-home, so the sign-in, the session and every name the pages read from it are real better-auth. The /api/v1 routes a local hub refuses (members, teams, invitations, organization) answer only here, and boxes, accounts and devices carry their owners.",
    commands: [
      "pnpm fixture-hub --team               # http://127.0.0.1:3127, leave it running next to the plain one",
      "pnpm shoot <file> <path> --team       # signed in as maya@example.com",
      "pnpm shoot <file> /signin --team --signed-out",
    ],
    notes: [
      "shoot keeps the session in .cache/team-session.json: the hub allows only a few sign-ins a minute. Delete it after restarting the hub with a new database.",
      "A route with no fixture prints \"unhandled ...\" in its output, as on the plain fixture hub.",
    ],
  },

  "fixture-tray": {
    title: "Tray app in fixture mode (AgentBoxE2E.app --fixtures)",
    what: "A second tray instance from ../agentbox-tray (own bundle id and process name, so the owner's real tray is never touched), launched with --fixtures: the tray's in-memory FixtureBoxSource, the same Acme story as the hub fixtures, no hub, no shell-outs. Driven through Accessibility by e2e/tray-driver.",
    commands: [
      "cd ../../agentbox-tray && make e2e-app            # builds AgentBoxE2E.app (after a tray change)",
      "cd ../e2e/tray-driver && swift build -c release   # the AX driver, once",
      "pnpm shoot:tray <file> [--press <ax id>]...       # launches the app itself when it is not running",
    ],
    notes: [
      "Opening a menu takes the screen for a moment: shoot:tray waits until the Mac has had 3s without input. Don't use the Mac while it runs.",
      "Captures are `screencapture -l <window id>` of the app's own windows, never a screen region, so nothing else on the screen gets in.",
      "The terminal that runs it needs Screen Recording and Accessibility permission (System Settings → Privacy & Security).",
      "The tray's demo data lives in the tray repo (Sources/AgentBox/Source/FixtureBoxSource.swift), not here. Keep fixtures/acme.mjs in step with it.",
    ],
  },

  "fixture-cli": {
    title: "CLI in a PTY, HOME pointed at the fixture hub",
    what: "apps/cli/dist/index.js run in the repo's PTY harness (`pnpm drive`) with HOME=.cache/cli-home, whose config sets relay.port to 3126: every hub-backed command reads the fixture hub. The rendered screen, colours included, is drawn into a terminal window by scripts/shoot-cli.mjs.",
    commands: [
      "pnpm --filter agentbox build   # from the repo root, when the CLI changed",
      "pnpm fixture-hub               # leave it running",
      "pnpm shoot:cli <file> [options] -- <agentbox args>",
    ],
    notes: [
      "The prompt line (\"~/Projects/commerce ❯ agentbox ...\") is drawn, not typed.",
      "Checks that read the real machine (the system compatibility step of the wizard) show this Mac's result.",
    ],
  },

  "fixture-cli-team": {
    title: "CLI pointed at the fixture hub with users",
    what: "fixture-cli with --team: the scratch config sets relay.port to 3127, so the CLI reads the hub with users (owners on accounts and devices, device enrollment).",
    commands: [
      "pnpm fixture-hub --team        # leave it running",
      "pnpm shoot:cli <file> --team [options] -- <agentbox args>",
    ],
    notes: ["--hostname gives the CLI a made-up computer name (a preload overrides os.hostname()), for commands that print it."],
  },

  "web-dev": {
    title: "The public site (apps/web) in next dev",
    what: "apps/web served by `next dev` on 127.0.0.1:3140, shot with the same scripts/shoot.mjs via --base. /s/example renders a share from the usage-view design fixture, so it needs no database.",
    commands: [
      "cd ../apps/web && npx next dev -p 3140 -H 127.0.0.1   # leave it running",
      "pnpm shoot web/share-page.png /s/example --base http://127.0.0.1:3140 --full --hide nextjs-portal",
    ],
    notes: ["--hide nextjs-portal drops the Next dev-mode badge."],
  },

  "clean-mac-vm": {
    title: "First run on a clean Mac (a vz-macos box)",
    what: "The real menu-bar app and CLI, installed on a macOS VM that nobody set up: no Node, no Docker, no AgentBox. Taken for the install guides and kept in apps/web/public/screenshots/firstrun. The VM is a box, so nothing here is the owner's data, but a cloud provider and an agent login are real: crop out anything that names the account.",
    commands: [
      "agentbox config set --global box.vzMacosClean true   # then unset it after the create",
      "agentbox create --provider vz-macos -n cleanmac -y",
      "# in the box: install iTerm2 and AgentBox.dmg; Node from nodejs.org when the wizard asks",
      "agentbox screen cleanmac --screenshot step.png        # with no VNC viewer open, or the menu bar shows the sharing icon",
      "# crop the screen out of the window capture and to the wizard: x 400, y 0, 1120x990 of 1920x1200, saved as webp",
      "# a terminal step: write the command to ~/run.command in the box and `open -a iTerm ~/run.command` over `agentbox shell`; answer prompts through the box's Screen",
      "# iTerm prefs for clean shots: RunJobsInServers false, OpenNoWindowsAtStartup true, profile 118x24, Menlo 14",
      "agentbox destroy cleanmac -y   # and destroy the boxes it created on the cloud provider",
    ],
  },

  "docs-site": {
    title: "Taken for the public docs (apps/web)",
    what: "Real screenshots of real boxes, taken for agent-box.sh/docs and kept in apps/web/public/screenshots. How each was taken, and which are stale, is in apps/web/images.md.",
    commands: ["# see apps/web/images.md, section 1 (the test environment) and its status table"],
  },
};
