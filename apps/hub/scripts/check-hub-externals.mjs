/**
 * Prove the hub bundle can load its externals from where it is about to run.
 *
 *   node apps/hub/scripts/check-hub-externals.mjs <path/to/server.js>
 *
 * The bundle ships no node_modules (see build-standalone.mjs), so every
 * external resolves by walking up from server.js. That only works where the
 * walk reaches a node_modules holding the CLI's dependencies: the installed
 * `@madarco/agentbox` package, or `apps/cli/runtime/hub` inside the monorepo.
 * Run anywhere else (the `--ref` control-box image used to run
 * `apps/hub/dist-standalone`, whose pnpm node_modules has only the hub's own
 * direct deps) a page that needs one of them answers 500 at runtime. Checked at
 * image build time instead, naming what is missing.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { EXTERNAL, EXTERNAL_NOT_A_DEP } from './hub-externals.mjs';

const serverJs = process.argv[2];
if (!serverJs) {
  console.error('usage: check-hub-externals.mjs <path/to/server.js>');
  process.exit(64);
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
      'Run the hub from a tree whose node_modules has the CLI dependencies ' +
      '(apps/cli/runtime/hub in the monorepo, or the installed @madarco/agentbox).',
  );
  process.exit(1);
}
console.log(`[check-hub-externals] ${serverJs}: all externals resolve`);
