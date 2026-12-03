import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig, parseConfig, parseConfigFiles } from '../src/config.js';
import { loadCarrySection, loadCarrySpec } from '../src/carry.js';
import { parseIncludeList } from '../src/include.js';
import { loadToolsSpec } from '../src/tools-spec.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ctl-include-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(rel: string, text: string): Promise<void> {
  const abs = join(root, rel);
  await mkdir(join(abs, '..'), { recursive: true });
  await writeFile(abs, text, 'utf8');
}

const API = `
tasks:
  migrate:
    command: ./migrate.sh
services:
  dev:
    command: python3 -m http.server 8001
    needs: [migrate]
    ready_when:
      port: 8001
`;
const WEB = `
services:
  dev:
    command: python3 -m http.server 8002
    cwd: public
    needs: [api:dev]
    ready_when:
      port: 8002
`;

describe('a config without include: parses exactly as before', () => {
  // Pinned: the no-include path must not change shape (names, cwd, needs, warnings).
  const TOP = `
tasks:
  setup:
    command: pnpm install
    run_once: true
services:
  web:
    command: pnpm dev
    cwd: apps/web
    needs: [setup]
    expose:
      port: 3000
    ready_when:
      port: 3000
  db:
    image:
      name: postgres:16
      ports: ["5432:5432"]
`;
  it('parseConfig, parseConfigFiles([]) and loadConfig agree', async () => {
    await put('agentbox.yaml', TOP);
    const a = parseConfig(TOP);
    const b = parseConfigFiles(TOP, []);
    const c = await loadConfig(join(root, 'agentbox.yaml'));
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(a.warnings).toEqual([]);
    expect(a.tasks.map((t) => [t.name, t.cwd, t.needs])).toEqual([['setup', undefined, []]]);
    expect(a.services.map((s) => [s.name, s.cwd, s.needs, s.containerName])).toEqual([
      ['web', 'apps/web', ['setup'], undefined],
      ['db', undefined, [], 'db'],
    ]);
  });

  it('repos: and include: are recognised top-level keys', () => {
    const cfg = parseConfig(`repos:\n  - url: git@example.com:a/b.git\n    path: b\ninclude: []\n`);
    expect(cfg.warnings).toEqual([]);
  });
});

