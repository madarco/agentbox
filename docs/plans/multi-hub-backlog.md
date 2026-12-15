# Multi-hub backlog

Edge cases deferred while building the selection slice of
[`multi-hub-plan.md`](./multi-hub-plan.md). Kept live during the work; the plan's later phases
already cover most of the structural items and are only cross-referenced here.

- **Host-reach for a hub that is not the machine's control box** (Phase 4). This PC's relay polls
  only `relay.controlPlaneUrl`. A box created on another registered hub (`--hub work`) cannot reach
  this PC's files until that hub becomes the control box (`hub set-url`).
- **Shared keys have one issuer.** `control-plane.env` holds the keys of the last hub this machine
  deployed or exposed. Deploying a second hub replaces the first one's keys; reach the first again
  with `hub login` (a device token, kept per URL now).
- **`hub login` still switches the machine's control box** (it calls `applyControlPlaneUrl`). A
  login that only enrolls would let the tray connect a hub without moving the relay's poller.
- **Box ops on a box of a non-selected hub** (Phase 2). `withOwningHub` tries the selected hub and
  this machine's; a box on a third registered hub needs `--hub`. Phase 2 routes by the record.
- **`--hub` inside passed-through arguments.** `agentbox shell exec box cmd --hub x` keeps
  `--hub x` for `cmd`, by design. Put `--hub` before the subcommand to be unambiguous.
- **External provider plugins** bundle their own `@agentbox/config`, so the in-process override does
  not reach a plugin's own config reads.
- **`relay.controlPlaneUrl` removal and migration** (Phase 1 remainder): the reader sweep, the
  one-shot migration into `hubs.json`, `hub set-url`/`unset-url` folded into `hub add`/`rm`.
