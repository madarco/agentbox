import { defineConfig } from 'tsup';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')) as { version: string };

function gitShortSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', {
      cwd: here,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return 'dev';
  }
}

export default defineConfig({
  // Object form (not an array) on purpose: it pins the output basenames, so the
  // second entry lands at `dist/cloud-backends.js` — the path `spawnRelay`
  // hands the relay bin as AGENTBOX_CLOUD_BACKENDS — instead of mirroring its
  // `src/relay/` directory. Keeping both entries in ONE config also lets them
  // share chunks; a second `defineConfig` entry would duplicate every provider.
  entry: {
    index: 'src/index.ts',
    'cloud-backends': 'src/relay/cloud-backends.ts',
    // Third entry for the same reason as the second: the hub spawns this file
    // by path (`dist/pty-host.js`), so its basename is part of the contract.
    'pty-host': 'src/manager/pty-host-entry.ts',
  },
  format: ['esm'],
  target: 'node22',
  clean: true,
  dts: false,
  sourcemap: true,
  // Substituted at bundle time — see apps/cli/src/version.ts for the
  // matching `declare` lines that keep the unbundled typecheck honest.
  define: {
    __AGENTBOX_VERSION__: JSON.stringify(pkg.version),
    __AGENTBOX_COMMIT__: JSON.stringify(gitShortSha()),
  },
  // Published as the standalone `agent-box` npm package. Only the @agentbox/*
  // workspace libs are bundled (pure TS/ESM) so the package carries no
  // `workspace:*` deps. Every third-party dep stays external and is a real
  // installable `dependency` — notably execa/cross-spawn, which use dynamic
  // require('child_process') and break esbuild's ESM `__require` shim if
  // bundled. tsup externalizes anything in `dependencies`; the explicit list
  // also keeps esbuild from walking node-pty's prebuilt-binary path probing.
  // The exception: the hub contract's client (`@orpc/*` and zod, through
  // `@agentbox/hub-api`) is pure ESM with no dynamic require, so it is a
  // devDependency and inlined like the workspace libs it belongs to.
  external: [
    '@homebridge/node-pty-prebuilt-multiarch',
    '@xterm/headless',
    // @daytona/sdk pulls a heavy CJS tree (AWS S3 SDK, axios, dotenv, ...)
    // that uses dynamic `require()` — bundling it breaks esbuild's ESM
    // `__require` shim ("Dynamic require of 'util' is not supported"). Keep
    // it external; the published `agent-box` package lists it as a real dep.
    '@daytona/sdk',
    // @vercel/sandbox bundles undici, which uses dynamic `require('assert')`
    // etc. — same ESM `__require` breakage. External + real dep, like daytona.
    '@vercel/sandbox',
    // `e2b`'s Template builder calls `dynamicRequire('node:url')` in its
    // constructor (`getCallerDirectory`), which esbuild's `__require` shim
    // throws on under ESM. External + real dep, like daytona/vercel.
    'e2b',
    // `pg` is referenced only by @agentbox/relay's PostgresStore (hosted
    // control plane), reached via a lazy `import('pg')` the laptop CLI never
    // hits. Keep it external + unlisted so the CLI bundle stays pg-free.
    'pg',
  ],
  noExternal: [/^@agentbox\//],
  banner: {
    js: '#!/usr/bin/env node',
  },
  // After the bundle is written, stage the on-disk runtime assets the bundled
  // CLI still needs as files (the spawned relay bin + the Docker build
  // context). Runs after `^build` so the sibling package dists exist.
  onSuccess: 'node scripts/stage-runtime.mjs',
});
