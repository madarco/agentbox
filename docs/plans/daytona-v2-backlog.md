# Daytona v2 backlog

Items deferred from [`daytona-v2-plan.md`](./daytona-v2-plan.md), and the open live checks.

## Live checks waiting on the owner's host

- **Phase 0 PoC:** done 2026-12-14; findings in the plan.

## Deferred

- Exec and file transfer over an SSH ControlMaster (the hetzner model), instead of the SDK toolbox. Out of scope for the migration.
- Memory snapshots (`sandbox.createSnapshot` / `createFromSnapshot` / `fork`) as a "fork a running box" feature. Not used by checkpoints.
- `cloudVolumesUsable` in `@agentbox/sandbox-cloud` still names the v0 `linux-vm` class. No built-in backend has `ensureVolume` any more, so it decides nothing today. Remove it with the volume seeding path, or keep it for a plugin backend that has volumes.
- A Daytona managed **bucket** volume is shared live between boxes (Phase 0: visible in another box within 15 s). It could hold credentials again, but a box with a volume attached cannot pause. Revisit only if Daytona lifts that.
- **Pre-existing (from #746):** `cloud-provider.ts` records `idleStopMs: appliedTimeoutMs ?? 0` for any inactivity-model backend. A create path that passes no `timeoutMs` to a backend that reports no `sessionTimeoutMs` gets a box the host never idle-pauses. Daytona always reports one; e2b and plugin backends may not.
- The bridge preview token is re-minted on a refused poll (one failed poll an hour). Re-minting it ahead of `expiresAt` would avoid that poll, and needs the expiry carried through the relay registration.
- `pause` and `start` on a box Daytona paused at the 24 h lifetime cap resume it with memory. Whether Starter's "sessions up to 24 hours" also caps the re-anchored lifetime was not measured past 24 h.
