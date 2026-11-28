# Sandbox benchmark: backlog

Bugs and gaps found while running the benchmark work ([plan](./sandbox-benchmark-plan.md)). Not
benchmark features; each needs its own fix.

## Found in Phase 0 (2026-11-28)

- **DigitalOcean create fails: "422 invalid image for Droplet creation"**, even pinned to `nyc3`,
  where the base snapshot `agentbox-base-mx0rmn2r` (id 256844554) exists. The control box's config
  has `box.imageDigitalocean: agentbox-base-mx0rmn2r`, the snapshot's name; the Droplet API takes a
  numeric image id or a public slug. Likely the bake pins the name instead of the id. Blocks the
  DigitalOcean benchmark row.
- **Vercel bake fails on the control box: "No credentials for vercel".** The control box has
  `VERCEL_PROJECT_ID`/`VERCEL_TEAM_ID` but no token. Owner step (`agentbox vercel login` against the
  control box), or the deploy should carry the token. Blocks the Vercel row.
- **E2B exec hangs after the box idles.** The first `agentbox shell --no-tmux` on a fresh box worked;
  later ones timed out after 300 s per attempt, then failed with "Request handshake timed out after
  60000ms". The box was healthy enough to destroy.
- **Daytona one-shot shell runs sudo against itself**: `agentbox shell --no-tmux <box> -- <cmd>`
  fails with "user vscode is not allowed to execute ... as vscode" (`--user root` works). In the
  same box, `agentbox cp <file> <box>:/tmp/x` reported success but the file was not there.
- **`agentbox status` shows "(provider default)" for the size of hub-created boxes.** Already in
  `docs/box-location-backlog.md`.
- **`hub update --ref <branch>` cannot switch an npm-installed control box** to a branch build.
  The workaround is `npm pack` + `npm install -g` inside the container, which the next
  `hub update --package` reverts.
