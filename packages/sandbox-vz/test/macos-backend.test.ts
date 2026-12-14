/**
 * The vz-macos backend, slot allocator, seed and prepared state against fake deps (no VM, ssh,
 * APFS or hdiutil).
 */
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UserFacingError } from '@agentbox/core';
import {
  HelperError,
  macosBaseComplete,
  macosPaths,
  macosSeedContents,
  macosSlotHolders,
  macosSlotLockDir,
  makeVzBackend,
  makeVzMacosBackend,
  assertVzMacosAgents,
  guestXcodeSetupScript,
  parseVzMacosSize,
  resolveHostXcode,
  XCODE_SHARE_TAG,
  readMacosPreparedState,
  vzBakesDir,
  vzBoxDir,
  vzHome,
  withMacosSlot,
  writeMacosPreparedState,
  type MacosSeedFiles,
} from '../src/index.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';

let world: FakeWorld | null = null;

afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

async function withMacosBase(w: FakeWorld): Promise<string> {
  const dir = join(w.home, '.agentbox', 'vz', 'bases', 'vz-macos', 'beef');
  await mkdir(dir, { recursive: true });
  const p = macosPaths(dir);
  await writeFile(p.disk, 'disk');
  await writeFile(p.auxStorage, 'aux');
  await writeFile(p.hardwareModel, 'hw-model');
  writeMacosPreparedState(
    {
      schema: 1,
      base: {
        description: 'agentbox-base-vz-macos-beefbeefbeef',
        dir,
        contextSha256: 'beef'.repeat(16),
        createdAt: new Date().toISOString(),
        macosBuild: '26B131',
      },
    },
    w.home,
  );
  return dir;
}

async function setup(
  opts: { base?: boolean; xcode?: string; licence?: Record<string, string>; clean?: boolean } = {},
) {
  world = await fakeWorld({ withBase: false });
  if (opts.base !== false) await withMacosBase(world);
  const seeds = new Map<string, MacosSeedFiles>();
  const backend = makeVzMacosBackend({
    deps: world.deps,
    writeSeed: async (isoPath, files) => {
      macosSeedContents(files);
      seeds.set(isoPath, files);
      await writeFile(isoPath, 'iso');
    },
    // Never the real global config.
    configuredXcode: async () => opts.xcode,
    configuredClean: async () => opts.clean ?? false,
    hostXcodeLicence: async () => opts.licence ?? {},
  });
  return { w: world, backend, seeds };
}

/** A directory shaped like an Xcode app (what `resolveHostXcode` checks). */
async function fakeXcodeApp(root: string): Promise<string> {
  const app = join(root, 'Xcode.app');
  await mkdir(join(app, 'Contents', 'Developer', 'usr', 'bin'), { recursive: true });
  await writeFile(join(app, 'Contents', 'Developer', 'usr', 'bin', 'xcodebuild'), '#!/bin/sh\n');
  return realpathSync(app);
}

