# Box links: open here or in the box, and login callbacks

Status: Phases 1-4 done on `claude/box-links-open-callback-d33194`; Phase 5 (tray) and
Phase 6 (more providers, remote hub) open. Live backlog:
[`box-links-backlog.md`](./box-links-backlog.md).

## The problem

Something in a box opens a URL (`$BROWSER` / `xdg-open` is the `agentbox-open` shim,
which runs `agentbox-ctl open`). The relay mirrors it to the human: the footer, the
dashboard, the tray or the hub web claim the `open-link` offer and open it on their own
machine, or the relay opens it itself when nothing is attached.

A CLI login breaks on that path. `claude` (and gcloud, `gh` in web mode, most "desktop
app" OAuth flows) listens on `localhost:<port>` **inside the box** and opens an authorize
URL whose `redirect_uri` is `http://localhost:<port>/callback`. Opened on the Mac, the
identity provider redirects the Mac's browser to the Mac's own `localhost:<port>`, where
nothing listens. The owner hit this with claude's OAuth; pasting the callback URL into
the guest's browser finished it.

Owner decisions (2026-12-06):

1. For every box, the offer has two choices: **Open here** (the human's machine) and
   **Open in box** (the box's own desktop browser), the second only when the box has a
   display.
2. **Callback forwarding**: when the URL carries a loopback `redirect_uri` and the link
   opens on the Mac, the hub first opens a temporary listener on `127.0.0.1:<port>` that
   carries the traffic to the same port in the box, closed after the callback or a
   timeout, with a clear fallback when the port is taken. Ephemeral and link-driven,
   unlike an `agentbox.yaml` exposed service.
3. A config setting picks the default: always here, always in the box, or ask.

## Measured facts

### How a link reaches the human today

- `agentbox-open` (`packages/sandbox-docker/scripts/agentbox-open`) execs
  `agentbox-ctl open <url>` for http(s). Installed on docker, hetzner, digitalocean,
  vercel, e2b, vz and vz-omarchy images; **not on vz-macos** (no shim, no `$BROWSER`).
- Before this work `agentbox-ctl open` first ran `agent-browser open --headed <url>` in
  the box (the agent's default session on `DISPLAY=:1`), then posted `browser.open`. So a
  box with Xvnc already opened every link in its own browser AND on the Mac, and a box
  whose `agent-browser` failed never reached the relay at all.
- The relay answers `browser.open` 200 at once and calls `offerBrowserOpen`
  (`packages/relay/src/open-link.ts`): docker boxes from `server.ts`, cloud boxes from
  the host poller's `browser.open.mirror` action (`host-actions.ts`). Both run in the
  host relay process, which is the hub when one runs (`apps/hub/server.ts` →
  `startRelayDaemon`) or the CLI's lean relay.
- `browserOpenBudget` (`browser-open-budget.ts`): a duplicate URL within 30s is dropped;
  under `box.autoApproveSafeHostActions` (default on) a link is approved unless the box
  passed 2 opens per 30s or 10 per 10 min, in which case it needs a human. Approved links
  carry `autoOpen: true`, which every surface claims and opens without a card.
- The offer is an `open-link` prompt in the relay's mailbox. Answering is the claim
  (`PendingPrompts.resolve`, first wins): `openedByClient: true` means the surface opened
  it; a plain `y` makes the relay open it on its own machine (never on a control box).
  Surfaces: the CLI footer (`wrapped-pty/run.ts`), the dashboard (`compositor.ts`), the
  hub web (`approval-actions.tsx`), the tray (`../agentbox-tray`, `Approval.swift`,
  `ApprovalNotifier.swift`), `agentbox agent approve` and `agentbox hub approvals answer`.

### Carrying a host port to a box port, per provider

No existing code binds a chosen host port to the same box port. What there is:

| Provider | Reach a box port from the host | Fit for a callback |
|---|---|---|
| docker | Only 80, 6080, 22 are published (`create.ts`). `docker exec -i` into the container works; the image has `node` and bash, no `nc`/`socat`. | `docker exec -i <c> node -e <pipe> <port>` per connection. Reaches the box's own loopback. |
| hetzner, digitalocean | `previewUrl(port)` = `ssh -O forward -L 127.0.0.1:<random>:127.0.0.1:<port>` on the box's ControlMaster (`SshTunnelManager`, `sandbox-core/src/ssh-tunnel.ts`); `AllowTcpForwarding yes`. | Connect to that random loopback port. Reaches the guest's 127.0.0.1. |
| vz, vz-omarchy, vz-macos | Same `SshTunnelManager` through `VzTunnels` (no `unforward`). | Same as hetzner. |
| remote-docker | `previewUrl` only for ports published at create (`publishedPort` throws otherwise). | Not yet: needs a `docker exec -i` through the engine, or the in-container sshd. |
| daytona | `getPreviewLink(port)`: HTTPS proxy, token header, needs a 0.0.0.0 bind in the box. | Not yet: needs an in-box 0.0.0.0→loopback bridge plus an HTTP proxy with Host rewrite. |
| e2b | `https://<port>-<id>.e2b.app`, any port, HTTP only, likely 0.0.0.0 bind. | Same as daytona. |
| vercel | Ports fixed at create, at most 4. | No. |

The host side binds the port the box's CLI chose, never another: the `redirect_uri` is
part of the signed authorize request and is sent again at the token exchange, so a
rewritten port fails the login.

### Launching the box's desktop browser

- **Xvnc boxes** (docker, hetzner, digitalocean, plain vz, the clouds): TigerVNC on
  `:1`, `DISPLAY=:1` baked in. `agentbox-vnc-start` writes the desktop launcher
  `$HOME/.local/share/agentbox/desktop/open-browser` (`agent-browser --session desktop
  open --headed`, in a progress window); `desktopOpenCommand` (now in
  `sandbox-core/src/box-browser.ts`) prefers it and falls back to `agent-browser open
  --headed`. Runs as `vscode`. `box.vncEnabled` is the record's flag, on by default.
- **vz-omarchy**: greetd logs `vscode` into Hyprland; `/etc/profile.d/agentbox.sh`
  exports `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY`, `DISPLAY=:0`. The guest's browser is
  Google Chrome (`google-chrome-stable`, the default `.desktop`), and there is no
  `/usr/bin/chromium`. Hyprland's config is Lua, so `hyprctl dispatch exec -- "<cmd>"` is a
  Lua syntax error; `hyprctl` also needs `HYPRLAND_INSTANCE_SIGNATURE` (the newest dir under
  `$XDG_RUNTIME_DIR/hypr`), which an SSH exec lacks. What works (measured on a live box):
  `HYPRLAND_INSTANCE_SIGNATURE=<sig> omarchy-launch-browser <url>`, Omarchy's own launcher,
  which starts the default browser as a user unit and focuses it. Bases baked so far
  carry Chrome's `SingletonLock` naming the bake host (`vzobake-…`), and Chrome on a box
  (another hostname) refuses to start with it, so the launch drops a lock that names
  another host, and the bake now removes it while generalising.
- **vz-macos**: Screen Sharing with `vscode` auto-logged in. No agent-browser. `open
  <url>` in the console session (`launchctl asuser <uid>`) uses the guest's default
  browser (Safari).
- Never through `xdg-open` / `$BROWSER` in the box: those are the shim, which would send
  the link back to the relay as another `browser.open`.
- `hasNativeScreen(provider)` (vz-macos, vz-omarchy) or `box.vncEnabled` says the box has
  a display.

## Design

### Callback detection (`packages/sandbox-core/src/link-callback.ts`)

`detectLoopbackCallback(url)`: the URL's `redirect_uri` / `redirect_url` / `redirectUri`
/ `redirectUrl` / `callback_url` / `callbackUrl` parameter, or the same one level down
in a parameter that is itself an http(s) URL (`next=`, `continue=`). It counts only when
the redirect is plain `http://` to `localhost`, `127.0.0.1` or `[::1]` with an explicit
port of at least 1024. The link itself pointing at loopback is a dev server, not a
callback.

Both pieces live in `@agentbox/sandbox-core` (moved from the relay) because a CLI
login uses them too: `agentbox codex login --browser` and `credentials add|renew
codex … --browser` run Codex's native browser login in a throwaway container and
carry its `localhost:1455` callback in through the same forward
(`runLoopbackLogin` in `@agentbox/cli-kit`, dialing with `dockerPortPipeArgv`).

### The forward (`packages/sandbox-core/src/link-forward.ts`)

`openCallbackForward({port, path, dial})` binds `127.0.0.1:<port>` (and `[::1]:<port>`
when it can) on the hub's machine and, per connection, opens a fresh stream to the
box's `localhost:<port>` through the provider's `dial` and pipes the two. Before binding
it connects to `127.0.0.1:<port>`: libuv binds with `SO_REUSEADDR`, so without that
probe a specific-address bind could sit on top of a Mac service listening on
`*:<port>`.

Lifetime: closed 5 s after the request for the callback path has been answered (room
for a success page's assets), when the offer is dismissed, expires or is sent to the
box, or after 10 minutes, whichever is first. A connection the box cannot take is
answered `502` with a one-line reason.

Port taken here: the forward is not opened and the offer says so
(`callback.reason: 'port-in-use'`); with a display the card steers to the box, without
one it says the login will not complete here. It never binds another port (see above).

### Where it is set up (`offerBrowserOpen`)

The relay owns no provider, so the hub-side facts come through `BoxLinkOps`
(`preference`, `hasDisplay`, `openInBox`, `portDial`). The relay builds its own default
(`box-link-ops.ts`) from the box record and the provider modules the process already
loads, so the hub and the lean relay behave the same; `RelayServerOptions.boxLinks`
overrides it.

1. Budget as before (drop / approved / needs a human).
2. `box.openLinksIn` and whether the box has a display. `box` and `ask` mean nothing for
   a box without one: the link goes to the human's machine as before.
3. Approved and set to `box`: open it in the box, whoever is attached. No forward (the
   box's browser reaches its own loopback).
4. Otherwise, if the URL is a loopback login, open the forward FIRST (not on a control
   box: `remote-hub`), so the redirect finds a listener however fast the human signs in.
5. Offer or open as before. `ask` never sets `autoOpen`. The card carries `targets`,
   `preferredTarget` and `callback`, and its `message` states the callback's fate so
   surfaces that predate the fields still say it.
6. Answer `openIn: 'box'`: drop the forward, open in the box. Dismissed or expired: drop
   the forward. Opened here: the forward stays until the callback or the timeout.

### `agentbox-ctl open` no longer opens in the box itself

The relay now answers `browser.open` with `routed: true` when it decides where the link
goes; ctl then opens nothing itself. Without `routed` (no relay, an older relay, or
`AGENTBOX_PROMPT=off`) ctl opens it in the box's browser as it always did. An older ctl
in an older image keeps opening it in the box AND mirroring, which is the old behavior.

### Config: `box.openLinksIn`

`host` (default) | `box` | `ask`, global or project config, read at offer time (a change
applies to running boxes at once). `host` keeps today's zero-click behavior, and with
the forward a CLI login now completes from the Mac. Not a create flag: it is a
preference about the human, not a property of the box; the card's buttons override it
per link.

### What each surface shows

- A box **without** a display: one action, as before ("Open link"), plus the callback
  line when the link is a login that is not forwarded.
- A box **with** a display: "Open here" and "Open in box", the `preferredTarget` one as
  the primary button, plus Dismiss.
- CLI footer band: `y Here · b In box · n No`; dashboard: the same keys; `agentbox agent
  approve <id> --in-box`.

## Tray contract

The tray reads `GET /api/v1/approvals` and answers `POST /api/v1/approvals/{id}/answer`.
New, all optional and additive (an older tray keeps working: it opens on the Mac, which
the forward now makes work for logins):

- On an approval with `kind: "open-link"`:
  - `targets: ["host", "box"]`: present only when the box has a display. Show a second
    action, **Open in Box**.
  - `preferredTarget: "host" | "box"`: the default action (the notification's primary
    button, the menu row's click).
  - `callback: {port, path, forwarded, reason?}`: a login. `forwarded: true` needs
    nothing; `forwarded: false` should steer to Open in Box when `targets` has it, else
    show the reason. `message` already carries a readable sentence for both.
  - `autoOpen` is never set under `box.openLinksIn: ask`, so the tray shows a card
    instead of opening.
- Answer "Open in Box" with `{"answer": "y", "openIn": "box"}` and open nothing locally.
  "Open here" stays `{"answer": "y", "openedByClient": true}` after opening the URL.
- The notification category for `open-link` needs a third action when `targets` has
  `box` (a category's actions are fixed when registered, so register a second category,
  e.g. `OPEN_LINK_BOX`, and pick it per notification).

## Phases

1. **Relay contract and callback forward** (done): `link-callback.ts`,
   `link-forward.ts`, `offerBrowserOpen` targets + forward, `openIn` on answers,
   `box.openLinksIn`, `routed` on `browser.open`, ctl defers to the relay.
2. **Provider carriage** (done for docker, hetzner, digitalocean, vz, vz-omarchy,
   vz-macos): `box-link-ops.ts`; `boxBrowserCommand` per desktop (Xvnc launcher,
   Hyprland, macOS `open`).
3. **Hub API + web** (done): `targets` / `preferredTarget` / `callback` on approvals,
   `openIn` on answers, the web card's two buttons and callback line.
4. **CLI surfaces + docs** (done): footer and dashboard `b` key, `agent approve
   --in-box`, public docs.
5. **Tray**: the contract above, in `../agentbox-tray` (owned by another session).
6. **More carriage**: remote-docker (exec through the engine), daytona and e2b (in-box
   0.0.0.0 bridge + preview proxy with Host rewrite), and a remote hub (the PC's own
   relay or CLI opens the listener and tunnels through the hub). See the backlog.
