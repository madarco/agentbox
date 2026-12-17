// Stage the on-disk runtime assets the bundled `agent-box` CLI needs as files.
//
// The CLI bundle (dist/index.js) is self-contained JS, but two things still
// have to exist on disk at runtime and cannot be bundled:
//
//   1. the host relay bin — spawned as a separate `node <bin> serve` process
//      (packages/sandbox-docker/src/relay.ts resolveRelayBin()).
//   2. the Docker build context — `docker build -f Dockerfile.box <context>`,
//      whose COPY lines reference packages/ctl/dist/bin.cjs,
//      apps/cli/share/..., packages/sandbox-docker/scripts/* by their
//      monorepo-relative paths.
//
// We mirror those exact relative paths under runtime/docker/ so Dockerfile.box
// needs zero changes. runtime/ sits next to dist/ in both the dev tree and the
// published package, so the resolvers anchor on it uniformly.

import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(scriptDir, '..'); // apps/cli
const repoRoot = resolve(cliRoot, '..', '..'); // monorepo root
const runtime = join(cliRoot, 'runtime');
const dockerCtx = join(runtime, 'docker');
const hetznerCtx = join(runtime, 'hetzner');
const digitaloceanCtx = join(runtime, 'digitalocean');
const daytonaCtx = join(runtime, 'daytona');
const vercelCtx = join(runtime, 'vercel');
const e2bCtx = join(runtime, 'e2b');

// Copies that land directly under runtime/ (not part of the docker context).
const direct = [['packages/relay/dist/bin.cjs', 'relay/bin.cjs']];

// Copies that reproduce the EXACT monorepo-relative path the Dockerfile.box
// COPY statements use, rooted at runtime/docker/ (the build context).
const dockerfileSrc = 'packages/sandbox-docker/Dockerfile.box';
const execBitFiles = new Set([
  'packages/sandbox-docker/scripts/agentbox-vnc-start',
  'packages/sandbox-docker/scripts/agentbox-dockerd-start',
  'packages/sandbox-docker/scripts/agentbox-sshd-start',
  'packages/sandbox-docker/scripts/agentbox-portless-trust',
  'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
  'packages/sandbox-docker/scripts/agentbox-open',
  'packages/sandbox-docker/scripts/gh-shim',
  'packages/sandbox-docker/scripts/git-shim',
  'packages/sandbox-docker/scripts/agentbox-tool-shim',
  'packages/sandbox-docker/scripts/chromium-resolver',
]);
const contextFiles = [
  'packages/ctl/dist/bin.cjs',
  'apps/cli/share/agentbox-setup/SKILL.md',
  'apps/cli/share/agentbox-identity/SKILL.md',
  'packages/sandbox-docker/scripts/agentbox-vnc-start',
  'packages/sandbox-docker/scripts/agentbox-dockerd-start',
  'packages/sandbox-docker/scripts/agentbox-sshd-start',
  'packages/sandbox-docker/scripts/agentbox-portless-trust',
  'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
  'packages/sandbox-docker/scripts/agentbox-open',
  'packages/sandbox-docker/scripts/gh-shim',
  'packages/sandbox-docker/scripts/git-shim',
  'packages/sandbox-docker/scripts/agentbox-tool-shim',
  'packages/sandbox-docker/scripts/chromium-resolver',
  'packages/sandbox-docker/scripts/custom-system-CLAUDE.md',
  'packages/sandbox-docker/scripts/claude-managed-settings.json',
  'packages/sandbox-docker/scripts/agentbox-codex-hooks.json',
  'packages/sandbox-docker/scripts/opencode-agentbox-plugin.js',
  'packages/sandbox-docker/scripts/pi-agentbox-extension.js',
  'packages/sandbox-docker/scripts/antigravity-agentbox-state.cjs',
];

