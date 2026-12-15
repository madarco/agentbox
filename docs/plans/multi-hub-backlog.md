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
- **`hub login <url>` to an unknown URL still switches the machine's control box** (it calls
  `applyControlPlaneUrl`). A hub registered first (`hub add`) is only enrolled, which is how the
  tray's Connect a hub works (`hub add <name> <url> && hub login <name>`).
- **Box ops on a box of a non-selected hub** (Phase 2). `withOwningHub` tries the selected hub and
  this machine's; a box on a third registered hub needs `--hub`. Phase 2 routes by the record.
- **`--hub` inside passed-through arguments.** `agentbox shell exec box cmd --hub x` keeps
  `--hub x` for `cmd`, by design. Put `--hub` before the subcommand to be unambiguous.
- **External provider plugins** bundle their own `@agentbox/config`, so the in-process override does
  not reach a plugin's own config reads.
- **`relay.controlPlaneUrl` removal and migration** (Phase 1 remainder): the reader sweep, the
  one-shot migration into `hubs.json`, `hub set-url`/`unset-url` folded into `hub add`/`rm`.
- **`--hub local` lifecycle on a box the control box runs.** `ls --hub local` hides the local
  mirror records of control-box boxes (`cloud.topology: control-plane`), but `stop <box> --hub
  local` on such a box still resolves the mirror and asks this Mac's hub to act on it. Phase 2's
  routing by record closes it.
- **`hub use` vs a global `hub.default`.** `hub.default` in the global config outranks
  `hub.active`, so `hub use` (and the tray) warns and has no effect until it is removed. Fold the
  two global keys into one in Phase 1.
- **Tray: picking another hub in New Box was not driven live.** The form closes, runs `hub use`
  and reopens; covered by the same `switchHub` path the menu picker exercised live, but the
  popup itself was only checked visually (System Events cannot open an `NSPopUpButton` menu in a
  window of an accessory app while the status menu tracks).
- **Tray: a `hub use` from a terminal shows after Refresh** (or the 5-minute re-resolve), not
  at once. The tray has no file watch on the config.

- **`--hub` after the operands of a pass-through command.** `git push`/`pull`/… and `shell exec`
  pass unknown options through, so after their first operand (`agentbox git push origin --hub
  work`) a `--hub` stays with the command. Write it before the command name there.
- **Renaming or removing a hub fixes `hub.default` only in the current project.** Other projects
  that pinned the old name warn and skip it on every command until `hub use --project` is run
  there.
- **Tray: hubs this Mac is not signed in to are pickable.** The menu and New Box list them, and
  picking one switches to a hub that answers 401. Mark them or send the pick to Settings > Hubs.
