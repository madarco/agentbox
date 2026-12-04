import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EXTERNAL, EXTERNAL_NOT_A_DEP } from '../scripts/hub-externals.mjs';

const HUB = fileURLToPath(new URL('../', import.meta.url));
const REPO = join(HUB, '..', '..');
const INSTALLED_SERVER = '/opt/agentbox-cli/runtime/hub/apps/hub/server.js';

describe('the --ref (build from source) control-box image', () => {
  const dockerfile = readFileSync(join(HUB, 'Dockerfile'), 'utf8');

  const packageImage = readFileSync(join(HUB, 'Dockerfile.package'), 'utf8');
  const runtime = dockerfile.slice(dockerfile.indexOf('AS runtime'));

  // `--package` worked and `--ref` 500'd twice: first the bundle ran from
  // apps/hub (missing externals), then from the CLI's pnpm node_modules, where
  // turbopack loads `next` through its symlink and next's own `@swc/helpers` is
  // not there. The runtime now installs the packed CLI the way --package does.
  it('installs the packed CLI with npm, the way the --package image installs the published one', () => {
    expect(dockerfile).toMatch(/cd apps\/cli && npm pack /);
    expect(runtime).toContain(
      'npm install -g --no-fund --no-audit --omit=optional /tmp/agentbox.tgz',
    );
    // No pnpm workspace in the image that runs: nothing to resolve `next` from but npm's tree.
    expect(runtime).not.toContain('COPY --from=build /repo .');
    expect(runtime).not.toContain('corepack');
  });

  it('runs the same server, entry and runtime env as the --package image', () => {
    const cmd = (f: string) => f.split('\n').find((l) => l.startsWith('CMD '));
    expect(cmd(dockerfile)).toBe(cmd(packageImage));
    expect(cmd(dockerfile)).toContain(`exec node ${INSTALLED_SERVER}`);
    const envs = (f: string) => f.split('\n').filter((l) => l.startsWith('ENV '));
    expect(envs(runtime).sort()).toEqual(envs(packageImage).sort());
  });

  it('fails the image build when that tree cannot load an external', () => {
    expect(runtime).toContain(
      `RUN node /opt/hub-checks/check-hub-externals.mjs ${INSTALLED_SERVER}`,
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

  function pkg(at: string, name: string, files: Record<string, string> = {}): void {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, 'package.json'), JSON.stringify({ name, main: 'index.js' }));
    writeFileSync(join(at, 'index.js'), '');
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(at, f, '..'), { recursive: true });
      writeFileSync(join(at, f), body);
    }
  }

  // `next` loads one of its own deps the way the real node-environment.js does.
  const NEXT_FILES = {
    'dist/server/node-environment.js': "require('@swc/helpers');",
  };

  /** `layout: 'pnpm'` puts next (and its @swc/helpers) behind a `.pnpm` symlink. */
  function tree(skip: string[] = [], layout: 'flat' | 'pnpm' = 'flat'): string {
    dir = mkdtempSync(join(tmpdir(), 'hub-externals-'));
    const nm = join(dir, 'node_modules');
    for (const name of EXTERNAL) {
      if (name.endsWith('/*') || EXTERNAL_NOT_A_DEP.has(name) || skip.includes(name)) continue;
      if (name !== 'next') pkg(join(nm, name), name);
      else if (layout === 'flat') {
        pkg(join(nm, 'next'), 'next', NEXT_FILES);
        pkg(join(nm, '@swc', 'helpers'), '@swc/helpers');
      } else {
        const store = join(nm, '.pnpm', 'next@1.0.0', 'node_modules');
        pkg(join(store, 'next'), 'next', NEXT_FILES);
        pkg(join(store, '@swc', 'helpers'), '@swc/helpers');
        symlinkSync(join(store, 'next'), join(nm, 'next'));
      }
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

  it('fails when the bundle it is asked about does not exist', () => {
    const server = tree();
    const res = run(join(server, '..', 'missing', 'server.js'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('does not exist');
  });

  // The --ref image's tree: every name resolves, plain Node even loads next (it
  // realpaths into .pnpm), and the hub still 500s on every page.
  it('fails when next cannot load its own deps through the symlink it resolved to', () => {
    const res = run(tree([], 'pnpm'));
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Cannot find module '@swc/helpers'");
  });
});
