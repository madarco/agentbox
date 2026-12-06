# Box links: backlog

Open items for [`box-links-plan.md`](./box-links-plan.md), kept live while it is built.

## Carriage not built yet

- **remote-docker**: arbitrary ports are not published, so `previewUrl` throws and the
  forward reports `unsupported`. Fix: a `BoxPortDial` that runs `ssh <engine> docker
  exec -i <container> node -e <pipe> <port>` (the provider's `dockerExecArgv(...,
  {interactive})` builds it), or `ssh -W localhost:<port>` through the in-container sshd
  with the engine as `ProxyJump`.
- **daytona, e2b**: preview URLs are HTTPS and need a 0.0.0.0 bind in the box, while a
  CLI login listens on loopback. Fix: exec a short-lived in-box bridge
  (`0.0.0.0:<q>` → `localhost:<port>`, self-exits after 10 min) and dial the preview URL
  of `<q>` over TLS, rewriting the first request's `Host` (and adding daytona's token
  header). Keep-alive requests after the first would need the same rewrite, so force
  `Connection: close`.
- **vercel**: ports are fixed at create (at most 4), so a random callback port cannot be
  reached. Only "open in the box" or pasting the callback URL.
- **remote hub (control box)**: the forward must listen on the PC, not on the control
  box. The offer says `remote-hub` today. Fix: the PC side (its relay's host-reach
  poller, or the CLI/tray that claims the link) opens the listener and tunnels each
  connection through a hub endpoint that dials the box.

## Smaller items

- The vz `VzTunnels` interface has no `unforward`, so each forwarded login leaves an
  idle `-L` on the box's ControlMaster until the master is closed. Harmless (random port,
  loopback only), but it accumulates over many logins.
- The SSH carriage dials the guest's `127.0.0.1:<port>`; a CLI that bound only `::1`
  would not be reached (the docker pipe tries both). Not seen in practice.
- **Paste the callback**: when no forward is possible and the box has no display, a
  surface could take the final `localhost:<port>/callback?...` URL from the user and the
  hub could replay it into the box (`curl` via `provider.exec`).
- `agentbox agent approvals` does not show `targets` / `callback` yet.
- vz-macos has no `agentbox-open` shim, so a CLI in a macOS guest opens links in the
  guest's own browser and never reaches the relay. Installing the shim there would give
  macOS boxes the same choice.
- **Bases baked before this change** (hetzner, digitalocean, vz, vz-omarchy snapshots,
  cloud templates) carry the old `agentbox-ctl`, which opens every link in the box's own
  browser before telling the relay, and stops there if that launch fails. The host/box
  choice and the callback forward work on them, but the box also opens its own copy until
  the base is prepared again. Docker boxes pick up the new ctl with the image.
- Omarchy bases baked before this change keep Chrome's `SingletonLock` naming the bake
  host, so Chrome will not start on the box until it is removed. "Open in box" drops it;
  a user opening Chrome from the dock first still hits it. `OMARCHY_BAKE_RECIPE` was not
  bumped for this alone.
