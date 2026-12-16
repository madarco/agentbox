# Browser & screen

Give the agent a browser and watch the box's desktop over noVNC

Every box ships a real headed browser and a live VNC desktop. A coding agent can navigate sites, test its own web app, and you can watch it happen — the app it opens is exposed per [web-apps-and-tunnels](web-apps-and-tunnels.md), and the desktop runs alongside the agent from [run-an-agent](run-an-agent.md).

## Give the agent a browser

Vercel's [`agent-browser`](https://github.com/vercel-labs/agent-browser) is baked into the box image, so every box (docker, daytona, hetzner, vercel) has a working browser with no setup. On x86_64 boxes (every cloud provider, and docker on an Intel/AMD host) that browser is **full Google Chrome**, baked into the image. arm64 boxes (docker on Apple Silicon) have no Chrome build, so there agent-browser drives Playwright's Chromium — fetched on first browser use and reused from the project's own pinned Playwright build when present, so agent-browser and the project's Playwright share a single, current Chromium rather than a stale baked-in one.

The agent calls `agent-browser` directly from inside the box, and any GUI process renders to the box's VNC display — which is what you see through `agentbox screen` below.

`agent-browser` is the default, but it isn't the only stack: the standalone **`playwright-cli`** is also available for agents that prefer driving Playwright directly. Add it with `--with-playwright` (or pin it via the `browser.default` config key) — see [Playwright](#playwright) below.

```console
# inside the box (the agent runs these directly)
$ agent-browser session list
No active sessions
$ agent-browser open --headed https://example.com
```

`--headed` matters: `agent-browser` defaults to headless, which renders nothing on the VNC display.

> **TIP**
>
> The agent calls `agent-browser` itself — you don't have to. Sessions, auth, and cookies persist
> under `~/.agent-browser/`, surviving `pause`/`unpause` and `stop`/`start`, and are only wiped on
> `agentbox destroy`.

## Links the box opens

When something inside the box opens a URL — `agentbox-ctl open`, or anything that goes through `xdg-open` / `$BROWSER` (an agent's OAuth sign-in, `gh`, `git web--browse`) — it opens where you are: in your own browser by default, or in the box's own desktop browser.

Opening a link needs no approval: it is part of the safe host-action subset (`box.autoApproveSafeHostActions`, on by default), so the tab just appears. It is rate-limited instead of gated — 2 links per 30s and 10 per 10 minutes per box, and an identical link repeated within 30s is dropped — so a looping agent can't bury you in tabs. Past that budget the link arrives as an **Open link** card in the attach footer, `agentbox dashboard`, the hub UI, or the menu-bar app, and opens when you take it.

The link opens on **your** machine, not on whatever machine the relay runs on. With a [remote hub](deployed-hub.md) the two are different computers, so the link is offered to whichever surface you're actually at; exactly one of them opens it, however many are watching. With nothing attached and the hub running locally, it just opens.

### Here or in the box

A box with a desktop (VNC on, the default for Linux boxes, or a vz-macos / vz-omarchy screen) can open the link in its own browser instead, the one you see with `agentbox screen`. `box.openLinksIn` picks where a link goes when nobody chooses:

| Value            | What happens                                                    |
| ---------------- | --------------------------------------------------------------- |
| `host` (default) | Opens on your machine, no card.                                 |
| `box`            | Opens in the box's desktop browser, no card.                    |
| `ask`            | Every link shows a card with **Open here** and **Open in box**. |

```bash
agentbox config set box.openLinksIn ask
```

The setting is read when the link arrives, so it applies to running boxes at once. A box without a desktop always opens links on your machine. A card offers both choices whatever the setting: in the attach footer and the dashboard press `y` to open it here, `b` to open it in the box, `n` to dismiss it; `agentbox agent approve <id> --in-box` does the same from a script.

### Signing in from the box

A CLI that logs in from inside the box (`claude`, `gcloud`, `gh` in web mode) waits for the provider's redirect on the box's own `localhost:<port>`. When that link opens on your machine, the hub listens on your `localhost:<port>` for the length of the sign-in and carries the callback into the box, so the login completes from your browser. The listener closes a few seconds after the callback, when the card is dismissed or sent to the box, or after 10 minutes.

This works for docker, hetzner, digitalocean and vz boxes with the hub on your machine. When it cannot (the port is already used on your machine, a remote hub, or a provider that cannot forward a port yet: daytona, e2b, vercel, remote-docker), the card says so: open the link in the box instead, which reaches the box's `localhost` directly.

Set `box.autoApproveSafeHostActions=false` to be asked about every link (and every other host action).

## Playwright

The Playwright runtime ships in the image; a project's own Playwright tests use the Chromium that project pins, which the project installs itself (`npx playwright install chromium`; on arm64 boxes `agent-browser`'s first launch does it and shares that same binary, so nothing version-mismatched is baked in). Add `--with-playwright` to also install the standalone Playwright CLI in the box:

```bash
agentbox claude --with-playwright
```

To make it the default, set the `browser.default` config key. See [configuration](configuration.md) for the browser-stack keys and precedence, and [CLI commands](cli.md) for all flags.

## Live screen

