# Docker / remote-docker provider backlog

Open items for the two docker-shaped providers (`packages/sandbox-docker`,
`packages/sandbox-remote-docker`). Each entry: what, why, and the constraint that
shapes it.

## `box.dockerRunArgs` + `--docker-arg` (user-supplied `docker run` flags)

**What.** A way to add flags to the box's own `docker run` for the cases the built-in
set can't predict: `--shm-size`, `--sysctl`, `--ulimit`, an extra `--device` or
capability. Two surfaces:

- `box.dockerRunArgs: string[]` as a **global-config-only** key
  (`~/.agentbox/config.yaml`), shown by `agentbox config get box.dockerRunArgs`.
- A repeatable `--docker-arg <flag>` on `create` / `claude` / the other create-shaped
  commands, for one-off boxes.

The args go after agentbox's own flags (`runBox` in `packages/sandbox-docker/src/docker.ts`,
`buildRunArgv` in `packages/sandbox-remote-docker/src/backend.ts`) and before the image,
so the built-in caps can't be dropped by accident. Both providers must honour it.
Docs call it "you own the consequences", like `box.persistent`.

**Not from project config or `agentbox.yaml`.** A cloned repo controls those files.
Honouring the key there would let any repo add `--privileged` or `-v /:/host` to
the box and escape the sandbox at create time. The project layer and
`agentbox.yaml` must ignore it (warn if set). Only a per-repo trust prompt could
lift this, the same shape as the `carry` approval: show the exact flags, remember
the answer per repo and per flag-set hash, and ask again when they change.

**Plumbing.** Creates run in the hub worker, which ignores project config for some
jobs. The resolved list has to ride the create request (`/api/v1`) instead of being
read hub-side, or a remote hub would apply its own config to a laptop's box.

**Origin.** Issue #396 asked for this next to the `SYS_PTRACE` fix. The fix shipped
without it, since the default now covers that case. This stays the escape hatch for
everything else.

## A hub-built box is polled for a bridge it never runs

**Seen 2026-12-07** on a `docker:hub` box of a control box deployed from a branch: the hub logs
`[cloud-poller <id>] poll error: socket hang up` and `preview URL recovered (unchanged)` every
~2 s for the life of the box. The box itself works; the loop is noise and wasted SSH forwards.

**Cause.** A box the control box builds gets `AGENTBOX_CONTROL_PLANE_URL`, so its `agentbox-ctl`
runs the **forwarder** (`selectInBoxTransport` in `packages/ctl/src/commands/in-box-transport.ts`),
bound to the box's loopback, and talks to the hub's `/rpc` directly. No `/bridge/*` exists in
that box. But `registerBoxWithPlane` (`packages/sandbox-cloud/src/cloud-provider.ts`, the create
and the relaunch paths) still sends `bridgeToken` + `previewUrl` as adoption material, and the
register handler in `packages/relay/src/server.ts` starts a `CloudBoxPoller` for any `cloud`
registration that has both. For remote-docker the forward reaches the published `8788`, where
nothing listens on the container's interface, so docker-proxy resets the connection. The 2 s
cadence is `tryRecoverPreviewUrl`: an unchanged URL counts as a recovery and zeroes the backoff.

**Likely wider.** Every provider's hub-built box takes the same forwarder path, so e2b, vercel,
daytona and hetzner boxes on a control box probably poll in vain too (not checked live).

**Fix sketch.** Tell the relay which transport the box runs (a registration field, or "a box
registered with a lease origin and no bridge"), skip the poller for a forwarder box on every
register path (create, relaunch, `rehydrateFromState` in `packages/sandbox-docker/src/relay.ts`),
and keep the backoff growing when a recovery returns the same URL.

## Won't fix: a plain `docker` box adopted from another hub is treated as local

**Decision (2026-12-08): do not fix.** Kept here so the cause is known if it surfaces again.

A box whose provider is plain `docker` and whose record carries `cloud.controlPlaneUrl` (not
`hostSeeded`) runs on another hub's engine. A PC only gets such a record by adopting it from a hub
that runs `docker` boxes on its own engine, which means a machine running `agentbox hub expose`
(a Mac or Linux host) serving a second PC. A deployed control box never produces one: its hub
offers `remote-docker` (`docker:hub`), not `docker`, and `boxOwningHubIsLocal` already treats a
control-box-built `remote-docker` box as remote. A local docker box beside a control box has no
plane on its record and is unaffected.

On that second PC, every path that branches on `provider === 'docker'` treats the box as a local
container: `agentbox download <agent> --from <box>` (`pullTransportForBox`) and settings /
`credentials propagate` (`planPropagateTargets`) read or write this machine's docker volume, and
`shell`, `attach`, `cp`, `open`, `code` fail with "no such container".

PR #704 (closed, branch `fix/owning-hub-docker-boxes`) had the fix: `isLocalDockerBox` /
`isOtherHubDockerBox` in `@agentbox/core` (built on `boxOwningHubIsLocal`), and every such site
skips or refuses with one line naming the owning hub. It touched 32 files for a setup nobody uses,
so it was closed. A real remote path would also need the hub's `/boxes/{id}/exec` and `/file`
routes to serve `docker` boxes. If this comes back, restore that branch rather than starting over.