let missing = 0;
function copy(srcRel, destAbs, exec = false) {
  const src = join(repoRoot, srcRel);
  if (!existsSync(src)) {
    console.warn(`[stage-runtime] WARN missing source (skipped): ${srcRel}`);
    missing++;
    return;
  }
  mkdirSync(dirname(destAbs), { recursive: true });
  // verbatimSymlinks keeps relative symlink targets intact (the hub standalone
  // tree relies on them); the default rewrites them to absolute source paths.
  cpSync(src, destAbs, { recursive: true, verbatimSymlinks: true });
  if (exec) chmodSync(destAbs, 0o755);
}

rmSync(runtime, { recursive: true, force: true });
mkdirSync(runtime, { recursive: true });

/**
 * Delete every .gitignore / .npmignore under `dir`. These arrive as a side
 * effect of copying build output that was itself produced from a git worktree;
 * inside a published package they only ever subtract files.
 */
function stripIgnoreFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) stripIgnoreFiles(full);
    else if (entry.name === '.gitignore' || entry.name === '.npmignore') rmSync(full);
  }
}

for (const [srcRel, destRel] of direct) {
  copy(srcRel, join(runtime, destRel));
}

// Hub standalone build — `agentbox hub` spawns this Next+relay server
// (packages/sandbox-docker/src/hub.ts resolveHubServer() looks for
// runtime/hub/apps/hub/server.js). Built by `apps/hub` `build:standalone`, which
// ships NO node_modules: the hub's externals (next/react/react-dom/pg/
// better-auth/kysely + cloud SDKs) resolve from the installed @madarco/agentbox
// package's own node_modules — a bundled pnpm store does not survive npm publish.
// Absent in a partial dev build (warn+skip) — a publish runs build:standalone
// first (apps/cli prepublishOnly).
copy('apps/hub/dist-standalone', join(runtime, 'hub'));

// Next's standalone output carries apps/hub/.gitignore along, and that file
// lists `/.next/`. npm-packlist honours a .gitignore found ANYWHERE inside the
// package, so leaving it here silently strips the whole Next production build
// from the published tarball — the hub then starts and dies with "Could not
// find a production build in the '.next' directory". Nothing in runtime/ is
// tracked by git, so an ignore file has no purpose here at all.
stripIgnoreFiles(runtime);

// Control-box deploy assets — `agentbox hub deploy hetzner` scp's these onto the
// VPS and builds the `app` service from them, so a package-mode deploy needs no
// repo clone at all (packages/sandbox-hetzner/src/hub-deploy-assets.ts resolves
// them here first, then falls back to the monorepo source paths in dev).
// docker-compose.yml is shipped VERBATIM and shared with the source path, so the
// service's environment/volumes block has exactly one definition.
const hubDeployFiles = [
  'apps/hub/docker-compose.yml',
  'apps/hub/docker-compose.package.yml',
  'apps/hub/Dockerfile.package',
];
for (const srcRel of hubDeployFiles) {
  copy(srcRel, join(runtime, 'hub-deploy', basename(srcRel)));
}

copy(dockerfileSrc, join(dockerCtx, 'Dockerfile.box'));
for (const srcRel of contextFiles) {
  copy(srcRel, join(dockerCtx, srcRel), execBitFiles.has(srcRel));
}