describe('vz-macos provision', () => {
  it('clones the base, mints a key, writes a seed and a macos vm.json, boots', async () => {
    const { w, backend, seeds } = await setup();
    const lines: string[] = [];
    const h = await backend.provision({ name: 'mac1', image: '', onLog: (l) => lines.push(l) });
    expect(h.sandboxId).toMatch(/^vzm-[a-z0-9]{10}$/);
    expect(h.landedSize).toBe('4x8');
    const dir = vzBoxDir(h.sandboxId, w.home);
    const p = macosPaths(dir);
    expect(existsSync(p.disk)).toBe(true);
    expect(existsSync(p.auxStorage)).toBe(true);
    expect(await readFile(p.hardwareModel, 'utf8')).toBe('hw-model');
    // Left out so the helper mints a new identity for the clone.
    expect(existsSync(p.machineId)).toBe(false);
    expect(existsSync(p.mac)).toBe(false);

    const vm = JSON.parse(await readFile(join(dir, 'vm.json'), 'utf8')) as Record<string, unknown>;
    expect(vm.kind).toBe('macos');
    expect(vm.cpus).toBe(4);
    expect(vm.memoryMiB).toBe(8192);
    expect(vm.hostname).toBeUndefined();
    expect(vm.disks).toEqual([{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }]);

    const seed = seeds.get(join(dir, 'seed.iso'));
    expect(seed?.hostname).toBe(h.sandboxId);
    expect(seed?.user).toBe('vscode');
    expect(seed?.authorizedKeys).toContain(`agentbox-vz-macos-${h.sandboxId}`);
    expect(seed?.instanceId.startsWith(`${h.sandboxId}-`)).toBe(true);

    expect(await backend.state(h)).toBe('running');
    expect(w.vms.get(dir)?.cold).toBe(true);
    expect(lines.some((l) => l.includes('ready in'))).toBe(true);
  });

  it('says the licence note on the first create only', async () => {
    const { backend } = await setup();
    const first: string[] = [];
    const second: string[] = [];
    await backend.provision({ name: 'a', image: '', onLog: (l) => first.push(l) });
    await backend.provision({ name: 'b', image: '', onLog: (l) => second.push(l) });
    expect(first.some((l) => l.includes('licence'))).toBe(true);
    expect(second.some((l) => l.includes('licence'))).toBe(false);
  });

  it('refuses without a base', async () => {
    const { backend } = await setup({ base: false });
    await expect(backend.provision({ name: 'a', image: '' })).rejects.toThrow(/prepare/);
  });

  it('removes the box dir when the guest never answers', async () => {
    const { w, backend } = await setup();
    w.deps.ssh.waitReady = async () => false;
    await expect(backend.provision({ name: 'a', image: '' })).rejects.toThrow();
    const left = [...w.vms.keys()].filter((d) => existsSync(d));
    expect(left).toEqual([]);
  });

  it('stops by guest shutdown and boots cold again on start', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'a', image: '' });
    await backend.stop(h);
    expect(await backend.state(h)).toBe('stopped');
    expect(w.execs.some((e) => e.cmd.includes('sudo shutdown -h now'))).toBe(true);
    await backend.start(h);
    expect(await backend.state(h)).toBe('running');
    await backend.destroy(h);
    expect(await backend.state(h)).toBe('missing');
  });

  it('lists only its own boxes, and the Linux backend never sees them', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'mac', image: '' });
    const linux = makeVzBackend({ deps: w.deps });
    expect((await backend.list!()).map((r) => r.sandboxId)).toEqual([h.sandboxId]);
    expect(await linux.list!()).toEqual([]);
    expect(await linux.get(h.sandboxId)).toBeNull();
  });
});