Every box runs a noVNC desktop. `agentbox screen <box>` opens that viewer in your host browser, auto-unpausing paused boxes and starting stopped ones first. The per-box VNC password is embedded in the URL, so you land straight on the desktop.

```bash
agentbox screen mybox
```

The desktop has a window manager, the AgentBox wallpaper (paper to every edge with the logo centred, whatever size the desktop is), and a small **icon dock** centred on the bottom edge. Everything on it is in the wallpaper's palette: the dock, the window titlebars, and the terminal, which opens light (ink on paper) with an ANSI palette to match. The dock carries: a Terminal button, a Browser button, and one icon per open window. Click an icon to raise that window, drag titlebars to move them, `Alt+Tab` to cycle; the browser runs undecorated (it is always maximized, and its tab strip already carries the title), so right-click its dock icon for the window menu. Nothing to enable — it's part of the desktop whenever VNC is on. The Browser button opens a browser of your own, separate from the agent's, so clicking it never navigates the page the agent is working on.

A launch puts a small **progress window** on the desktop (on an arm64 box the first one also has to download its Chromium, so it is not instant) (and an entry in the dock) that counts the seconds and closes itself once the browser is up. A launch that fails leaves that window open with the error in it. The same window appears when `agentbox screen` or the hub opens a box's browser for you, so an empty desktop always tells you whether something is on its way.

`screen` is distinct from [`agentbox url`](web-apps-and-tunnels.md): `url` opens the box's web _app_; `screen` opens the _desktop_ viewer. See [CLI commands](cli.md) for all flags (`--print`, `--loopback`, `--ttl`).

Opt out at create time with `--no-vnc`:

```bash
agentbox create --no-vnc
```

> **HEADS UP**
>
> `--no-vnc` disables the desktop for the box's whole lifetime — `agentbox screen` then refuses with
> a "VNC is disabled" message. Recreate the box to re-enable it.

This works end-to-end on the cloud providers too ([daytona](daytona.md), [vercel](vercel.md), [hetzner](hetzner.md)): the same noVNC desktop, reached via the provider's preview URL. The desktop is reachable from every surface — the `(VNC)` link in `agentbox ls`, the tray's **Open VNC**, and the hub UI — not just `agentbox screen`.

**Paste into the screen.** Command-V on the noVNC screen (Control-V off a Mac) pastes the viewer's clipboard into the box, on every provider with a screen: text only, viewer to box only. The host writes a small script (`agentbox-paste.js`) next to the box's `vnc.html` at every start (the cloud bootstrap, docker's VNC start, vz's boot), so a box made from an older image or base gets it at its next start, with no re-bake. It lets the browser paste into a hidden field (a real paste event, so no permission prompt, and it works in the hub's sandboxed screen proxy and the tray's window), sends the text to the VNC server as cut text, then sends Shift+Insert to the box. noVNC's own Clipboard panel still shows the box's clipboard for copying the other way. A page the browser cached before the install needs one reload.

> On daytona, vercel and e2b the viewer URL is **minted per click** rather than stored: those
> providers' signed preview URLs expire (an hour by default), so a URL printed into a box listing
> would be dead by the time you clicked it. The hub mints a fresh one on demand (`GET /api/v1/boxes/
> {id}/vnc`), which is why the box payload's `vncUrl` is `null` for them while `vncEnabled` is
> `true`. Docker and hetzner boxes have a stable Portless URL and carry it directly.

## Screen sharing

`agentbox screen` does more than open the noVNC viewer. When the box has a web service that declares `expose:`, it also opens a headed browser _inside_ the box pointed at the box's own web app — so you land on the running app rather than an empty desktop.

It's idempotent: if a browser session is already active (the agent is mid-task), `screen` leaves it untouched and never navigates the agent's page away.

```bash
agentbox screen mybox          # noVNC viewer + opens the web app inside the box's desktop
agentbox url mybox             # open the web app host-side
```

The most useful part is one origin from both sides: the in-box browser loads the same URL the host uses, so Next.js `allowedDevOrigins`, OAuth, and CORS behave identically on both sides. This holds across engines and cloud providers (see [local-docker](local-docker.md) for the Portless vs OrbStack details).

**From another device.** A box whose viewer lives on the hub machine's loopback (docker, hetzner and DigitalOcean forwards, [vz](vz.md#the-screen)) can still be opened from a phone or another computer through the hub web UI: when the request comes from another device, the hub serves the viewer itself under `/screen/<ticket>/`, sandboxed so the page never sees your hub sign-in. The ticket expires after 15 idle minutes and 12 hours at most. Cloud boxes with a public preview URL open directly, as before.

From [`agentbox dashboard`](background-and-parallel.md), the same two actions are chords on the selected box: `Ctrl-a s` (screen — noVNC viewer + in-box browser) and `Ctrl-a u` (url — web app host-side). They shell out to `agentbox screen` / `agentbox url`, inheriting the same Portless behavior.

> **TIP**
>
> Run `agentbox screen` while the agent is working and you'll see exactly what its browser sees.

The `expose:` service that makes the web app reachable is covered in [services-and-tasks](services-and-tasks.md).
