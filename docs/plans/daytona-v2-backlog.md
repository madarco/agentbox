# Daytona v2 backlog

Items deferred from [`daytona-v2-plan.md`](./daytona-v2-plan.md), and the open live checks.

## Live checks waiting on the owner's host

- **Phase 0 PoC:** done 2026-12-14; findings in the plan.
- **Release e2e:** `pnpm e2e` with the Daytona scenarios against the packed CLI (needs `DAYTONA_API_KEY`). First live run of the v2 backend end to end: prepare, create, attach, pause/resume with a dev server, idle pause, checkpoint create/boot/rm, destroy, a host action (git push) through the bridge.
- **v0 cleanup:** destroy lab-116 / lab-117 on Daytona v0; delete the v0 `agentbox-*` snapshots and the `agentbox-credentials` volume; delete the v2 images Daytona copied from the v0 snapshots (`migration/v0/summary` lists them).
- **`wakeOnRequest: true` is unmeasured** (Phase 0 measured only `false`): check that a box the Daytona idle backstop paused resumes on the hub's next poll, and that a host-paused box stays paused (its poller is stopped first).
- **Confirm the keys URL** `https://app.daytona.com/dashboard/keys` (the login wizard opens it; the docs list only `/dashboard/sandboxes`).

## Deferred

- Exec and file transfer over an SSH ControlMaster (the hetzner model), instead of the SDK toolbox. Out of scope for the migration.
- Memory snapshots (`sandbox.createSnapshot` / `createFromSnapshot` / `fork`) as a "fork a running box" feature. Not used by checkpoints.
- `cloudVolumesUsable` in `@agentbox/sandbox-cloud` still names the v0 `linux-vm` class. No built-in backend has `ensureVolume` any more, so it decides nothing today. Remove it with the volume seeding path, or keep it for a plugin backend that has volumes.
- A Daytona managed **bucket** volume is shared live between boxes (Phase 0: visible in another box within 15 s). It could hold credentials again, but a box with a volume attached cannot pause. Revisit only if Daytona lifts that.
- **Pre-existing (from #746):** `cloud-provider.ts` records `idleStopMs: appliedTimeoutMs ?? 0` for any inactivity-model backend. A create path that passes no `timeoutMs` to a backend that reports no `sessionTimeoutMs` gets a box the host never idle-pauses. Daytona always reports one; e2b and plugin backends may not.
- The bridge preview token is re-minted on a refused poll (one failed poll an hour). Re-minting it ahead of `expiresAt` would avoid that poll, and needs the expiry carried through the relay registration.
- `pause` and `start` on a box Daytona paused at the 24 h lifetime cap resume it with memory. Whether Starter's "sessions up to 24 hours" also caps the re-anchored lifetime was not measured past 24 h.
- Swap (`box.swap`) on a v2 box: a VM with its own kernel, so `swapon` over exec should work as it does on hetzner/e2b. Unmeasured and not wired.
- `docs/cloud-create-flow.md` still walks a v0 Daytona create in its Daytona-specific parts (marked with notes pointing at `cloud-providers.md` §2). Rewrite those sections for v2.
- The provider SDK (`@madarco/agentbox-provider-sdk`) needs no republish for this change: no exported type changed (`refreshPreviewUrl` already returned `CloudPreviewUrl` with a `token`). Re-check if a later phase changes `CloudBackend`.
- The record's `sessionDeadlineEpochMs` for a Daytona box is create + the idle window (25 min), so the UI shows that as the session end; the real wall-clock lifetime is 24 h. Cosmetic for an inactivity-model backend; leave it out or base it on the lifetime.
- A refused *bridge* token on a Daytona box (not an expired preview token) still re-mints the preview token on every backoff (two API calls per cycle, up to every 30 s) until the box re-registers. Rate-limit the re-mint, or tell the two refusals apart by the proxy's answer.
- **Tray (`../agentbox-tray`, sibling repo, not reachable from the box):** `Sources/AgentBox/Setup/SetupProviderModel.swift:75` links the Daytona keys page on app.daytona.io (now app.daytona.com/dashboard/keys); the `HubClient.swift:511` comment says Daytona fixes the size at bake (it applies it per box at create now).