describe('vz-macos Xcode share', () => {
  it('shares the configured Xcode read-only, mounts and selects it at boot with the host licence', async () => {
    world = await fakeWorld({ withBase: false });
    await withMacosBase(world);
    const w = world;
    const app2 = await fakeXcodeApp(w.home);
    w.execStdout['mount_virtiofs'] = 'Xcode 26.2';
    const lines: string[] = [];
    const h = await makeVzMacosBackend({
      deps: w.deps,
      writeSeed: async (iso) => writeFile(iso, 'iso'),
      configuredXcode: async () => app2,
      hostXcodeLicence: async () => ({ IDEXcodeVersionForAgreedToGMLicense: '26.2' }),
    }).provision({ name: 'x', image: '', onLog: (l) => lines.push(l) });
    const dir = vzBoxDir(h.sandboxId, w.home);
    const vm = JSON.parse(await readFile(join(dir, 'vm.json'), 'utf8')) as Record<string, unknown>;
    expect(vm.shares).toEqual([{ tag: XCODE_SHARE_TAG, path: app2, readOnly: true }]);
    const setupExec = w.execs.find((e) => e.cmd.includes('mount_virtiofs'));
    expect(setupExec?.cmd).toContain('xcode-select -s /Applications/Xcode.app/Contents/Developer');
    expect(setupExec?.cmd).toContain('IDEXcodeVersionForAgreedToGMLicense');
    expect(lines.some((l) => l.includes('Xcode 26.2'))).toBe(true);
  });

  it('says how to accept the licence when this Mac has not', async () => {
    world = await fakeWorld({ withBase: false });
    await withMacosBase(world);
    const app = await fakeXcodeApp(world.home);
    world.execStdout['mount_virtiofs'] = 'licence-missing';
    const lines: string[] = [];
    await makeVzMacosBackend({
      deps: world.deps,
      writeSeed: async (iso) => writeFile(iso, 'iso'),
      configuredXcode: async () => app,
      hostXcodeLicence: async () => ({}),
    }).provision({ name: 'x', image: '', onLog: (l) => lines.push(l) });
    expect(lines.some((l) => l.includes('sudo xcodebuild -license'))).toBe(true);
  });

  it('a clean box records it and runs the clean script at boot; a normal box does not', async () => {
    const { w, backend } = await setup({ clean: true });
    const h = await backend.provision({ name: 'c', image: '' });
    const meta = JSON.parse(
      await readFile(join(vzBoxDir(h.sandboxId, w.home), 'box.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(meta.clean).toBe(true);
    const cleanExec = w.execs.find((e) => e.cmd.includes('/usr/local/bin/npx'));
    expect(cleanExec?.cmd).toContain('#!/usr/local/lib/nodejs/bin/node');
    expect(cleanExec?.cmd).toContain('/etc/claude-code/managed-settings.json');
    expect(cleanExec?.cmd).not.toMatch(/ln [^\n]*CLAUDE\.md/);

    const normal = await setup();
    await normal.backend.provision({ name: 'n', image: '' });
    expect(normal.w.execs.some((e) => e.cmd.includes('/usr/local/bin/npx'))).toBe(false);
  });

  it('shares nothing when unset, and refuses a path that is not an Xcode app', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'a', image: '' });
    const vm = JSON.parse(
      await readFile(join(vzBoxDir(h.sandboxId, w.home), 'vm.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(vm.shares).toBeUndefined();
    expect(w.execs.some((e) => e.cmd.includes('mount_virtiofs'))).toBe(false);
    expect(resolveHostXcode('')).toBeUndefined();
    expect(() => resolveHostXcode('Xcode.app')).toThrow(/absolute/);
    expect(() => resolveHostXcode(join(w.home, 'nope.app'))).toThrow(UserFacingError);
    expect(() => resolveHostXcode(w.home)).toThrow(/not an Xcode app/);
  });

  it('the guest script never accepts a licence itself', () => {
    const none = guestXcodeSetupScript({});
    expect(none).toContain('licence-missing');
    expect(none).not.toContain('-license');
    expect(none).not.toContain('-runFirstLaunch');
    const some = guestXcodeSetupScript({ IDEXcodeVersionForAgreedToGMLicense: "26'2" });
    expect(some).toContain(`-string '26'\\''2'`);
    expect(some).toContain('-runFirstLaunch');
  });
});

describe('vz-macos agents', () => {
  it('lets the darwin agents through and refuses the rest at create', () => {
    expect(() => assertVzMacosAgents({ agent: 'claude', agents: ['claude'] })).not.toThrow();
    expect(() => assertVzMacosAgents({ agents: ['codex', 'opencode', 'pi'] })).not.toThrow();
    expect(() => assertVzMacosAgents({})).not.toThrow();
    expect(() => assertVzMacosAgents({ agent: 'openclaw' })).toThrow(
      /openclaw does not run in a macOS box/,
    );
    expect(() => assertVzMacosAgents({ agents: ['claude', 'some-plugin-agent'] })).toThrow(
      UserFacingError,
    );
  });
});

describe('vz-macos slots', () => {
  it('refuses a third running macOS VM and names the two holding the slots', async () => {
    const { backend } = await setup();
    await backend.provision({ name: 'one', image: '' });
    await backend.provision({ name: 'two', image: '' });
    const err = await backend.provision({ name: 'three', image: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserFacingError);
    expect((err as Error).message).toMatch(/2 of 2 macOS slots in use/);
    expect((err as Error).message).toMatch(/one \(vzm-/);
    expect((err as Error).message).toMatch(/two \(vzm-/);
  });

  it('a stopped box holds no slot', async () => {
    const { backend } = await setup();
    const a = await backend.provision({ name: 'one', image: '' });
    await backend.provision({ name: 'two', image: '' });
    await backend.stop(a);
    await expect(backend.provision({ name: 'three', image: '' })).resolves.toBeTruthy();
    // ...and now `one` cannot come back until another stops.
    await expect(backend.start(a)).rejects.toThrow(/2 of 2 macOS slots/);
  });

  it('counts a macOS bake, ignores a Linux bake and Linux boxes', async () => {
    world = await fakeWorld({ withBase: false });
    const w = world;
    const running = new Set<string>();
    const probe = async (dir: string) =>
      running.has(dir)
        ? ({ status: 'running' } as unknown as Awaited<ReturnType<typeof w.deps.probeHelper>>)
        : ({ status: 'exited', exit: null } as const);
    const mk = async (dir: string, kind?: string) => {
      await mkdir(dir, { recursive: true });
      if (kind) await writeFile(join(dir, 'vm.json'), JSON.stringify({ kind }));
      running.add(dir);
    };
    await mk(join(vzBakesDir(w.home), 'bake-mac'), 'macos');
    await mk(join(vzBakesDir(w.home), 'bake-linux'), 'linux');
    await mk(vzBoxDir('vz-aaaaaaaaaa', w.home));
    const holders = await macosSlotHolders(w.home, probe);
    expect(holders.map((h) => [h.kind, h.id])).toEqual([['bake', 'bake-mac']]);
  });

  it('maps the helper vm_limit_exceeded to the slot message and releases the lock', async () => {
    world = await fakeWorld({ withBase: false });
    const w = world;
    const err = await withMacosSlot(w.home, w.deps.probeHelper, '/nowhere', async () => {
      throw new HelperError('vm_limit_exceeded', 'limit', 'start');
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserFacingError);
    expect((err as Error).message).toMatch(/macOS/);
    expect(existsSync(macosSlotLockDir(w.home))).toBe(false);
  });

  it('takes over a lock whose owner is gone', async () => {
    world = await fakeWorld({ withBase: false });
    const w = world;
    const lock = macosSlotLockDir(w.home);
    await mkdir(lock, { recursive: true });
    // A pid that cannot be alive.
    await writeFile(join(lock, 'pid'), '2147483646\n');
    await expect(
      withMacosSlot(w.home, w.deps.probeHelper, '/nowhere', async () => 'ok', { waitMs: 2_000 }),
    ).resolves.toBe('ok');
    expect(existsSync(lock)).toBe(false);
  });

  it('times out on a lock a live process holds', async () => {
    world = await fakeWorld({ withBase: false });
    const w = world;
    const lock = macosSlotLockDir(w.home);
    await mkdir(lock, { recursive: true });
    await writeFile(join(lock, 'pid'), `${String(process.pid)}\n`);
    await expect(
      withMacosSlot(w.home, w.deps.probeHelper, '/nowhere', async () => 'ok', { waitMs: 300 }),
    ).rejects.toThrow(/another macOS box start/);
    expect(existsSync(vzHome(w.home))).toBe(true);
  });
});

describe('vz-macos seed, size and prepared state', () => {
  it('seed files carry the key, host name, user and instance id', () => {
    expect(
      macosSeedContents({
        instanceId: 'vzm-x-1',
        authorizedKeys: 'ssh-ed25519 AAAA k',
        hostname: 'vzm-abc',
        user: 'vscode',
      }),
    ).toEqual({
      'instance-id': 'vzm-x-1\n',
      authorized_keys: 'ssh-ed25519 AAAA k\n',
      hostname: 'vzm-abc\n',
      user: 'vscode\n',
    });
    expect(() =>
      macosSeedContents({ instanceId: 'i', authorizedKeys: 'k', hostname: 'a.b c', user: 'u' }),
    ).toThrow(/host name/);
  });

  it('size defaults to 4x8 and refuses below what macOS needs', () => {
    expect(parseVzMacosSize(undefined)).toEqual({ cpus: 4, memoryGB: 8 });
    expect(parseVzMacosSize('6x12')).toEqual({ cpus: 6, memoryGB: 12 });
    expect(() => parseVzMacosSize('1x8')).toThrow(/below what macOS needs/);
    expect(() => parseVzMacosSize('4x2')).toThrow(/below what macOS needs/);
  });

  it('a base is complete only with all three files', async () => {
    const { w } = await setup();
    const base = readMacosPreparedState(w.home).base;
    expect(base?.macosBuild).toBe('26B131');
    expect(macosBaseComplete(base!.dir)).toBe(true);
    await rm(macosPaths(base!.dir).auxStorage);
    expect(macosBaseComplete(base!.dir)).toBe(false);
  });
});