// Hetzner provider — flat list of files mirroring the basenames the
// `packages/sandbox-hetzner/src/runtime-assets.ts` resolver looks for. We
// drop them at runtime/hetzner/<basename> so the resolver only needs one
// candidate per asset in the published-CLI path.
const hetznerFiles = [
  ['packages/sandbox-hetzner/scripts/install-box.sh', 'scripts/install-box.sh', true],
  ['packages/ctl/dist/bin.cjs', 'ctl.cjs', true],
  ['packages/sandbox-docker/scripts/agentbox-vnc-start', 'agentbox-vnc-start', true],
  ['packages/sandbox-docker/scripts/agentbox-dockerd-start', 'agentbox-dockerd-start', true],
  ['packages/sandbox-docker/scripts/agentbox-portless-trust', 'agentbox-portless-trust', true],
  [
    'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    'agentbox-checkpoint-cleanup',
    true,
  ],
  ['packages/sandbox-docker/scripts/agentbox-open', 'agentbox-open', true],
  ['packages/sandbox-docker/scripts/chromium-resolver', 'chromium-resolver', true],
  ['packages/sandbox-docker/scripts/gh-shim', 'gh-shim', true],
  ['packages/sandbox-docker/scripts/git-shim', 'git-shim', true],
  ['packages/sandbox-docker/scripts/agentbox-tool-shim', 'agentbox-tool-shim', true],
  ['packages/sandbox-hetzner/scripts/custom-system-CLAUDE.md', 'custom-system-CLAUDE.md', false],
  [
    'packages/sandbox-docker/scripts/claude-managed-settings.json',
    'claude-managed-settings.json',
    false,
  ],
  ['packages/sandbox-docker/scripts/agentbox-codex-hooks.json', 'agentbox-codex-hooks.json', false],
  [
    'packages/sandbox-docker/scripts/opencode-agentbox-plugin.js',
    'opencode-agentbox-plugin.js',
    false,
  ],
  ['packages/sandbox-docker/scripts/pi-agentbox-extension.js', 'pi-agentbox-extension.js', false],
  [
    'packages/sandbox-docker/scripts/antigravity-agentbox-state.cjs',
    'antigravity-agentbox-state.cjs',
    false,
  ],
  ['apps/cli/share/agentbox-setup/SKILL.md', 'agentbox-setup-skill.md', false],
  ['apps/cli/share/agentbox-identity/SKILL.md', 'agentbox-identity-skill.md', false],
];
for (const [srcRel, destRel, exec] of hetznerFiles) {
  copy(srcRel, join(hetznerCtx, destRel), exec);
}

// _shared — provider-NEUTRAL box-side runtime assets exposed to external
// provider plugins via `@madarco/agentbox-provider-sdk`'s `resolveSharedRuntimeAsset`.
// A VPS-style plugin brings only its own install script + system prompt and
// pulls ctl + the shims from here, so it always installs the *running* CLI's
// `ctl.cjs` (version-locked to the CLI, not to whatever the plugin bundled).
// The CLI stamps this dir into `AGENTBOX_CLI_RUNTIME_DIR` at startup.
const sharedCtx = join(runtime, '_shared');
const sharedFiles = [
  ['packages/ctl/dist/bin.cjs', 'ctl.cjs', true],
  ['packages/sandbox-docker/scripts/agentbox-vnc-start', 'agentbox-vnc-start', true],
  ['packages/sandbox-docker/scripts/agentbox-dockerd-start', 'agentbox-dockerd-start', true],
  ['packages/sandbox-docker/scripts/agentbox-portless-trust', 'agentbox-portless-trust', true],
  [
    'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    'agentbox-checkpoint-cleanup',
    true,
  ],
  ['packages/sandbox-docker/scripts/agentbox-open', 'agentbox-open', true],
  ['packages/sandbox-docker/scripts/chromium-resolver', 'chromium-resolver', true],
  ['packages/sandbox-docker/scripts/gh-shim', 'gh-shim', true],
  ['packages/sandbox-docker/scripts/git-shim', 'git-shim', true],
  ['packages/sandbox-docker/scripts/agentbox-tool-shim', 'agentbox-tool-shim', true],
  [
    'packages/sandbox-docker/scripts/claude-managed-settings.json',
    'claude-managed-settings.json',
    false,
  ],
  ['packages/sandbox-docker/scripts/agentbox-codex-hooks.json', 'agentbox-codex-hooks.json', false],
  [
    'packages/sandbox-docker/scripts/opencode-agentbox-plugin.js',
    'opencode-agentbox-plugin.js',
    false,
  ],
  ['packages/sandbox-docker/scripts/pi-agentbox-extension.js', 'pi-agentbox-extension.js', false],
  [
    'packages/sandbox-docker/scripts/antigravity-agentbox-state.cjs',
    'antigravity-agentbox-state.cjs',
    false,
  ],
  ['apps/cli/share/agentbox-setup/SKILL.md', 'agentbox-setup-skill.md', false],
  ['apps/cli/share/agentbox-identity/SKILL.md', 'agentbox-identity-skill.md', false],
];
for (const [srcRel, destRel, exec] of sharedFiles) {
  copy(srcRel, join(sharedCtx, destRel), exec);
}