describe('include:', () => {
  it('prefixes names, resolves cwd against the folder and needs across files', async () => {
    await put('agentbox.yaml', 'include: [api/agentbox.yaml, web/agentbox.yaml]\n');
    await put('api/agentbox.yaml', API);
    await put('web/agentbox.yaml', WEB);
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    expect(cfg.warnings).toEqual([]);
    expect(cfg.tasks.map((t) => [t.name, t.cwd])).toEqual([['api:migrate', 'api']]);
    expect(cfg.services.map((s) => [s.name, s.cwd, s.needs])).toEqual([
      ['api:dev', 'api', ['api:migrate']],
      ['web:dev', 'web/public', ['api:dev']],
    ]);
  });

  it('a bare needs: falls back to a top-file unit; the top file can name an included unit', async () => {
    await put(
      'agentbox.yaml',
      `include: [api/agentbox.yaml]
tasks:
  bootstrap:
    command: "true"
services:
  proxy:
    command: caddy run
    needs: [api:dev]
`,
    );
    await put('api/agentbox.yaml', `services:\n  dev:\n    command: x\n    needs: [bootstrap]\n`);
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    const byName = Object.fromEntries(cfg.services.map((s) => [s.name, s.needs]));
    expect(byName).toEqual({ proxy: ['api:dev'], 'api:dev': ['bootstrap'] });
  });

  it('keeps an absolute cwd and names an image container <folder>-<name>', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put(
      'web/agentbox.yaml',
      `services:\n  db:\n    image: redis:7\n  abs:\n    command: x\n    cwd: /opt/app\n`,
    );
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    const db = cfg.services.find((s) => s.name === 'web:db')!;
    expect(db.containerName).toBe('web-db');
    expect(String(db.command)).toContain('--name web-db');
    expect(cfg.services.find((s) => s.name === 'web:abs')!.cwd).toBe('/opt/app');
  });

  it('parses needs: [web:dev] in flow style as one name', () => {
    const cfg = parseConfigFiles(
      'include: [web/agentbox.yaml]\nservices:\n  a:\n    command: x\n    needs: [web:dev]\n',
      [
        {
          file: 'web/agentbox.yaml',
          folder: 'web',
          prefix: 'web',
          text: WEB.replace('needs: [api:dev]', ''),
        },
      ],
    );
    expect(cfg.services[0]!.needs).toEqual(['web:dev']);
  });

  it('warns on box-wide keys, a nested include and unknown keys, naming the file', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put(
      'web/agentbox.yaml',
      `ide: {}\nreplacements: {}\nrepos: []\ninclude: [x/agentbox.yaml]\nbogus: 1\ncarry: []\ntools: []\n`,
    );
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    expect(cfg.warnings).toHaveLength(5);
    for (const w of cfg.warnings) expect(w.startsWith('web/agentbox.yaml: ')).toBe(true);
    expect(cfg.warnings.filter((w) => w.includes('box-wide'))).toHaveLength(4);
    expect(cfg.warnings.some((w) => w.includes('"include" is box-wide'))).toBe(true);
    expect(cfg.warnings.some((w) => w.includes('unknown key "bogus"'))).toBe(true);
  });

  it('treats an agent overlay key as box-wide in an included file', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put('web/agentbox.yaml', 'openclaw: {}\n');
    const cfg = await loadConfig(join(root, 'agentbox.yaml'), { extraTopLevelKeys: ['openclaw'] });
    expect(cfg.warnings).toEqual([
      'web/agentbox.yaml: "openclaw" is box-wide and only read from the top agentbox.yaml — ignored here',
    ]);
  });

  it('a missing included file is a warning', async () => {
    await put('agentbox.yaml', 'include: [api/agentbox.yaml, web/agentbox.yaml]\n');
    await put('api/agentbox.yaml', API);
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    expect(cfg.services.map((s) => s.name)).toEqual(['api:dev']);
    expect(cfg.warnings).toEqual(['include "web/agentbox.yaml" not found — skipped']);
  });

  it('refuses .., absolute paths and a symlink out of the root', async () => {
    expect(() => parseIncludeList(['../x/agentbox.yaml'], [])).toThrow(/\.\./);
    expect(() => parseIncludeList(['/etc/agentbox.yaml'], [])).toThrow(/relative/);
    expect(() => parseIncludeList('web/agentbox.yaml', [])).toThrow(/list/);
    const outside = await mkdtemp(join(tmpdir(), 'ctl-include-out-'));
    try {
      await writeFile(join(outside, 'agentbox.yaml'), 'services: {}\n');
      await symlink(outside, join(root, 'web'));
      await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
      await expect(loadConfig(join(root, 'agentbox.yaml'))).rejects.toThrow(/outside/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('an error in an included file names the file', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put('web/agentbox.yaml', 'services:\n  dev:\n    restart: sometimes\n    command: x\n');
    await expect(loadConfig(join(root, 'agentbox.yaml'))).rejects.toThrow(
      /^web\/agentbox\.yaml: services\.dev\.restart/,
    );
  });

  it('a port used in two files refuses to start, naming both files', async () => {
    await put('agentbox.yaml', 'include: [api/agentbox.yaml, web/agentbox.yaml]\n');
    await put('api/agentbox.yaml', API);
    await put('web/agentbox.yaml', WEB.replace(/8002/g, '8001'));
    const err = await loadConfig(join(root, 'agentbox.yaml')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toBe(
      'port 8001 is used by service "api:dev" (api/agentbox.yaml) and service "web:dev" (web/agentbox.yaml); change one of them',
    );
  });

  it('two expose: in two files refuses to start, naming both files', async () => {
    await put(
      'agentbox.yaml',
      'include: [web/agentbox.yaml]\nservices:\n  a:\n    command: x\n    expose: { port: 3000 }\n',
    );
    await put('web/agentbox.yaml', 'services:\n  b:\n    command: x\n    expose: { port: 4000 }\n');
    await expect(loadConfig(join(root, 'agentbox.yaml'))).rejects.toThrow(
      'at most one service may set expose: (got: a (agentbox.yaml), web:b (web/agentbox.yaml))',
    );
  });

  it('re-reads included files on every load (reload)', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put('web/agentbox.yaml', WEB.replace('needs: [api:dev]', ''));
    const first = await loadConfig(join(root, 'agentbox.yaml'));
    expect(first.services[0]!.command).toContain('8002');
    await put('web/agentbox.yaml', WEB.replace('needs: [api:dev]', '').replace(/8002/g, '8003'));
    const second = await loadConfig(join(root, 'agentbox.yaml'));
    expect(second.services[0]!.command).toContain('8003');
  });
});

describe('host readers follow include:', () => {
  it('carry: merges with ./src rebased onto the folder; replacements stay top-only', async () => {
    await put(
      'agentbox.yaml',
      `include: [web/agentbox.yaml]
carry:
  - src: ./top.env
    dest: /workspace/top.env
replacements:
  r: [{ from: a, to: b }]
`,
    );
    await put(
      'web/agentbox.yaml',
      `carry:
  - src: ./.env
    dest: /workspace/web/.env
  - ~/.npmrc
replacements:
  ignored: [{ from: c, to: d }]
`,
    );
    const spec = await loadCarrySpec(root);
    expect(spec.items.map((i) => [i.src, i.dest])).toEqual([
      ['./top.env', '/workspace/top.env'],
      ['./web/.env', '/workspace/web/.env'],
      ['~/.npmrc', '~/.npmrc'],
    ]);
    expect(Object.keys(spec.replacements)).toEqual(['r']);
    const section = await loadCarrySection(join(root, 'agentbox.yaml'));
    expect(section).toEqual(spec.items);
  });

  it('tools: merges, the top file wins a duplicate name', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\ntools:\n  gh:\n    bin: gh2\n');
    await put('web/agentbox.yaml', 'tools: [gh, terraform]\n');
    const tools = await loadToolsSpec(root);
    expect(tools.map((t) => [t.name, t.bin])).toEqual([
      ['gh', 'gh2'],
      ['terraform', undefined],
    ]);
  });
});

