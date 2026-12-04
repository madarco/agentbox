import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EXTERNAL, EXTERNAL_NOT_A_DEP } from '../scripts/hub-externals.mjs';

const HUB = fileURLToPath(new URL('../', import.meta.url));
const REPO = join(HUB, '..', '..');
const STAGED_SERVER = 'apps/cli/runtime/hub/apps/hub/server.js';

describe('the --ref (build from source) control-box image', () => {
  const dockerfile = readFileSync(join(HUB, 'Dockerfile'), 'utf8');

  // `--package` worked and `--ref` 500'd: the two images ran the same bundle
  // from different trees, so its externals resolved from different node_modules.
  it('runs the bundle from the CLI-staged tree, the layout the npm package ships', () => {
    const cmd = dockerfile.split('\n').find((l) => l.startsWith('CMD '));
    expect(cmd).toContain(`exec node ${STAGED_SERVER}`);
    expect(cmd).not.toContain('dist-standalone');
  });

  it('fails the image build when that tree cannot resolve an external', () => {
    expect(dockerfile).toContain(
      `RUN node apps/hub/scripts/check-hub-externals.mjs ${STAGED_SERVER}`,
    );
  });

  // The compose context is the VPS clone, and the deploy writes the hub's data
  // dir and its .env into that clone: every --ref build baked them into a layer.
  it('keeps the control box data dir and the compose .env out of the build context', () => {
    const ignore = readFileSync(join(REPO, '.dockerignore'), 'utf8').split('\n');
    expect(ignore).toContain('hub-data');
    expect(ignore).toContain('**/.env');
  });
});

describe('check-hub-externals.mjs', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function tree(skip: string[] = []): string {
    dir = mkdtempSync(join(tmpdir(), 'hub-externals-'));
    for (const name of EXTERNAL) {
      if (name.endsWith('/*') || EXTERNAL_NOT_A_DEP.has(name) || skip.includes(name)) continue;
      const pkg = join(dir, 'node_modules', name);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
      writeFileSync(join(pkg, 'index.js'), '');
    }
    const server = join(dir, 'app', 'server.js');
    mkdirSync(join(dir, 'app'), { recursive: true });
    writeFileSync(server, '');
    return server;
  }

  const run = (server: string) =>
    spawnSync(process.execPath, [join(HUB, 'scripts', 'check-hub-externals.mjs'), server], {
      encoding: 'utf8',
      // Not vitest's env: its NODE_PATH would resolve what the tree lacks.
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
    });

  it('passes when every external resolves from the server location', () => {
    expect(run(tree()).status).toBe(0);
  });

  it('fails naming each external that does not resolve', () => {
    const res = run(tree(['kysely', 'next']));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('cannot resolve: next, kysely');
  });
});
