# AgentBox screens

Every AgentBox screen in one gallery: the web hub, the macOS tray and the CLI,
each taken from the real product on made-up demo data (Acme, in
`fixtures/acme.mjs`). Any screen can be exported at social-post sizes on an
AgentBox-branded canvas.

## Quick start

```bash
cd catalog
pnpm install --ignore-workspace     # its own package, outside the repo's workspace
pnpm screens pull                   # the pictures, from the blob store (not in git)
pnpm screens serve                  # http://127.0.0.1:3124/catalog/screens/
```

`pnpm screens open` opens `screens/index.html` from disk instead. Click a card
for its details: where the screen sits in the product, how it was taken, the
command that takes it again, and a preview of every social format with the
export command to copy.

## Layout

| Path | What |
| --- | --- |
| `screens/catalog.mjs` | One entry per screen: id, title, topic, files, how it was taken. The gallery is built from it. |
| `screens/setups.mjs` | The environments the screens are taken in, and the commands that start them. |
| `screens/template.html` | The gallery page. `pnpm screens` writes `screens/index.html` from it. |
| `fixtures/acme.mjs` | The demo data: projects, workspaces, boxes, approvals, accounts, skills. |
| `fixtures/scenarios.mjs` | The scenarios (`full`, `simple` and its variants), each a function of acme.mjs's tables. |
| `fixtures/api.mjs` | Answers every `/api/v1` route the hub pages ask for, from that data. |
| `scripts/fixture-hub.mjs` | The real hub UI (`apps/hub`'s production build) on the fixtures, at 127.0.0.1:3126. |
| `scripts/shoot.mjs` | A hub page screenshot (Playwright, 1440x900 at 2x, clock pinned). |
| `scripts/shoot-tray.mjs` | A tray screenshot: `AgentBoxE2E.app --fixtures`, driven through Accessibility. |
| `scripts/backdrop.mjs` | Redraws a tray menu or alert's see-through material over a light desktop (`shoot:tray` runs it; the bare capture is dark gray). |
| `scripts/shoot-cli.mjs` | A CLI screenshot: the real CLI in a PTY, drawn into a terminal window. |
| `scripts/frame.mjs` | The social canvas, shared by the export and the gallery preview. |
| `scripts/export.mjs` | Writes the social PNGs to `out/social/`. |
| `scripts/shots-store.mjs` | `pnpm screens upload` and `pull`: the pictures in the Vercel Blob store. |
| `scripts/seed-team.mts` | Writes the Acme people, teams and invitations into the scratch auth database of `pnpm fixture-hub --team`. |
| `shots.manifest.json` | Every picture's blob URL, sha256, bytes, width and height. In git. |
| `shots/` | The pictures, by surface: `hub/`, `tray/`, `cli/`. Git-ignored: `pnpm screens pull` fills it. |

Nothing here reads the owner's `~/.agentbox` or touches the hub on 8787: the
fixture hub and the CLI run with a scratch `HOME` under `.cache/`, and the
tray runs as a second app with its own bundle id.

## Pictures

The PNGs are not in git. They live in the `agentbox-screens` Vercel Blob
store (public, connected to the agentbox-web project), and git keeps
`shots.manifest.json`: for each file under `shots/`, its blob URL, sha256,
size in bytes and pixel size.

```bash
pnpm screens pull              # a fresh clone: download every picture
pnpm screens pull hub/         # one surface, or one file
pnpm screens upload            # after a retake: put the changed pictures, rewrite the manifest
pnpm screens upload cli/
```

- **upload** puts each local picture whose sha256 differs from the manifest at
  `catalog/<surface>/<name>.<sha8>.png` and rewrites its manifest entry.
  Commit the manifest. Old blobs are never deleted, so an older manifest still
  resolves.
- **pull** downloads the pictures missing here, and the ones the manifest
  moved past since this checkout last synced them. A picture retaken here and
  not uploaded yet is kept (`--force` replaces it).
- **The token.** upload reads `BLOB_READ_WRITE_TOKEN` from the environment,
  else from `apps/web/.env.local` (this checkout's, then the main checkout's,
  so a worktree finds it). If neither has it, run `vercel env pull` in
  `apps/web`. pull needs no token: the store is public.
- The gallery shows the local file when there is one, else the manifest's URL.
  `pnpm export` pulls the picture it needs first.

## Add a screen

1. Start the environment it needs (see `screens/setups.mjs`):
   - **Hub page:** `pnpm fixture-hub` and leave it running. It needs
     `apps/hub/.next`; build it with `pnpm --filter @agentbox/hub build` from
     the repo root when `apps/hub` changed.
   - **Tray:** `make e2e-app` in `../agentbox-tray` (builds `AgentBoxE2E.app`)
     and `swift build -c release` in `e2e/tray-driver`, once.
   - **CLI:** `pnpm fixture-hub` running, and a built CLI (`apps/cli/dist`).
   - **A hub with users** (sign-in, members, teams, owners):
     `pnpm fixture-hub --team` (127.0.0.1:3127) next to the plain one, then
     `--team` on `shoot` (signed in as Maya, the owner; `--signed-out` for the
     sign-in and invitation pages) or on `shoot:cli`.
2. Take the picture:

   ```bash
   pnpm shoot hub/skills.png /settings/skills
   pnpm shoot hub/boxes.png / --full
   pnpm shoot hub/create-box.png /projects/fx-payments-worker --click "text=Create box"
   pnpm shoot:tray tray/skill-updates.png --press agentbox.environment
   pnpm shoot:cli cli/ls.png --cols 122 --rows 22 -- ls --global
   ```

   The header of each `scripts/shoot*.mjs` lists its options: steps such as `--click`, `--fill` and `--wait-for` for the hub,
   `--press <ax id>`, `--alert`, `--window`, `--setup <step>` and `--menu-tip`
   for the tray, `--send '<Down>'` for the CLI. `TRAY_APP=<path>` points
   `shoot:tray` at another build of `AgentBoxE2E.app`.
   `pnpm shoot:tray` takes the screen for a moment: it waits until the Mac has
   been idle for 3 seconds, so leave the mouse alone while it runs.
3. Add an entry to `screens/catalog.mjs` with the `hub()`, `tray()` or `cli()`
   helper. Put the exact shoot command in `files[].shoot`, so
   `pnpm screens retake <id>` can take it again. A picture in another
   scenario is another file of the same entry (see Scenarios).
4. Run `pnpm screens upload`, then `pnpm screens check`, and commit the
   manifest with the catalog entry. check fails on a file with no manifest
   entry (unless its `check` starts "Not taken yet"), a local picture that
   differs from the manifest ("not uploaded"), a picture under `shots/` that
   no entry lists, a duplicate id, an unknown topic, or a name that doesn't
   match its scenario.

If a hub page shows an error or an empty state, the fixture hub's log has an
`unhandled GET /api/v1/...` line and `shoot` warns "answered 404". Add that
route to `fixtures/api.mjs`. The tray's demo data lives in the tray repo
(`Sources/AgentBox/Source/FixtureBoxSource.swift`); keep `fixtures/acme.mjs`
telling the same story.

## Scenarios

The demo data comes in scenarios (`fixtures/scenarios.mjs`), and every
picture names the one it was taken on:

| Scenario | For |
| --- | --- |
| `full` | Every state at once (errors, limits, revoked logins, skills in every sync state): planning and QA, "what does the UI do with X". |
| `simple` | A calm day at Acme: Commerce, two projects, three healthy boxes, two comfortable plans, four skills in sync. Social posts and demos. |
| `simple-approval` | `simple`, and fix-webhooks asks to run `gh pr create`. |
| `simple-skill-behind` | `simple`, and e2e-playwright is newer on studio-mac than on the Hub. |
| `simple-skill-new` | `simple`, and release-notes is new on the Hub, not on studio-mac yet. |

The tray tells the same story in its own fixture mode: same names, numbers
and titles.

- **Browser:** one running `pnpm fixture-hub` serves them all, chosen per
  request. Open any page with `?scenario=simple` (it sets a
  `fixture-scenario` cookie, so the rest of the session stays there), or pick
  one at http://127.0.0.1:3126/scenarios. No cookie means `full`.
- **Shoot:** `pnpm shoot hub/skills.simple.png /settings/skills --full --scenario simple`.
- **CLI:** `pnpm shoot:cli cli/ls.simple.png --scenario simple -- ls --global`.
  The scratch HOME's hub token names the scenario, and its PC skills are that
  scenario's files.
- **Tray:** `pnpm shoot:tray tray/menu.simple.png --restart --scenario simple`
  launches the app with `--fixtures-scenario simple`. `--settings skills`
  opens the Settings window on that page at launch and captures it.
  `--setup <step>` walks the setup wizard to a step (`welcome`, `provider`,
  `project`, `project-folder`) and `--menu-tip` takes the menu the wizard
  hands off to, with its New Box tip. The wizard reads no scenario data, so
  its steps are taken once.
  A picture whose `check` starts "Not taken yet" is a placeholder: `retake`
  skips it until the check is dropped.
- **Gallery:** the scenario menu at the top filters the pictures; a screen's
  detail lists all of them, each with its badge.
- **Retake one scenario:** `pnpm screens retake hub/ --scenario simple`.
- **Export:** `pnpm export <id>` takes the entry's `simple` picture when it has
  one (`--scenario full`, or `--file n`, for another).

**File names.** A picture's name ends with its scenario, next to the `full`
one: `shots/hub/skills.png` is `full`, `shots/hub/skills.simple.png` is
`simple`. The two versions of a screen sit side by side in a folder listing,
the old paths stay put, and `pnpm screens check` reads the scenario from the
name and fails when it disagrees with the shoot command's `--scenario`.

**Add a variant.** In `fixtures/scenarios.mjs`, write a function that takes
`simpleSpec()` and changes one thing (see `approvalSpec`), and add it to
`SCENARIOS` with a one-line `about`. Keep `full` as it is: it is the QA set.

## Export for social

```bash
pnpm export hub/skills                                  # all four formats
pnpm export tray/skill-updates --format 4x5,16x9
pnpm export cli/install --file 1                        # the entry's second picture (the Hetzner step)
pnpm export hub/usage --crop 0,0,2880,1800              # part of a tall page, in image pixels
pnpm export cli/ls --format 1x1 --no-title
```

Files land in `out/social/<id>-<format>.png`. Set `MARKETING_ASSETS=<folder>`
to also copy them to `<folder>/screens/`. The headline, crop and frame kind
default to the entry's `social` in the catalog.

| Format | Size | For |
| --- | --- | --- |
| `16x9` | 1920x1080 | X, LinkedIn, YouTube, website |
| `1x1` | 1080x1080 | Feed posts |
| `4x5` | 1080x1350 | Instagram and LinkedIn portrait feed |
| `9x16` | 1080x1920 | Reels, TikTok, Shorts, Stories |

A `page` frame (hub screens) puts the picture on a rounded card. A `cutout`
frame (tray menus, terminal windows) keeps the picture's own transparent edge.

## Retake everything

```bash
pnpm screens retake          # every entry
pnpm screens retake hub/     # one surface
pnpm screens retake hub/skills
pnpm screens upload          # then commit shots.manifest.json
```

Run it after a UI change (with both fixture hubs running for `hub/` and
`cli/`), then look at the gallery before posting anything, and upload.
An entry with a `check` shows a red warning in the gallery: read it first.
