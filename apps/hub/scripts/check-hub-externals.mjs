/**
 * Prove the hub bundle can load its externals from where it is about to run.
 *
 *   node apps/hub/scripts/check-hub-externals.mjs <path/to/server.js>
 *
 * The bundle ships no node_modules (see build-standalone.mjs), so every
 * external resolves by walking up from server.js. That only works where the
 * walk reaches a node_modules holding the CLI's dependencies, installed flat:
 * the npm-installed `@madarco/agentbox` package. Run anywhere else (the `--ref` control-box image used to run
 * `apps/hub/dist-standalone`, whose pnpm node_modules has only the hub's own
 * direct deps) a page that needs one of them answers 500 at runtime. Checked at
 * image build time instead, naming what is missing.
 *
 * Resolving the top-level names is not enough. A deployed `--ref` hub loaded
 * `next` from turbopack's externalRequire under its symlink path, unrealpathed,
 * so next's own dependencies had to resolve from THAT path too. In a pnpm
 * workspace `node_modules/next` is a symlink into `.pnpm`, where `@swc/helpers`
 * is only a sibling of the real directory: plain Node (which realpaths) loads it
 * fine, and every page on that control box answered 500. So the check also loads
 * next's server environment (what `setup-node-env.external` pulls in first) with
 * `--preserve-symlinks`, which a flat npm install passes and a pnpm tree fails.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EXTERNAL, EXTERNAL_NOT_A_DEP } from './hub-externals.mjs';

const serverJs = process.argv[2];
if (!serverJs) {
  console.error('usage: check-hub-externals.mjs <path/to/server.js>');
  process.exit(64);
}
// Resolution walks up from a path that need not exist, so a tree that lost its
// bundle would otherwise pass.
if (!existsSync(serverJs)) {
  console.error(`[check-hub-externals] ${serverJs} does not exist: the hub bundle was not staged`);
  process.exit(1);
}
const require = createRequire(path.resolve(serverJs));
const missing = [];
for (const name of EXTERNAL) {
  if (name.endsWith('/*') || EXTERNAL_NOT_A_DEP.has(name)) continue;
  try {
    // package.json is not always in `exports`; the bare specifier is.
    require.resolve(name);
  } catch {
    missing.push(name);
  }
}
if (missing.length > 0) {
  console.error(
    `[check-hub-externals] ${serverJs} cannot resolve: ${missing.join(', ')}. ` +
      'Run the hub from an npm-installed @madarco/agentbox, whose node_modules has the CLI dependencies.',
  );
  process.exit(1);
}

const NEXT_ENTRY = 'next/dist/server/node-environment.js';
const load = spawnSync(
  process.execPath,
  [
    '--preserve-symlinks',
    '-e',
    'require("node:module").createRequire(process.argv[1])(process.argv[2])',
    path.resolve(serverJs),
    NEXT_ENTRY,
  ],
  { encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } },
);
if (load.status !== 0) {
  const stderr = load.stderr ?? '';
  const reason =
    /Cannot find module '[^']+'/.exec(stderr)?.[0] ??
    (stderr.trim() || String(load.error ?? `killed by ${String(load.signal)}`));
  console.error(
    `[check-hub-externals] ${serverJs} cannot load ${NEXT_ENTRY} the way turbopack does ` +
      `(symlinks preserved): ${reason}. Install the hub's runtime flat (npm), not as a pnpm workspace.`,
  );
  process.exit(1);
}
console.log(`[check-hub-externals] ${serverJs}: all externals resolve and next loads`);
