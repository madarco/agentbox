/**
 * The vz backend against fake deps (no VM, ssh or APFS): the CloudBackend contract the mock
 * backend's suite in @agentbox/sandbox-cloud pins, plus what is vz's own (box dir layout, seed,
 * vm.json, cleanup on a failed create).
 */
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UserFacingError } from '@agentbox/core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import {
  defaultMemoryReserveBytes,
  makeVzBackend,
  parseVzSize,
  resolveBase,
  seedBoxEnv,
  vzBoxDir,
  vzColdBoots,
  type PreparedVzBase,
} from '../src/index.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';

let world: FakeWorld | null = null;

afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

const GIB = 1024 ** 3;

async function setup(opts: { withBase?: boolean; hostGB?: number } = {}) {
  world = await fakeWorld(opts);
  const notes: string[] = [];
  const backend = makeVzBackend({
    deps: world.deps,
    hostMemoryBytes: () => (opts.hostGB ?? 64) * GIB,
    notify: (id, line) => notes.push(`${id} ${line}`),
  });
  return { w: world, backend, notes };
}

/** The first bytes of a (sparse, 64 GB) fake disk: the clone marker. */
async function head(path: string): Promise<string> {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, 512, 0);
    return buf.subarray(0, bytesRead).toString('utf8').replace(/\0+$/, '');
  } finally {
    await fh.close();
  }
}

async function lifecycleLog(w: FakeWorld, id: string): Promise<string> {
  return readFile(join(vzBoxDir(id, w.home), 'lifecycle.log'), 'utf8').catch(() => '');
}

