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
# Pack the CLI the way a release does (the e2e pack chain: build, hub
# build:standalone, stage — the CLI build's onSuccess stages). The runtime stage
# installs THIS tarball with npm, so a --ref image runs the same flat npm tree a
# --package image does instead of the pnpm workspace, whose symlinked `next`
# cannot see its own deps (`@swc/helpers`) when it is loaded unrealpathed. Like
# the published package, the install resolves the CLI's dependency ranges from
# the registry, not from pnpm-lock.yaml. stage-runtime only warns on a missing
# source, so a tarball without the hub bundle fails here instead.
RUN test -f apps/cli/runtime/hub/apps/hub/server.js \
  && mkdir /pack && cd apps/cli && npm pack --silent --pack-destination /pack \
  && mv /pack/*.tgz /pack/agentbox.tgz

FROM node:22-slim AS runtime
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
# The packed CLI, installed exactly as Dockerfile.package installs the published
# one (same flags, same /opt/agentbox-cli symlink, same ENV and CMD below): the
# two deploy modes differ only in where the tarball comes from.
COPY --from=build /pack/agentbox.tgz /tmp/agentbox.tgz
RUN npm install -g --no-fund --no-audit --omit=optional /tmp/agentbox.tgz \
  && rm /tmp/agentbox.tgz \
  && ln -s "$(npm root -g)/@madarco/agentbox" /opt/agentbox-cli \
  && node /opt/agentbox-cli/dist/index.js --version

ENV NODE_ENV=production
ENV AGENTBOX_CLI_ENTRY=/opt/agentbox-cli/dist/index.js
# Same fingerprint rationale as Dockerfile.package: point the providers at the
# staged runtime tree so the hub hashes the base image the way the CLI did.
ENV AGENTBOX_RUNTIME_ROOT=/opt/agentbox-cli/runtime
ENV AGENTBOX_CLI_RUNTIME_DIR=/opt/agentbox-cli/runtime
ENV AGENTBOX_DOCKER_CONTEXT=/opt/agentbox-cli/runtime/docker
# Fail the build, naming the module, when the hub cannot load an external from
# where it runs. The npm package does not ship the checker, so it comes from the
# build stage.
COPY --from=build /repo/apps/hub/scripts/check-hub-externals.mjs /repo/apps/hub/scripts/hub-externals.mjs /opt/hub-checks/
RUN node /opt/hub-checks/check-hub-externals.mjs /opt/agentbox-cli/runtime/hub/apps/hub/server.js
EXPOSE 8787
# server.ts self-migrates auth (ensureAuthReady) + the store on boot, so there is
# no separate migrate step. It anchors its own cwd from required-server-files.json.
# AGENTBOX_CLI_VERSION is what the relay reports on /healthz, and so what
# `agentbox hub status` shows: the version that is actually built here.
CMD ["sh", "-c", "export AGENTBOX_CLI_VERSION=\"$(node -p \"require('/opt/agentbox-cli/package.json').version\")\"; exec node /opt/agentbox-cli/runtime/hub/apps/hub/server.js"]