// DigitalOcean provider — same flat box-runtime asset list as Hetzner (the
// box-side runtime is provider-neutral), resolved by
// `packages/sandbox-digitalocean/src/runtime-assets.ts` under
// runtime/digitalocean/<basename>.
const digitaloceanFiles = [
  ['packages/sandbox-digitalocean/scripts/install-box.sh', 'scripts/install-box.sh', true],
  ['packages/ctl/dist/bin.cjs', 'ctl.cjs', true],
  ['packages/sandbox-docker/scripts/agentbox-vnc-start', 'agentbox-vnc-start', true],
  ['packages/sandbox-docker/scripts/agentbox-dockerd-start', 'agentbox-dockerd-start', true],
  ['packages/sandbox-docker/scripts/agentbox-portless-trust', 'agentbox-portless-trust', true],
  [
    'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    'agentbox-checkpoint-cleanup',
    true,
  ],
  ['packages/sandbox-docker/scripts/agentbox-open', 'agentbox-open', true],
  ['packages/sandbox-docker/scripts/chromium-resolver', 'chromium-resolver', true],
  ['packages/sandbox-docker/scripts/gh-shim', 'gh-shim', true],
  ['packages/sandbox-docker/scripts/git-shim', 'git-shim', true],
  ['packages/sandbox-docker/scripts/agentbox-tool-shim', 'agentbox-tool-shim', true],
  [
    'packages/sandbox-digitalocean/scripts/custom-system-CLAUDE.md',
    'custom-system-CLAUDE.md',
    false,
  ],
  [
    'packages/sandbox-docker/scripts/claude-managed-settings.json',
    'claude-managed-settings.json',
    false,
  ],
  ['packages/sandbox-docker/scripts/agentbox-codex-hooks.json', 'agentbox-codex-hooks.json', false],
  [
    'packages/sandbox-docker/scripts/opencode-agentbox-plugin.js',
    'opencode-agentbox-plugin.js',
    false,
  ],
  ['packages/sandbox-docker/scripts/pi-agentbox-extension.js', 'pi-agentbox-extension.js', false],
  [
    'packages/sandbox-docker/scripts/antigravity-agentbox-state.cjs',
    'antigravity-agentbox-state.cjs',
    false,
  ],
  ['apps/cli/share/agentbox-setup/SKILL.md', 'agentbox-setup-skill.md', false],
  ['apps/cli/share/agentbox-identity/SKILL.md', 'agentbox-identity-skill.md', false],
];
for (const [srcRel, destRel, exec] of digitaloceanFiles) {
  copy(srcRel, join(digitaloceanCtx, destRel), exec);
}

// Daytona provider — overlay files the daytona prepare step adds on top of
// Dockerfile.box via Image.addLocalFile(). Resolver lives at
// `packages/sandbox-daytona/src/dockerfile-context.ts` and looks for these
// under `<cliRoot>/runtime/daytona/<basename>`.
const daytonaFiles = [
  ['packages/sandbox-daytona/scripts/custom-system-CLAUDE.md', 'custom-system-CLAUDE.md', false],
];
for (const [srcRel, destRel, exec] of daytonaFiles) {
  copy(srcRel, join(daytonaCtx, destRel), exec);
}