describe('vz CloudBackend contract', () => {
  it('state transitions: provision -> pause -> resume -> stop -> start -> destroy', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    expect(h.sandboxId).toMatch(/^vz-[a-z0-9]{10}$/);
    expect(await backend.state(h)).toBe('running');
    expect(await backend.get(h.sandboxId)).toEqual({ sandboxId: h.sandboxId });

    await backend.pause(h);
    expect(await backend.state(h)).toBe('paused');
    await backend.resume(h);
    expect(await backend.state(h)).toBe('running');

    await backend.stop(h);
    expect(await backend.state(h)).toBe('stopped');
    // Stop is a save: the guest syncs over ssh first, then the helper saves and exits.
    const dir = vzBoxDir(h.sandboxId, w.home);
    expect(w.execs.some((e) => e.cmd === `bash -lc 'sudo sync'`)).toBe(true);
    expect(w.helperOps).toContain(`save ${dir}`);
    expect(w.execs.some((e) => /poweroff/.test(e.cmd))).toBe(false);
    expect(existsSync(join(dir, 'state.vzvmsave'))).toBe(true);
    expect(w.tunnelOps).toContain(`close ${h.sandboxId}`);

    await backend.start(h);
    expect(await backend.state(h)).toBe('running');
    // Start restores the save; the guest clock is set from the host's after a restore.
    expect(w.vms.get(dir)?.bootedFrom).toBe('restore');
    expect(w.vms.get(dir)?.cold).toBeUndefined();
    expect(w.execs.some((e) => /sudo date -u -s @\d+/.test(e.cmd))).toBe(true);
    // Every boot, restore included, puts paste into the box's web screen.
    expect(w.execs.filter((e) => e.cmd.includes('agentbox-paste.js')).length).toBe(2);
    expect(await lifecycleLog(w, h.sandboxId)).toMatch(/saved .* restored from the save file/s);

    await backend.destroy(h);
    expect(await backend.state(h)).toBe('missing');
    expect(await backend.get(h.sandboxId)).toBeNull();
    expect(existsSync(vzBoxDir(h.sandboxId, w.home))).toBe(false);
  });

  it('resume of a stopped box boots it', async () => {
    const { backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.stop(h);
    await backend.resume(h);
    expect(await backend.state(h)).toBe('running');
  });

  it('list() reports each box dir with its name and state', async () => {
    const { backend } = await setup();
    expect(await backend.list!()).toEqual([]);
    const a = await backend.provision({ name: 'alpha', image: '' });
    const b = await backend.provision({ name: 'beta', image: '' });
    await backend.stop(b);
    const rows = await backend.list!();
    expect(rows.map((r) => [r.sandboxId, r.name, r.state]).sort()).toEqual(
      [
        [a.sandboxId, 'alpha', 'running'],
        [b.sandboxId, 'beta', 'stopped'],
      ].sort(),
    );
  });

  it('exec runs a login shell as vscode over the ControlMaster, in cwd', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.exec(h, 'echo hi', { cwd: '/workspace' });
    const last = w.execs.at(-1)!;
    expect(last.user).toBe('vscode');
    expect(last.host).toBe('192.168.64.20');
    expect(last.controlPath).toBe(`/tmp/cm-${h.sandboxId}.sock`);
    expect(last.cmd).toBe(`bash -lc 'cd '\\''/workspace'\\'' && echo hi'`);
  });

  it('files, preview URL and attach go over the box tunnel', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.uploadFile(h, '/host/a', '/tmp/a');
    await backend.downloadFile(h, '/tmp/a', '/host/b');
    expect(w.uploads).toEqual(['/host/a->/tmp/a']);
    expect(w.downloads).toEqual(['/tmp/a->/host/b']);

    w.execStdout['find '] = 'one\tf\ntwo\td\n';
    expect(await backend.listFiles(h, '/tmp')).toEqual([
      { name: 'one', isDir: false },
      { name: 'two', isDir: true },
    ]);

    expect((await backend.previewUrl(h, 8080)).url).toBe('http://127.0.0.1:48080');
    expect((await backend.signedPreviewUrl!(h, 8080, 60)).url).toBe('http://127.0.0.1:48080');
    expect((await backend.refreshPreviewUrl!(h, 3000)).url).toBe('http://127.0.0.1:43000');
    expect(w.tunnelOps.filter((o) => o.startsWith('refresh')).length).toBeGreaterThan(1);

    const argv = await backend.attachArgv!(h);
    expect(argv[0]).toBe('ssh');
    expect(argv.at(-1)).toBe('vscode@192.168.64.20');
  });

  it('refuses lifecycle and exec on a box that does not exist or is not running', async () => {
    const { backend } = await setup();
    const ghost = { sandboxId: 'vz-0000000000' };
    expect(await backend.state(ghost)).toBe('missing');
    await expect(backend.exec(ghost, 'true')).rejects.toThrow(/no longer exists/);
    await expect(backend.start(ghost)).rejects.toThrow(/no longer exists/);
    await expect(backend.exec({ sandboxId: '../etc' }, 'true')).rejects.toThrow(
      /invalid sandbox id/,
    );
    expect(await backend.get('../etc')).toBeNull();

    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.stop(h);
    await expect(backend.exec(h, 'true')).rejects.toThrow(/not running/);
    await backend.start(h);
    await backend.pause(h);
    await expect(backend.exec(h, 'true')).rejects.toThrow(/paused/);
  });

  it('composes into a Provider via createCloudProvider', async () => {
    const { backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    const provider = createCloudProvider(backend);
    expect(provider.name).toBe('vz');
    const record = {
      id: 'b1',
      name: 'b1',
      provider: 'vz' as const,
      container: `cloud:${h.sandboxId}`,
      image: '',
      workspacePath: '/tmp',
      createdAt: new Date().toISOString(),
      cloud: { backend: 'vz', sandboxId: h.sandboxId, webPort: 8080 },
    };
    const spec = await provider.buildAttach!(record, 'shell');
    expect(spec.argv[0]).toBe('ssh');
  });
});

