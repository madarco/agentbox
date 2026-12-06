# Apple VZ provider: backlog

Open items found while running the vz gate live (2026-12-06). The plan is [`apple-vz-provider-plan.md`](./apple-vz-provider-plan.md).

- **vz-macos web VNC picture is black.** The guest's `ScreensharingAgent` has no Screen Recording (TCC) grant (`screensharingd`: `screenCaptureFlag 0`, "Unable to capture screen"), and `kickstart` cannot give it on current macOS. Options: grant it at bake (UI automation of the System Settings toggle, or a base with SIP off writing the system TCC.db), or serve VNC from the host helper with the private `_VZVNCServer` as tart does (works headless and for every guest). The native window and `screen --screenshot` work.
- **A vz-macos re-bake failed once with `Failed to lock auxiliary storage (VZErrorDomain 2)`** at the builder's first boot, right after `VZMacOSInstaller` finished, with no other macOS VM running. The re-bake before it succeeded with the same code. Likely the installer's VM still holding `aux.img`; retry the first boot on that error, or wait for the installer's VM to release it.
- **A box is created from a stale base without a word.** After that failed re-bake, `create` booted the previous base (an older ctl) and the box failed later on a host-initiated token. A fingerprint mismatch at create should at least warn.
- **e2e: `prepare again is a fast no-op` fails under `--reuse-bake` after a runtime change.** The reused base no longer matches, so the second prepare re-bakes. The step could compare against the fingerprint the run expects, or S1 could re-bake in its bake step when the reused base is stale.