describe('review fixes', () => {
  it('a folder named in include: is a named config error', async () => {
    await put('agentbox.yaml', 'include: [web]\n');
    await put('web/agentbox.yaml', 'services: {}\n');
    await expect(loadConfig(join(root, 'agentbox.yaml'))).rejects.toThrow(
      'include "web" cannot be read as a file (EISDIR)',
    );
  });

  it('a port probe of another host claims no port', async () => {
    await put('agentbox.yaml', 'include: [api/agentbox.yaml, web/agentbox.yaml]\n');
    const probe = 'services:\n  dev:\n    command: x\n    ready_when: { port: 5432, host: db }\n';
    await put('api/agentbox.yaml', probe);
    await put('web/agentbox.yaml', probe);
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    expect(cfg.services).toHaveLength(2);
  });

  it('two services on one docker container name refuse to start', async () => {
    await put(
      'agentbox.yaml',
      'include: [web/agentbox.yaml]\nservices:\n  web-db:\n    image: redis:7\n',
    );
    await put('web/agentbox.yaml', 'services:\n  db:\n    image: redis:7\n');
    await expect(loadConfig(join(root, 'agentbox.yaml'))).rejects.toThrow(
      /container name "web-db" is used by service "web-db" \(agentbox\.yaml\) and service "web:db" \(web\/agentbox\.yaml\)/,
    );
  });

  it('a carry src may not leave its included folder', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\n');
    await put('web/agentbox.yaml', 'carry:\n  - src: ./../secret\n    dest: /tmp/s\n');
    await expect(loadCarrySpec(root)).rejects.toThrow(/leaves the folder of web\/agentbox\.yaml/);
  });

  it('host readers report a missing include; a bad included tools: block is skipped alone', async () => {
    await put('agentbox.yaml', 'include: [api/agentbox.yaml, web/agentbox.yaml]\ntools: [gh]\n');
    await put('web/agentbox.yaml', 'tools: 42\n');
    expect((await loadCarrySpec(root)).warnings).toEqual([
      'include "api/agentbox.yaml" not found — skipped',
    ]);
    const warned: string[] = [];
    const tools = await loadToolsSpec(root, (m) => warned.push(m));
    expect(tools.map((t) => t.name)).toEqual(['gh']);
    expect(warned).toHaveLength(2);
    expect(warned[1]).toMatch(/^web\/agentbox\.yaml: .* its tools: are skipped$/);
  });
});

describe(':name names a top-file unit', () => {
  it('from an included file that declares the same name', async () => {
    await put('agentbox.yaml', 'include: [web/agentbox.yaml]\nservices:\n  dev:\n    command: x\n');
    await put('web/agentbox.yaml', 'services:\n  dev:\n    command: y\n    needs: [":dev"]\n');
    const cfg = await loadConfig(join(root, 'agentbox.yaml'));
    expect(cfg.services.map((s) => [s.name, s.needs])).toEqual([
      ['dev', []],
      ['web:dev', ['dev']],
    ]);
  });
});