// Vercel provider — assets uploaded into a fresh sandbox during `prepareVercel`
// (resolved by packages/sandbox-vercel/src/runtime-assets.ts under
// runtime/vercel/<...>). The vercel package is bundled into dist/index.js, so
// unlike the monorepo its dist/ isn't shipped — stage these explicitly.
// provision.sh lands at runtime/vercel/scripts/provision.sh because
// findStagedCliRuntimeRoot() anchors on that path. Interactive attach uses the
// external `sbx` CLI; the detached agent start and `logs` spawn exec-helper.cjs
// (in-process SDK, resolved by build-attach.ts under runtime/vercel/).
const vercelFiles = [
  ['packages/sandbox-vercel/scripts/provision.sh', 'scripts/provision.sh', true],
  ['packages/sandbox-vercel/dist/exec-helper.cjs', 'exec-helper.cjs', false],
  ['packages/ctl/dist/bin.cjs', 'ctl.cjs', true],
  ['packages/sandbox-docker/scripts/agentbox-vnc-start', 'agentbox-vnc-start', true],
  ['packages/sandbox-docker/scripts/agentbox-dockerd-start', 'agentbox-dockerd-start', true],
  [
    'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    'agentbox-checkpoint-cleanup',
    true,
  ],
  ['packages/sandbox-docker/scripts/agentbox-open', 'agentbox-open', true],
  ['packages/sandbox-docker/scripts/chromium-resolver', 'chromium-resolver', true],
  ['packages/sandbox-docker/scripts/gh-shim', 'gh-shim', true],
  ['packages/sandbox-docker/scripts/git-shim', 'git-shim', true],
  ['packages/sandbox-docker/scripts/agentbox-tool-shim', 'agentbox-tool-shim', true],
  ['packages/sandbox-vercel/scripts/custom-system-CLAUDE.md', 'custom-system-CLAUDE.md', false],
  [
    'packages/sandbox-docker/scripts/claude-managed-settings.json',
    'claude-managed-settings.json',
    false,
  ],
  ['packages/sandbox-docker/scripts/agentbox-codex-hooks.json', 'agentbox-codex-hooks.json', false],
  ['apps/cli/share/agentbox-setup/SKILL.md', 'agentbox-setup-skill.md', false],
  ['apps/cli/share/agentbox-identity/SKILL.md', 'agentbox-identity-skill.md', false],
];
for (const [srcRel, destRel, exec] of vercelFiles) {
  copy(srcRel, join(vercelCtx, destRel), exec);
}

// E2B provider — assets uploaded during Template.build via `template.copy`
// (resolved by packages/sandbox-e2b/src/runtime-assets.ts under
// runtime/e2b/<...>) + the PTY attach helper bundle the provider's
// `buildAttach` spawns at runtime. The e2b package is bundled into
// dist/index.js, so unlike the monorepo its dist/ isn't shipped — stage these
// explicitly. build-template.sh lands at runtime/e2b/scripts/build-template.sh
// because findStagedCliRuntimeRoot() anchors on that path.
const e2bFiles = [
  ['packages/sandbox-e2b/scripts/build-template.sh', 'scripts/build-template.sh', true],
  ['packages/sandbox-e2b/dist/attach-helper.cjs', 'attach-helper.cjs', false],
  ['packages/ctl/dist/bin.cjs', 'ctl.cjs', true],
  ['packages/sandbox-docker/scripts/agentbox-dockerd-start', 'agentbox-dockerd-start', true],
  ['packages/sandbox-docker/scripts/agentbox-vnc-start', 'agentbox-vnc-start', true],
  [
    'packages/sandbox-docker/scripts/agentbox-checkpoint-cleanup',
    'agentbox-checkpoint-cleanup',
    true,
  ],
  ['packages/sandbox-docker/scripts/agentbox-open', 'agentbox-open', true],
  ['packages/sandbox-docker/scripts/chromium-resolver', 'chromium-resolver', true],
  ['packages/sandbox-docker/scripts/gh-shim', 'gh-shim', true],
  ['packages/sandbox-docker/scripts/git-shim', 'git-shim', true],
  ['packages/sandbox-docker/scripts/agentbox-tool-shim', 'agentbox-tool-shim', true],
  ['packages/sandbox-e2b/scripts/custom-system-CLAUDE.md', 'custom-system-CLAUDE.md', false],
  [
    'packages/sandbox-docker/scripts/claude-managed-settings.json',
    'claude-managed-settings.json',
    false,
  ],
  ['packages/sandbox-docker/scripts/agentbox-codex-hooks.json', 'agentbox-codex-hooks.json', false],
  ['apps/cli/share/agentbox-setup/SKILL.md', 'agentbox-setup-skill.md', false],
  ['apps/cli/share/agentbox-identity/SKILL.md', 'agentbox-identity-skill.md', false],
];
for (const [srcRel, destRel, exec] of e2bFiles) {
  copy(srcRel, join(e2bCtx, destRel), exec);
}

