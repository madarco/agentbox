# Your own box instructions: backlog

What is still open after PR #638 (`agentbox instructions`, `GET/PUT
/api/v1/settings/box-instructions`, `POST /api/v1/boxes/{id}/instructions/apply`).
The design is in [`agents.md`](./agents.md), "The box system prompt and your own
box instructions". None of these are fixed yet.

## 1. A removed person's block stays in their boxes

- **Where:** `apps/hub/app/(boxes)/lib/box-removal.ts`, `boxesRemovalStep`.
  It clears the owner and stops the box, but does not touch the box's
  instructions.
- **Effect:** the stopped, unassigned box still has the removed person's text in
  `/etc/claude-code/CLAUDE.md`, codex's `/etc/codex/config.toml`, opencode's
  `instructions` file and openclaw's copy. A later reassign replaces it (the
  `box-instructions` assign step). A box that someone starts without a reassign
  runs with the removed person's rules.
- **Related:** `boxInstructionsAssignStep`
  (`apps/hub/app/(user)/lib/box-instructions.ts`) returns ok from its
  `!ctx.record` branch ("this hub has no record of the box") without changing
  anything. So a reassign on a hub that has no record of the box reports success
  and leaves the previous owner's text in place.
- **Fix direction:** strip the block (`applyBoxInstructions(exec, null)`) in the
  removal step before the stop, while the box is still running. Make the
  `!ctx.record` branch fail, or at least warn, the way the git identity step does
  for a box it cannot reach.

## 2. Creates that bypass the hub pass no owner

- **Where:**
  - the docker branch of `apps/cli/src/agents/command/create-action.ts`
    (around line 1133)
  - `cloudAgentCreate` (`apps/cli/src/commands/_cloud-agent-create.ts`)
  - the dashboard's docker create (`apps/cli/src/commands/dashboard.ts`, around
    line 569)
- **Effect:** these call the provider's create in the CLI process, without
  `ownerUserId` or `hasUsers`. On a hub with users, such a box gets the
  hub-wide `~/.agentbox/hub/box-instructions.md`, or none once the first
  owner has adopted that file, instead of its owner's text. The adoption
  (`adoptHubWideBoxInstructions`) runs only at hub boot, so a hub that gains
  users while it runs keeps serving the hub-wide file to these creates until the
  next restart.
- **Fix direction:** move these creates behind the hub `/api/v1` like the rest
  (CLAUDE.md, "Do the work behind the hub /api/v1"), or pass the owner the hub
  would assign. Run the adoption when the first person is added, not only at
  boot.

## 3. The settings procedures read the local disk on the Postgres/plane path

- **Where:** `settings.boxInstructions` and `settings.setBoxInstructions` in
  `apps/hub/app/(system)/lib/procedures.ts` do not use `withBackend`.
- **Effect:** on the plane path (no in-process host backend) they read and write
  `~/.agentbox/hub` of whatever process serves the request, instead of
  answering `backend_unavailable` as the other host-state routes do.
- **Fix direction:** add `.use(withBackend)` to both, or route them through a
  backend method, so they behave like `gitAccess`.
