# Daytona v2 backlog

Items deferred from [`daytona-v2-plan.md`](./daytona-v2-plan.md), and the open live checks.

## Live checks waiting on the owner's host

- **Phase 0 PoC:** `packages/sandbox-daytona/scripts/v2-poc.mjs` (needs `DAYTONA_API_KEY`). The findings go into the plan's Phase 0 section, and Phases 1-5 wait on them.

## Deferred

- Exec and file transfer over an SSH ControlMaster (the hetzner model), instead of the SDK toolbox. Out of scope for the migration.
- Memory snapshots (`sandbox.createSnapshot` / `createFromSnapshot` / `fork`) as a "fork a running box" feature. Not used by checkpoints.
