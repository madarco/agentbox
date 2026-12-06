/**
 * The vz backend against fake deps (no VM, ssh or APFS): the CloudBackend contract the mock
 * backend's suite in @agentbox/sandbox-cloud pins, plus what is vz's own (box dir layout, seed,
 * vm.json, cleanup on a failed create).
 */
import { existsSync } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UserFacingError } from '@agentbox/core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import {
  makeVzBackend,
  parseVzSize,
  resolveBase,
  seedBoxEnv,
  vzBoxDir,
  type PreparedVzBase,
} from '../src/index.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';

let world: FakeWorld | null = null;

afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

async function setup(opts: { withBase?: boolean } = {}) {
  world = await fakeWorld(opts);
  return { w: world, backend: makeVzBackend({ deps: world.deps }) };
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
    // The guest is synced and powered off over ssh, not yanked.
    expect(w.execs.some((e) => /sync; sudo systemctl poweroff/.test(e.cmd))).toBe(true);
    expect(w.tunnelOps).toContain(`close ${h.sandboxId}`);

    await backend.start(h);
    expect(await backend.state(h)).toBe('running');
    expect(w.vms.get(vzBoxDir(h.sandboxId, w.home))?.cold).toBe(true);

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
    await expect(backend.provision({ name: 'b', image: '' })).rejects.toThrow(
      /agentbox prepare --provider vz/,
    );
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
      expect(resolveBase({ image }, base)).toBe(base);
    }
  });

  it('boots the current base for a stale own-base pin, with a warning', () => {
    const logs: string[] = [];
    expect(
      resolveBase({ image: 'agentbox-base-vz-bbbbbbbbbbbb', onLog: (l) => logs.push(l) }, base),
    ).toBe(base);
    expect(logs.join('\n')).toMatch(/box\.imageVz/);
  });

  it('refuses a checkpoint, a foreign image and a missing base', () => {
    expect(() => resolveBase({ image: '', snapshot: 'cp1' }, base)).toThrow(UserFacingError);
    expect(() => resolveBase({ image: 'ubuntu:24.04' }, base)).toThrow(/not a vz base/);
    expect(() => resolveBase({ image: '' }, null)).toThrow(/prepare --provider vz/);
  });
});

describe('parseVzSize / seedBoxEnv', () => {
  it('parses <cpus>x<memGB> and defaults to 4x8', () => {
    expect(parseVzSize(undefined)).toEqual({ cpus: 4, memoryGB: 8 });
    expect(parseVzSize('')).toEqual({ cpus: 4, memoryGB: 8 });
    expect(parseVzSize('6x12')).toEqual({ cpus: 6, memoryGB: 12 });
    expect(parseVzSize(' 2 X 4 ')).toEqual({ cpus: 2, memoryGB: 4 });
    for (const bad of ['4', 'cx23', '0x8', '4x0', '4x8x20', '100x8']) {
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