describe('vz provision', () => {
  it('writes the box dir: cloned disk, per-box seed, vm.json, box.json', async () => {
    const { w, backend } = await setup();
    const logs: string[] = [];
    const h = await backend.provision({
      name: 'my-box',
      image: 'agentbox/box:dev',
      size: '2x4',
      env: {
        AGENTBOX_BOX_NAME: 'my-box',
        AGENTBOX_RELAY_TOKEN: 'secret',
        AGENTBOX_BRIDGE_TOKEN: 'secret2',
        OTHER: 'x',
      },
      onLog: (l) => logs.push(l),
    });
    const dir = vzBoxDir(h.sandboxId, w.home);
    expect(h.landedSize).toBe('2x4');
    expect(h.resources).toEqual({ cpu: 2, memory: 4, disk: 64 });
    expect((await stat(join(dir, 'disk.raw'))).size).toBe(64 * 1024 ** 3);

    const vm = JSON.parse(await readFile(join(dir, 'vm.json'), 'utf8')) as Record<string, unknown>;
    expect(vm).toMatchObject({
      version: 1,
      kind: 'linux',
      cpus: 2,
      memoryMiB: 4096,
      hostname: h.sandboxId,
      disks: [{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }],
    });

    const seed = w.seeds.get(join(dir, 'seed.iso'))!;
    expect(seed.metaData).toContain(`local-hostname: ${h.sandboxId}`);
    expect(seed.metaData).toMatch(new RegExp(`instance-id: ${h.sandboxId}-[0-9a-f]{8}`));
    expect(seed.userData).toContain('- name: vscode');
    expect(seed.userData).toContain(`ssh-ed25519 AAAAfake agentbox-vz-${h.sandboxId}`);
    expect(seed.userData).toContain('AGENTBOX_BOX_NAME=my-box');
    expect(seed.userData).not.toContain('secret');
    expect(seed.userData).not.toContain('OTHER');
    expect(seed.networkConfig).toContain('dhcp-identifier: mac');

    const meta = JSON.parse(await readFile(join(dir, 'box.json'), 'utf8')) as { name: string };
    expect(meta.name).toBe('my-box');
    expect(logs.some((l) => /ready in/.test(l))).toBe(true);
  });

  it('gives every box its own id, dir and seed', async () => {
    const { w, backend } = await setup();
    const a = await backend.provision({ name: 'a', image: '' });
    const b = await backend.provision({ name: 'b', image: '' });
    expect(a.sandboxId).not.toBe(b.sandboxId);
    const sa = w.seeds.get(join(vzBoxDir(a.sandboxId, w.home), 'seed.iso'))!;
    const sb = w.seeds.get(join(vzBoxDir(b.sandboxId, w.home), 'seed.iso'))!;
    expect(sa.metaData).not.toBe(sb.metaData);
    expect(sa.userData).not.toBe(sb.userData);
  });

  it('removes the box when the guest never gets an address', async () => {
    const { w, backend } = await setup();
    w.nextIp = null;
    await expect(backend.provision({ name: 'b', image: '' })).rejects.toThrow(/no address/);
    expect(await backend.list!()).toEqual([]);
    expect([...w.vms.values()].every((vm) => !vm.alive)).toBe(true);
  });

  it('refuses with an actionable error when no base is baked', async () => {
    const { backend } = await setup({ withBase: false });
    await expect(backend.provision({ name: 'b', image: '', imageRegistry: '' })).rejects.toThrow(
      /agentbox prepare --provider vz/,
    );
  });

  it('sizes the disk from the third part of --size', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'big', image: '', size: '2x4x128' });
    expect(h.landedSize).toBe('2x4x128');
    expect(h.resources).toEqual({ cpu: 2, memory: 4, disk: 128 });
    expect((await stat(join(vzBoxDir(h.sandboxId, w.home), 'disk.raw'))).size).toBe(128 * GIB);
  });
});

