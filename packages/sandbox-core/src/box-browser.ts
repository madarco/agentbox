/**
 * Opening a URL in a box's OWN desktop browser, the one a human sees through the
 * box's screen (VNC viewer or the vz native window). Used by `agentbox screen`
 * to show the box's web app, and by the relay when a link the box opened should
 * go to the box rather than the human's machine.
 *
 * Never through `xdg-open`/`$BROWSER`: in a box those are the `agentbox-open`
 * shim, which sends the link back to the relay as another `browser.open`.
 */

/** Which desktop the box's screen shows, so which launch works there. */
export type BoxDesktop =
  /** Xvnc `:1` + the agentbox desktop launcher (docker, hetzner, digitalocean, vz, the clouds). */
  | 'xvnc'
  /** Omarchy's Hyprland session (vz-omarchy). */
  | 'hyprland'
  /** A macOS guest's Aqua session (vz-macos). */
  | 'macos';

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Path of the in-box browser launcher that `agentbox-vnc-start` writes on every
 * VNC start (it wraps `agent-browser open` in an xterm progress window, which
 * doubles as the desktop dock's loading indicator while the first launch
 * downloads Chromium). `$HOME` is expanded in the box: the box user's home
 * differs per base image.
 */
const DESKTOP_LAUNCHER = '"$HOME/.local/share/agentbox/desktop/open-browser"';

/**
 * The shell command that opens the box's browser at `target`, preferring the
 * desktop launcher.
 *
 * The launcher branch is backgrounded on purpose: it lives as long as the
 * launch does (its progress window is the whole point), and an arm64 box's
 * first launch — a ~150MB Playwright Chromium download; x86_64 boxes exec the
 * baked Google Chrome — outruns any exec timeout the caller would be willing
 * to wait on. It reports its own failures on the desktop, in
 * the window that showed the progress.
 *
 * The fallback branch (a box whose VNC never started, or an image baked before
 * the launcher existed) stays in the foreground, so its exit code still reaches
 * the caller the way it always did.
 */
export function desktopOpenCommand(target: string): string {
  const url = shellQuote(target);
  return (
    `if [ -x ${DESKTOP_LAUNCHER} ]; then nohup ${DESKTOP_LAUNCHER} ${url} >/dev/null 2>&1 & exit 0; fi; ` +
    `exec agent-browser open --headed ${url}`
  );
}

/**
 * A `bash -lc` command, run as the box's desktop user (`vscode`), that opens
 * `target` in the browser on the box's screen.
 *
 * - Hyprland: Omarchy's own `omarchy-launch-browser` (the default browser,
 *   started as a session unit so it outlives this exec, then focused). It needs
 *   the compositor's `HYPRLAND_INSTANCE_SIGNATURE`, which an SSH exec lacks.
 *   A Chrome profile lock naming another host (bases baked before the bake
 *   cleared it) makes Chrome refuse to start, so that lock is dropped first.
 *   Falls back to the xvnc launch when there is no session or launcher.
 * - macOS: `open` in the logged-in console session (`launchctl asuser`, which
 *   needs root; plain `open` from an SSH session can fail to reach
 *   LaunchServices). The guest's default browser, Safari unless changed.
 */
export function boxBrowserCommand(desktop: BoxDesktop, target: string): string {
  const url = shellQuote(target);
  if (desktop === 'macos') {
    return (
      `sudo -n launchctl asuser "$(id -u)" /usr/bin/open ${url} 2>/dev/null || ` +
      `exec /usr/bin/open ${url}`
    );
  }
  if (desktop === 'hyprland') {
    return (
      `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; ` +
      `sig=$(ls -t "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -1); ` +
      `if [ -n "$sig" ] && command -v omarchy-launch-browser >/dev/null 2>&1; then ` +
      `for d in "$HOME/.config/google-chrome" "$HOME/.config/chromium"; do ` +
      `l=$(readlink "$d/SingletonLock" 2>/dev/null) || continue; ` +
      `[ "\${l%-*}" = "$(hostname)" ] || rm -f "$d"/Singleton*; done; ` +
      `HYPRLAND_INSTANCE_SIGNATURE="$sig" omarchy-launch-browser ${url} >/dev/null 2>&1 && exit 0; fi; ` +
      desktopOpenCommand(target)
    );
  }
  return desktopOpenCommand(target);
}

/** The desktop a box of `provider` shows, by provider name. */
export function boxDesktopFor(provider: string): BoxDesktop {
  if (provider === 'vz-macos') return 'macos';
  if (provider === 'vz-omarchy') return 'hyprland';
  return 'xvnc';
}
