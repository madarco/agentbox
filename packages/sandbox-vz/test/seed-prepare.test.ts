import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  boxUserData,
  builderUserData,
  cleanupVzBakeResources,
  metaData,
  networkConfig,
  prepareVz,
  vzBakesDir,
  vzPreparedBaseExists,
  writeSeedIso,
} from '../src/index.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';
import { tempBoxDir } from './fake-helper.js';

let world: FakeWorld | null = null;
afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

describe('NoCloud seed', () => {
  it('the builder lists only root, so install-box.sh can give UID 1000 to vscode', () => {
    const ud = builderUserData('ssh-ed25519 AAAA bake');
    expect(ud.startsWith('#cloud-config\n')).toBe(true);
    expect(ud).toContain('disable_root: false');
    expect(ud).toContain('- name: root');
    expect(ud).not.toMatch(/- name: (?!root)/);
    expect(ud).toContain('"ssh-ed25519 AAAA bake"');
  });

  it('a box adds its key to vscode, the box alias and box.env', () => {
    const ud = boxUserData({
      pubkey: 'ssh-ed25519 AAAA box\n',
      boxName: 'my-box',
      boxEnv: { AGENTBOX_BOX_NAME: 'my-box' },
    });
    expect(ud).toContain('disable_root: true');
    expect(ud).toContain('- name: vscode');
    expect(ud).toContain('"ssh-ed25519 AAAA box"');
    expect(ud).toContain('"127.0.0.1 my-box.localhost\\n"');
    expect(ud).toContain('path: /etc/agentbox/box.env');
    expect(ud).toContain('"AGENTBOX_BOX_NAME=my-box\\n"');
    expect(boxUserData({ pubkey: 'k', boxName: 'b' })).not.toContain('box.env');
  });

  it('meta-data and network-config', () => {
    expect(metaData({ instanceId: 'i-1', hostname: 'vz-abc' })).toBe(
      'instance-id: i-1\nlocal-hostname: vz-abc\n',
    );
    expect(networkConfig()).toContain('dhcp-identifier: mac');
    expect(networkConfig()).toContain('name: "en*"');
  });

  it.runIf(process.platform === 'darwin')('writes a cidata ISO with hdiutil', async () => {
    const dir = await tempBoxDir();
    try {
      const iso = join(dir, 'seed.iso');
      await writeSeedIso(iso, { metaData: 'a', userData: 'b', networkConfig: 'c' });
      expect(existsSync(iso)).toBe(true);
      // The temp dir it builds from is gone.
      const { readdir } = await import('node:fs/promises');
      expect((await readdir(dir)).filter((n) => n.startsWith('.seed-'))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('prepareVz', () => {
  it('bakes only the agentless base', async () => {
    world = await fakeWorld();
    await expect(prepareVz({ deps: world.deps, agents: ['claude'] })).rejects.toThrow(
      /without --agents/,
    );
  });
});

describe('cleanupVzBakeResources', () => {
  it('stops a leftover builder VM and removes its bake dir, nothing outside bakes/', async () => {
    world = await fakeWorld();
    const bake = join(vzBakesDir(world.home), 'mabc-0001');
    await mkdir(bake, { recursive: true });
    await writeFile(join(bake, 'disk.raw'), 'x');
    await world.deps.spawnHelper({ binary: 'x', boxDir: bake });
    const outside = join(world.home, 'elsewhere');
    await mkdir(outside, { recursive: true });

    const r = await cleanupVzBakeResources(
      [
        { kind: 'vm', id: bake },
        { kind: 'vm', id: outside },
        { kind: 'vm', id: join(vzBakesDir(world.home), '..', 'boxes') },
        { kind: 'server', id: '1' },
      ],
      { deps: world.deps },
    );
    expect(r.deleted).toEqual([{ kind: 'vm', id: bake }]);
    expect(r.failed.map((f) => f.resource.id)).toEqual([
      outside,
      join(vzBakesDir(world.home), '..', 'boxes'),
      '1',
    ]);
    expect(existsSync(bake)).toBe(false);
    expect(existsSync(outside)).toBe(true);
    expect(world.vms.get(bake)?.alive).toBe(false);
  });
});

describe('vzPreparedBaseExists', () => {
  it('is true while the base disk is there', async () => {
    world = await fakeWorld();
    const dir = join(world.home, '.agentbox', 'vz', 'bases', 'vz', 'f00d');
    expect(await vzPreparedBaseExists({ base: { dir } })).toBe(true);
    expect(await vzPreparedBaseExists({ base: { dir: join(world.home, 'nope') } })).toBe(false);
    expect(await vzPreparedBaseExists({})).toBeUndefined();
  });
});