describe('vz stop and start: save and restore', () => {
  it('a refused restore cold boots and says so in lifecycle.log and the hub log', async () => {
    const { w, backend, notes } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.stop(h);
    w.restoreFails = 'VZErrorDomain 12: permission denied';
    await backend.start(h);
    const dir = vzBoxDir(h.sandboxId, w.home);
    expect(w.vms.get(dir)?.bootedFrom).toBe('cold');
    expect(existsSync(join(dir, 'state.vzvmsave'))).toBe(false);
    const log = await lifecycleLog(w, h.sandboxId);
    expect(log).toMatch(
      /came back COLD: the restore failed \(VZErrorDomain 12: permission denied\)/,
    );
    expect(notes.join('\n')).toMatch(/came back COLD/);
    // No clock fix for a cold boot: the guest booted with the right time.
    expect(w.execs.some((e) => /sudo date -u -s/.test(e.cmd))).toBe(false);

    const cold = await vzColdBoots(w.home);
    expect(cold.map((c) => c.sandboxId)).toEqual([h.sandboxId]);
    // A later save and restore supersedes it.
    w.restoreFails = null;
    await backend.stop(h);
    await backend.start(h);
    expect(await vzColdBoots(w.home)).toEqual([]);
  });

  it('shuts the guest down instead of saving when the guest sync fails', async () => {
    const { w, backend, notes } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    w.execExit['sudo sync'] = 1;
    await backend.stop(h);
    const dir = vzBoxDir(h.sandboxId, w.home);
    expect(w.helperOps).not.toContain(`save ${dir}`);
    expect(w.execs.some((e) => /sudo systemctl poweroff/.test(e.cmd))).toBe(true);
    expect(existsSync(join(dir, 'state.vzvmsave'))).toBe(false);
    expect(notes.join('\n')).toMatch(/guest sync failed/);
    expect(await backend.state(h)).toBe('stopped');
  });

  it('shuts the guest down when save is unsupported or fails', async () => {
    const { w, backend } = await setup();
    const a = await backend.provision({ name: 'a', image: '' });
    w.saveSupported = false;
    await backend.stop(a);
    expect(w.helperOps).not.toContain(`save ${vzBoxDir(a.sandboxId, w.home)}`);
    expect(await lifecycleLog(w, a.sandboxId)).toMatch(/save unsupported/);

    w.saveSupported = true;
    w.saveFails = 'save_failed';
    const b = await backend.provision({ name: 'b', image: '' });
    await backend.stop(b);
    expect(w.helperOps).toContain(`save ${vzBoxDir(b.sandboxId, w.home)}`);
    expect(await lifecycleLog(w, b.sandboxId)).toMatch(/save failed \(save_failed/);
    expect(await backend.state(b)).toBe('stopped');
  });

  it('saves a paused box after resuming it for the guest sync', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'b1', image: '' });
    await backend.pause(h);
    await backend.stop(h);
    const dir = vzBoxDir(h.sandboxId, w.home);
    const ops = w.helperOps.filter((o) => o.endsWith(dir));
    expect(ops.slice(-2)).toEqual([`resume ${dir}`, `save ${dir}`]);
    expect(await backend.state(h)).toBe('stopped');
  });
});

