# catalog/ — context for Claude Code

The AgentBox screen catalog: hub, tray and CLI screenshots on demo data, plus
the social-size export. README.md covers the commands; read it first.

- **Its own package, outside the pnpm workspace.** Install with
  `pnpm install --ignore-workspace`. Nothing in the repo imports from here.
- **Never use real data.** Every screen runs on `fixtures/acme.mjs`, in one of
  the scenarios of `fixtures/scenarios.mjs` (`full` is acme.mjs as is; keep it
  byte-for-byte unless the change is meant for it). The fixture
  hub and the CLI shots use a scratch `HOME` under `.cache/`; the CLI's
  `config.yaml` there sets `relay.port: 3126` (3127 with `--team`) so it never
  reclaims the real hub on 8787. Don't point anything here at `~/.agentbox`.
- **Tray captures are window captures only** (`screencapture -l <window id>` of
  AgentBoxE2E.app's own windows). Never capture a screen region: it records
  whatever else is on the Mac's screen.
- **A hub page that errors means a missing fixture.** Look for `unhandled` in
  `.cache/fixture-hub.log` and add the route to `fixtures/api.mjs`, shaped like
  the real `/api/v1` response (`apps/hub/app/api/v1/**`). Pages that call
  `/api/rpc/<domain>/<proc>` (oRPC) reach the same routes: the fixture hub
  maps each procedure to its REST method and path through the
  `@agentbox/hub-api` contract.
- **The hub is its production build.** After an `apps/hub` change, rebuild with
  `pnpm --filter @agentbox/hub build` and restart `pnpm fixture-hub`.
- **`scripts/frame.mjs` is injected into the gallery page** as source text: keep
  it self-contained (no imports), and don't declare a top-level `frame` or
  `FORMATS` in `screens/template.html`.
- **The PNGs are not in git.** They are in the `agentbox-screens` Vercel Blob
  store; git keeps `shots.manifest.json`. After a retake run
  `pnpm screens upload` and commit the manifest; on a fresh clone run
  `pnpm screens pull`. Never commit a PNG under `shots/`, and never print or
  commit `BLOB_READ_WRITE_TOKEN` (upload reads it from `apps/web/.env.local`).
- **A hub with users** is `pnpm fixture-hub --team` on 3127: a scratch
  better-auth database (`scripts/seed-team.mts`, HOME `.cache/team-home`) with
  the Acme people. `shoot --team` signs in as Maya.
- After any change, `pnpm screens check` must pass.
