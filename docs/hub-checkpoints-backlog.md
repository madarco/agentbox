# Hub checkpoints by repo — backlog

Follow-ups of [`hub-checkpoints-plan.md`](./hub-checkpoints-plan.md). None of them blocks the fix.

| # | Item | Why it is open | Where |
|---|---|---|---|
| H1 | Docker boxes on a worker hub keep path-keyed images | A worker refuses bare `docker` (no checkout), so only a hand-built docker box on a control box could hit it; the docker store (`agentbox-ckpt-<hash>:<name>` tags + `~/.agentbox/checkpoints/<hash>`) would need the same scope parameter | `packages/sandbox-docker/src/checkpoint.ts` |
| H2 | The laptop `agentbox hub worker` (`control-plane.ts` `createBox`) ignores `opts.snapshot` altogether | It predates checkpoints on the clone path and builds every box from the base; give it the same `resolveWorkerCheckpoint` call | `apps/cli/src/commands/control-plane.ts` (~1118) |
| H3 | Plugin providers with their own `checkpoint.create` stay path-keyed on a worker hub | They read `box.projectRoot`; `checkpointScopeOf` reaches them only after an SDK republish and a plugin rebuild. Generic plugins (on `createCloudProvider`'s `makeCloudCheckpoint`) are covered once the SDK is republished | `packages/provider-sdk`, `docs/provider-plugins.md` |
| H4 | Web UI: show the repo groups and the hub default | The UI lists `?global=1` and keeps working (repo groups are labelled by repo); it has no button for the hub default and no segment delete for unmatched groups | `apps/hub/app/(dashboard)/…/checkpoints` |
| H5 | Moving a checkpoint between PCs / from a PC store to the hub | Out of scope by design; the repo key makes it possible (same scope string on both sides) | — |
| H6 | `set-default` without `--provider` for a hub checkpoint that exists for several providers refuses | Correct but terse; could offer a pick on a TTY | `apps/cli/src/commands/checkpoint.ts` |
| H7 | Adoption runs on every list/remove/default/worker create | A readdir of the cloud store per call; cheap at today's sizes. Memoize per process once nothing is left to adopt | `apps/hub/app/(projects)/lib/checkpoints.ts` |
| H8 | `evaluateCheckpoint` / `warnCheckpointAgentMismatch` on the PC read the PC store only | For a hub create the PC can not tell a stale or foreign-agent checkpoint; the hub could return the manifest's fingerprint/agents with the resolution | `apps/cli/src/checkpoint-lookup.ts` |
| H9 | An adopted pre-scope worker box lands in the repo-root scope even if it was built for a subfolder | The old record never stored the folder; nothing on the hub knows it. Re-capture from a new box, or move the manifest by hand | `apps/hub/app/(projects)/lib/checkpoints.ts` (`adoptWorkerCheckpoints`) |
| H10 | A clone of a worker-built box re-derives its scope from the origin (repo root), dropping a subfolder | `clone-carry.ts` marks `checkpointScope` `n/a`; carrying it needs the clone path to pass it to `provider.create` | `apps/hub/lib/boxes/clone-carry.ts` |
| H11 | The provider SDK must be rebuilt and republished for plugin providers to get scope-aware creates/captures | Additive only (no `SDK_API_VERSION` bump); until then a plugin's inlined `createCloudProvider` ignores `checkpointScope` and stays path-keyed, falling back silently on a worker hub as before | `packages/provider-sdk` |
| H12 | `checkpoint rm` does not clear a `box.defaultCheckpointRemoteDocker` (or DigitalOcean) project pointer | Pre-existing: `sweepDanglingDefaults` walks a fixed key list that predates those providers; seen in the live check of this change | `apps/hub/lib/hub-backend.ts` (`sweepDanglingDefaults`) |