// vz provider — the agentbox-vz helper ships as Swift source and is compiled on the
// user's Mac at `prepare` (packages/sandbox-vz/src/helper-build.ts resolves
// runtime/vz/vz-helper/). Only the files the source hash covers are staged.
const vzHelperRel = 'native/vz-helper';
if (existsSync(join(repoRoot, vzHelperRel))) {
  for (const name of readdirSync(join(repoRoot, vzHelperRel))) {
    if (name.endsWith('.swift') || ['vz.entitlements', 'Info.plist'].includes(name)) {
      copy(`${vzHelperRel}/${name}`, join(runtime, 'vz', 'vz-helper', name));
    }
  }
} else {
  console.warn(`[stage-runtime] WARN missing source (skipped): ${vzHelperRel}`);
  missing++;
}
// vz-macos bake scripts (packages/sandbox-vz/src/macos-assets.ts resolves runtime/vz/macos/).
const vzMacosRel = 'packages/sandbox-vz/scripts/macos';
for (const [name, exec] of [
  ['install-macos.sh', true],
  ['agentbox-vnc-start', true],
  ['agentbox-seed', true],
  ['sh.agent-box.seed.plist', false],
  ['custom-system-CLAUDE.md', false],
]) {
  copy(`${vzMacosRel}/${name}`, join(runtime, 'vz', 'macos', name), exec);
}

// vz-omarchy — the Omarchy guest scripts the bake copies in alongside hetzner's assets
// (packages/sandbox-vz/src/omarchy/state.ts resolves runtime/vz/omarchy/).
for (const name of [
  'install-box-arch.sh',
  'agentbox-vnc-start',
  'agentbox-seed',
  'agentbox-clipboard-bridge',
]) {
  copy(`packages/sandbox-vz/scripts/omarchy/${name}`, join(runtime, 'vz', 'omarchy', name), true);
}

// README — npm reads the published package's README only from the package
// root (apps/cli/), and there's no package.json field to point elsewhere.
// Mirror the repo-root README here so npmjs.com has a landing page, rewriting
// relative links to absolute GitHub URLs: the package's repository.directory
// is apps/cli, so `./docs/cover.jpg` would resolve to a non-existent path.
function stageReadme() {
  const src = join(repoRoot, 'README.md');
  if (!existsSync(src)) {
    console.warn('[stage-runtime] WARN missing source (skipped): README.md');
    missing++;
    return;
  }
  const raw = 'https://raw.githubusercontent.com/madarco/agentbox/main/';
  const blob = 'https://github.com/madarco/agentbox/blob/main/';
  const isImage = (p) => /\.(png|jpe?g|gif|svg|webp)(#.*)?$/i.test(p);
  const absolutize = (p) => (isImage(p) ? raw : blob) + p.replace(/^\.\//, '');
  const rewritten = readFileSync(src, 'utf8')
    .replace(/(\]\()(\.\/[^)]+)(\))/g, (_, a, p, b) => a + absolutize(p) + b)
    .replace(/((?:src|href)=")(\.\/[^"]+)(")/g, (_, a, p, b) => a + absolutize(p) + b);
  writeFileSync(join(cliRoot, 'README.md'), rewritten);
}
stageReadme();

// Note: the macOS tray app (madarco/agentbox-tray) is distributed separately via GitHub Releases
// (downloaded by `agentbox install tray`), NOT bundled here — keeps this cross-platform package small.

if (missing > 0) {
  console.warn(
    `[stage-runtime] ${missing} asset(s) missing — fine in a partial dev rebuild, ` +
      `but a publish must run a full \`pnpm -w build\` first (prepublishOnly does).`,
  );
} else {
  console.log(
    '[stage-runtime] staged runtime/ (relay bin + docker build context + hetzner install assets + digitalocean install assets + daytona overlay + vercel assets + e2b assets + vz helper sources)',
  );
}