describe('vz memory admission', () => {
  it('refuses a create or start that the Mac cannot hold, with the numbers', async () => {
    // 32 GB host: 6.4 GB reserve leaves 25.6 GB, so three 8 GB boxes fit and a fourth does not.
    const { backend } = await setup({ hostGB: 32 });
    const boxes = [];
    for (const n of ['a', 'b', 'c']) boxes.push(await backend.provision({ name: n, image: '' }));
    const err = await backend.provision({ name: 'd', image: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserFacingError);
    expect(String((err as Error).message)).toMatch(
      /not enough memory .* 8\.0 GB: this Mac has 32 GB, running vz VMs hold 24 GB .* 6\.4 GB stays free/,
    );
    // A smaller box still fits; a stopped one frees its memory for another start.
    await backend.provision({ name: 'small', image: '', size: '1x1' });
    await backend.stop(boxes[0]!);
    await backend.provision({ name: 'd', image: '' });
    await expect(backend.start(boxes[0]!)).rejects.toThrow(/not enough memory/);
  });

  it('keeps 20% of RAM, at least 4 GB', () => {
    expect(defaultMemoryReserveBytes(96 * GIB)).toBe(Math.round(96 * GIB * 0.2));
    expect(defaultMemoryReserveBytes(8 * GIB)).toBe(4 * GIB);
  });
});

describe('vz checkpoints', () => {
  it('syncs, pauses, clones the disk and resumes; a box created from it gets a new identity', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'src', image: '' });
    const dir = vzBoxDir(h.sandboxId, w.home);
    w.helperOps.length = 0;
    w.execs.length = 0;
    await backend.createSnapshot!(h, 'agentbox-ckpt-abc_proj-warm');
    expect(w.execs.map((e) => e.cmd)).toEqual([`bash -lc 'sudo sync'`]);
    expect(w.helperOps).toEqual([`pause ${dir}`, `resume ${dir}`]);
    const ckpt = join(w.home, '.agentbox', 'vz', 'checkpoints', 'agentbox-ckpt-abc_proj-warm');
    expect(await head(join(ckpt, 'disk.raw'))).toMatch(/^clone-of:.*disk\.raw/);
    const meta = JSON.parse(await readFile(join(ckpt, 'checkpoint.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(meta).toMatchObject({ sourceSandboxId: h.sandboxId, sourceName: 'src' });
    expect(await backend.snapshotExists!('agentbox-ckpt-abc_proj-warm')).toBe(true);
    await expect(backend.createSnapshot!(h, 'agentbox-ckpt-abc_proj-warm')).rejects.toThrow(
      /already exists/,
    );

    const child = await backend.provision({
      name: 'child',
      image: '',
      snapshot: 'agentbox-ckpt-abc_proj-warm',
    });
    const cdir = vzBoxDir(child.sandboxId, w.home);
    expect(await head(join(cdir, 'disk.raw'))).toContain(`clone-of:${ckpt}`);
    expect((await stat(join(cdir, 'disk.raw'))).size).toBe(64 * GIB);
    const seed = w.seeds.get(join(cdir, 'seed.iso'))!;
    expect(seed.metaData).toContain(`instance-id: ${child.sandboxId}-`);
    // Only the child's own key may log in, not the source box's.
    expect(
      w.execs.some(
        (e) =>
          e.cmd.includes('> ~/.ssh/authorized_keys') &&
          e.cmd.includes(`agentbox-vz-${child.sandboxId}`),
      ),
    ).toBe(true);
    const cmeta = JSON.parse(await readFile(join(cdir, 'box.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(cmeta.checkpoint).toBe('agentbox-ckpt-abc_proj-warm');

    await backend.deleteSnapshot!('agentbox-ckpt-abc_proj-warm');
    expect(await backend.snapshotExists!('agentbox-ckpt-abc_proj-warm')).toBe(false);
    expect(existsSync(ckpt)).toBe(false);
    // Deleting again is fine; the child does not depend on it.
    await backend.deleteSnapshot!('agentbox-ckpt-abc_proj-warm');
    expect(await backend.state(child)).toBe('running');
  });

  it('leaves a paused box paused and refuses unsafe names', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'src', image: '' });
    await backend.pause(h);
    await backend.createSnapshot!(h, 'cp1');
    expect(await backend.state(h)).toBe('paused');
    await expect(backend.createSnapshot!(h, '../../x')).rejects.toThrow(/not a usable/);
    expect(await backend.snapshotExists!('../../x')).toBe(false);
    expect(existsSync(join(w.home, '.agentbox', 'vz', 'checkpoints', 'cp1', 'disk.raw'))).toBe(
      true,
    );
  });

  it('fails without a checkpoint when the guest sync fails', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'src', image: '' });
    w.execExit['sudo sync'] = 1;
    await expect(backend.createSnapshot!(h, 'cp1')).rejects.toThrow(/sync/);
    expect(await backend.snapshotExists!('cp1')).toBe(false);
    expect(await backend.state(h)).toBe('running');
  });

  it('re-pauses a paused box and leaves no partial dir when the sync fails', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'src', image: '' });
    await backend.pause(h);
    w.execExit['sudo sync'] = 1;
    await expect(backend.createSnapshot!(h, 'cp1')).rejects.toThrow(/sync/);
    expect(await backend.state(h)).toBe('paused');
    expect(await readdir(join(w.home, '.agentbox', 'vz', 'checkpoints'))).toEqual([]);
  });

  it('clones a stopped box without starting it', async () => {
    const { w, backend } = await setup();
    const h = await backend.provision({ name: 'src', image: '' });
    await backend.stop(h);
    const execs = w.execs.length;
    await backend.createSnapshot!(h, 'cp1');
    expect(await backend.state(h)).toBe('stopped');
    expect(w.execs.length).toBe(execs);
    const ckpt = join(w.home, '.agentbox', 'vz', 'checkpoints', 'cp1');
    expect(await head(join(ckpt, 'disk.raw'))).toContain(
      `clone-of:${join(vzBoxDir(h.sandboxId, w.home), 'disk.raw')}`,
    );
  });

  it('a Provider with this backend offers checkpoints', async () => {
    const { backend } = await setup();
    expect(typeof backend.createSnapshot).toBe('function');
    expect(typeof backend.deleteSnapshot).toBe('function');
  });
});

