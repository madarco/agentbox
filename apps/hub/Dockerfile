# AgentBox hub — self-host / control-box image.
# Build context is the REPO ROOT (the app needs its workspace deps):
#   docker build --network=host -f apps/hub/Dockerfile -t agentbox-hub .
# Or via the bundled compose: `docker compose up` from apps/hub/.
#
# Ships the FULL hub: server.ts (relay daemon + Next UI + resident create worker)
# from the standalone build — the same artifact `agentbox hub` spawns — NOT the
# `next start` [...path] plane. SQLite store (no Postgres container).

FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile
# Build the app's workspace deps (dist/) in dependency order, then assemble the
# spawnable standalone hub (next build + esbuild-bundled server.ts + chunks).
RUN pnpm turbo run build --filter=@agentbox/hub
RUN pnpm --filter @agentbox/hub build:standalone
# The agentbox CLI too: the hub's queue (web-UI creates, queued agent runs) and
# the host-app launchers spawn `node $AGENTBOX_CLI_ENTRY …` — without a built
# CLI the control box can list boxes but never create one from the UI.
RUN pnpm turbo run build --filter=@madarco/agentbox

FROM node:22-slim AS runtime
WORKDIR /repo
RUN corepack enable
# git + git-lfs + openssh-client: the resident create worker clones the repo
# VPS-side (git-lfs so an LFS repo's objects fetch over HTTPS with the leased
# token instead of hard-failing the checkout — `git lfs pull` needs the binary
# on PATH), and a hetzner box needs ssh/scp on PATH for its ControlMaster.
# `gh` is what makes the hub's own git work in `hub.gitAuth=gh` mode: it backs
# the credential helper for clone/push (via `gh auth setup-git`) and serves the
# `gh.pr.*` / `gh.api` host actions, which exited 127 here before. Installed from
# GitHub's apt repo — Debian's own package lags badly.
RUN apt-get update && apt-get install -y --no-install-recommends git git-lfs openssh-client rsync ca-certificates curl gnupg \
  && mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
# Queue worker + host-app spawns re-exec the CLI from this entry.
ENV AGENTBOX_CLI_ENTRY=/repo/apps/cli/dist/index.js
# Each provider's own findStagedCliRuntimeRoot only probes next to its own
# bundle, so from the hub bundle it misses the staged tree and falls back to
# hashing packages/** source — a DIFFERENT base fingerprint than the CLI baked with, so the hub rejects every PC-baked custody record. Pointing
# AGENTBOX_RUNTIME_ROOT at the staged tree makes the hub compute the same
# fingerprint the CLI does, so shared bake records are recognized as baked.
ENV AGENTBOX_RUNTIME_ROOT=/repo/apps/cli/runtime
# resolveDockerBuild does NOT read AGENTBOX_RUNTIME_ROOT (only daytona's copy
# does), so the docker provider needs its own pointer at the same staged tree.
ENV AGENTBOX_DOCKER_CONTEXT=/repo/apps/cli/runtime/docker
# The whole built monorepo: the standalone bundle ships no node_modules, so its
# externals (next, react, pg, better-auth, kysely, the cloud SDKs) resolve from
# the workspace node_modules present here. Not size-optimized; fine for a VPS.
COPY --from=build /repo .
# The hub runs from the CLI's STAGED copy of the bundle (apps/cli/runtime/hub),
# the same layout the npm package ships: its externals resolve from
# apps/cli/node_modules, which holds every one of them because they are CLI
# dependencies by construction (build-standalone.mjs enforces it). Running
# apps/hub/dist-standalone instead resolved from apps/hub/node_modules, which
# under pnpm holds only the hub's direct deps (`kysely` was already missing
# there), so the --ref image and the --package image resolved modules from two
# different trees. A module that does not resolve 500s every page that loads
# it, so fail the build here instead.
RUN node apps/hub/scripts/check-hub-externals.mjs apps/cli/runtime/hub/apps/hub/server.js
EXPOSE 8787
# server.ts self-migrates auth (ensureAuthReady) + the store on boot, so there is
# no separate migrate step. It anchors its own cwd from required-server-files.json.
# AGENTBOX_CLI_VERSION is what the relay reports on /healthz, and so what
# `agentbox hub status` shows. Same rule as Dockerfile.package: read the version
# that is actually built here, not the ref that was asked for.
CMD ["sh", "-c", "export AGENTBOX_CLI_VERSION=\"$(node -p \"require('/repo/apps/cli/package.json').version\")\"; exec node apps/cli/runtime/hub/apps/hub/server.js"]
