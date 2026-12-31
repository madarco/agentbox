import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBaseBoots } from '../src/base-check.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';
import { writeFile } from 'node:fs/promises';

let world: FakeWorld | null = null;
afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

async function run(w: FakeWorld): Promise<string[]> {
  const steps: string[] = [];
  const disk = join(w.home, 'disk.raw');
  await writeFile(disk, 'baked');
  await checkBaseBoots({
    deps: w.deps,
    binary: '/fake/vz',
    disk,
    dir: join(w.home, 'check'),
    stamp: 's1',
    progress: (s) => steps.push(s),
  });
  return steps;
}

describe('checkBaseBoots', () => {
  it('boots a clone with a box seed and stops it once ssh answers', async () => {
    world = await fakeWorld();
    const steps = await run(world);
    const seed = world.seeds.get(join(world.home, 'check', 'seed.iso'));
    expect(seed?.userData).toMatch(/name: vscode/);
    expect(seed?.metaData).toMatch(/check-s1/);
    expect(world.helperOps).toEqual([`stop ${join(world.home, 'check')}`]);
    expect(steps.at(-1)).toMatch(/answered ssh/);
  });

  it('fails the bake when the box never answers ssh, and still stops it', async () => {
    world = await fakeWorld();
    world.deps.ssh.waitReady = async () => false;
    await expect(run(world)).rejects.toThrow(/did not answer ssh.*--force/s);
    expect(world.helperOps).toEqual([`stop ${join(world.home, 'check')}`]);
  });

  it('fails when the box gets no address', async () => {
    world = await fakeWorld();
    world.nextIp = null;
    await expect(run(world)).rejects.toThrow(/got no address/);
  });
});