describe('vz list and prune', () => {
  it('names a half-made box dir by its id so prune can offer it', async () => {
    const { w, backend } = await setup();
    const id = 'vz-deadbeef00';
    await mkdir(vzBoxDir(id, w.home), { recursive: true });
    const rows = await backend.list!();
    expect(rows).toEqual([{ sandboxId: id, name: id, state: 'missing' }]);
    await backend.destroy({ sandboxId: id });
    expect(await backend.list!()).toEqual([]);
  });
});

describe('resolveBase', () => {
  const base: PreparedVzBase = {
    description: 'agentbox-base-vz-aaaaaaaaaaaa',
    dir: '/x',
    contextSha256: 'a'.repeat(64),
    createdAt: '2026-12-06T00:00:00Z',
  };

  it('boots the current base for the pin, the scaffold default and no image', () => {
    for (const image of ['', 'agentbox/box:dev', base.description]) {
      const src = resolveBase({ image }, base);
      expect(src.kind === 'base' && src.base).toBe(base);
      expect(src.disk).toBe('/x/disk.raw');
    }
  });

  it('boots the current base for a stale own-base pin, with a warning', () => {
    const logs: string[] = [];
    const src = resolveBase(
      { image: 'agentbox-base-vz-bbbbbbbbbbbb', onLog: (l) => logs.push(l) },
      base,
    );
    expect(src.kind === 'base' && src.base).toBe(base);
    expect(logs.join('\n')).toMatch(/box\.imageVz/);
  });

  it('refuses a missing or unsafe checkpoint, a foreign image and a missing base', () => {
    expect(() => resolveBase({ image: '', snapshot: 'cp1' }, base, '/nonexistent')).toThrow(
      /not on this Mac/,
    );
    expect(() => resolveBase({ image: '', snapshot: '../escape' }, base)).toThrow(UserFacingError);
    expect(() => resolveBase({ image: 'ubuntu:24.04' }, base)).toThrow(/not a vz base/);
    expect(() => resolveBase({ image: '' }, null)).toThrow(/prepare --provider vz/);
  });
});

describe('parseVzSize / seedBoxEnv', () => {
  it('parses <cpus>x<memGB>[x<diskGB>] and defaults to 4x8 with a 64 GB disk', () => {
    expect(parseVzSize(undefined)).toEqual({ cpus: 4, memoryGB: 8, diskGB: 64 });
    expect(parseVzSize('')).toEqual({ cpus: 4, memoryGB: 8, diskGB: 64 });
    expect(parseVzSize('6x12')).toEqual({ cpus: 6, memoryGB: 12, diskGB: 64 });
    expect(parseVzSize(' 2 X 4 ')).toEqual({ cpus: 2, memoryGB: 4, diskGB: 64 });
    expect(parseVzSize('8x16x128')).toEqual({ cpus: 8, memoryGB: 16, diskGB: 128 });
    for (const bad of ['4', 'cx23', '0x8', '4x0', '4x8x8', '100x8', '4x8x128x1']) {
      expect(() => parseVzSize(bad), bad).toThrow(UserFacingError);
    }
  });

  it('passes AGENTBOX_* through minus the relay and bridge secrets', () => {
    expect(
      seedBoxEnv({
        AGENTBOX_BOX_NAME: 'b',
        AGENTBOX_RELAY_URL: 'u',
        AGENTBOX_RELAY_TOKEN: 't',
        AGENTBOX_BRIDGE_TOKEN: 't2',
        AGENTBOX_MULTI: 'a\nb',
        PATH: '/bin',
        AGENTBOX_UNSET: undefined,
      }),
    ).toEqual({ AGENTBOX_BOX_NAME: 'b' });
  });
});
