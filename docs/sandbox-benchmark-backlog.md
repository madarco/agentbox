# Sandbox benchmark: backlog

Bugs and gaps found while running the benchmark work ([plan](./sandbox-benchmark-plan.md)). Not
benchmark features; each needs its own fix.

## Found in Phase 0 (2026-11-28)

- ~~**DigitalOcean create fails: "422 invalid image for Droplet creation"**~~ Fixed: the cause was
  a stale `box.imageDigitalocean` pin (an old base a hub bake replaced); a missing `agentbox-base-*`
  pin now boots the current base with a warning, and an unknown ref or deleted prepared base fails
  naming it (same fix for hetzner and daytona; vercel/e2b never read the pin).
- **Vercel bake fails on the control box: "No credentials for vercel".** The control box has
  `VERCEL_PROJECT_ID`/`VERCEL_TEAM_ID` but no token. Owner step (`agentbox vercel login` against the
  control box), or the deploy should carry the token. Blocks the Vercel row.
- ~~**E2B exec hangs after the box idles.**~~ Fixed. The cause was not idling: the box ran out of
  memory (4 GB, no swap) on its own `agentbox.yaml` boot tasks (`install` + `pnpm build`) and the
  OOM killer took `agentbox-ctl daemon`; `getInfo` still said `running`. E2B and Vercel boxes now
  get the same `box.swap` swapfile as Hetzner/DigitalOcean (root exec after create, re-activated on
  start), and exec fails in about a minute with a message that reads `/proc/meminfo` and says
  whether the box is out of memory.
- ~~**Daytona one-shot shell runs sudo against itself**~~ Fixed: the hub payload and adopted
  records now carry `sandboxClass`, exec/attach only sudo when the user differs, and `cp` fails
  unless the box confirms the file landed.
- **`agentbox status` shows "(provider default)" for the size of hub-created boxes.** Already in
  `docs/box-location-backlog.md`.
- **`hub update --ref <branch>` cannot switch an npm-installed control box** to a branch build.
  The workaround is `npm pack` + `npm install -g` inside the container, which the next
  `hub update --package` reverts.
- **A DigitalOcean box created by the control box hub is unreachable from the PC** until
  `agentbox recover <box>`: SSH to port 22 times out (seen 2026-11-28, `live-digitalocean`), so the
  firewall likely admits only the hub's egress IP. `recover` re-syncs it. Hetzner boxes created the
  same way were reachable. The PC should be admitted when it adopts the box, as `recover` does.
- **A stale pin resolves, then fails on region**: with `box.digitaloceanRegion: ams3` the current
  base (in `nyc3` only) fails with a clear "does not exist in region" error. Correct, but a create
  could offer to copy the snapshot (or name the region that has it).
