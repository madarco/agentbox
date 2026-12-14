/**
 * vz-omarchy without a VM: the autoinstall files, the box seed, the flavor on the shared backend,
 * the bake's cleanup and the guest scripts' syntax.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOX_SEED_LABEL,
  KEYFILE_SCRIPT,
  OMARCHY_ISO,
  boxSeedFiles,
  cidataFiles,
  cleanupVzOmarchyBakeResources,
  makeVzBackend,
  omarchyFingerprint,
  omarchyFlavor,
  prepareVzOmarchy,
  randomAutoinstallSecrets,
  sha512Crypt,
  userConfiguration,
  userCredentials,
  vzBakesDir,
  vzBaseDir,
  vzBoxDir,
  vzOmarchyPreparedBaseExists,
  writeOmarchyPreparedState,
  type WriteIso,
} from '../src/index.js';
import { fakeWorld, type FakeWorld } from './fake-deps.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = resolve(HERE, '..', 'scripts', 'omarchy');
const GIB = 1024 ** 3;

let world: FakeWorld | null = null;
afterEach(async () => {
  if (world) await rm(world.home, { recursive: true, force: true });
  world = null;
});

describe('sha512Crypt', () => {
  it('matches the reference vectors of the SHA-crypt spec', () => {
    expect(sha512Crypt('Hello world!', 'saltstring')).toBe(
      '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1',
    );
    expect(sha512Crypt('Hello world!', 'saltstringsaltstring', 10000)).toBe(
      '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.',
    );
  });
});

describe('Omarchy autoinstall', () => {
  const opts = {
    diskBytes: 64 * GIB,
    hostname: 'vzobake-x',
    username: 'vscode',
    userPasswordHash: '$6$s$h',
    luksPassphrase: 'pass',
  };

  it('fills the disk with an ESP and one LUKS root, on the guest view of the disk', () => {
    const cfg = userConfiguration(opts) as {
      hostname: string;
      disk_config: { device_modifications: Array<{ device: string; partitions: unknown[] }> };
    };
    expect(cfg.hostname).toBe('vzobake-x');
    const dev = cfg.disk_config.device_modifications[0]!;
    expect(dev.device).toBe('/dev/vda');
    const parts = dev.partitions as Array<{
      start: { value: number };
      size: { value: number };
      fs_type: string;
    }>;
    expect(parts.map((p) => p.fs_type)).toEqual(['fat32', 'btrfs']);
    const last = parts[1]!;
    expect(last.start.value + last.size.value).toBe(64 * GIB - 1024 * 1024);
    expect(JSON.stringify(cfg)).toContain('luks');
  });

  it('gives the user sudo and sets no root password', () => {
    const creds = userCredentials(opts) as Record<string, unknown>;
    expect(creds.encryption_password).toBe('pass');
    expect(creds).not.toHaveProperty('root_enc_password');
    expect(creds.users).toEqual([
      expect.objectContaining({ username: 'vscode', enc_password: '$6$s$h', sudo: true }),
    ]);
  });

  it('writes the configurator pair plus the bake key', () => {
    const files = cidataFiles({ ...opts, authorizedKey: 'ssh-ed25519 AAAA k\n' });
    expect(Object.keys(files).sort()).toEqual([
      'authorized_keys',
      'user_configuration.json',
      'user_credentials.json',
    ]);
    expect(files.authorized_keys).toBe('ssh-ed25519 AAAA k\n');
  });

  it('mints a fresh LUKS passphrase and user password every bake', () => {
    const a = randomAutoinstallSecrets();
    const b = randomAutoinstallSecrets();
    expect(a.luksPassphrase).not.toBe(b.luksPassphrase);
    expect(a.userPasswordHash).toMatch(/^\$6\$/);
    expect(a.userPasswordHash).not.toBe(b.userPasswordHash);
  });
});

describe('box seed', () => {
  it('is one value per file, newlines folded, box.env only when there is one', () => {
    const files = boxSeedFiles({
      instanceId: 'vzo-1-abc',
      hostname: 'vzo-1',
      boxName: 'my\nbox',
      pubkey: 'ssh-ed25519 AAAA k',
    });
    expect(files).toEqual({
      'instance-id': 'vzo-1-abc\n',
      hostname: 'vzo-1\n',
      'box-name': 'my box\n',
      authorized_keys: 'ssh-ed25519 AAAA k\n',
    });
    const withEnv = boxSeedFiles({
      instanceId: 'i',
      hostname: 'h',
      boxName: 'b',
      pubkey: 'k',
      boxEnv: { AGENTBOX_BOX_NAME: 'b' },
    });
    expect(withEnv['box.env']).toBe('AGENTBOX_BOX_NAME=b\n');
  });
});

async function omarchyWorld(withBase = true) {
  world = await fakeWorld({ withBase: true });
  const isos = new Map<string, { label: string; files: Record<string, string> }>();
  const writeIso: WriteIso = async (path, label, files) => {
    isos.set(path, { label, files });
    await writeFile(path, 'iso');
  };
  if (withBase) {
    const dir = vzBaseDir('vz-omarchy', 'beef', world.home);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'disk.raw'), 'base');
    writeOmarchyPreparedState(
      {
        schema: 1,
        base: {
          description: 'agentbox-base-vz-omarchy-beefbeefbeef',
          dir,
          contextSha256: 'beef'.repeat(16),
          createdAt: new Date().toISOString(),
        },
      },
      world.home,
    );
  }
  // A fixed host, so memory admission never depends on the machine running the tests.
  const hostMemoryBytes = (): number => 64 * 1024 ** 3;
  const backend = makeVzBackend({
    deps: world.deps,
    flavor: omarchyFlavor({ writeIso }),
    hostMemoryBytes,
  });
  const ubuntu = makeVzBackend({ deps: world.deps, hostMemoryBytes });
  return { w: world, isos, backend, ubuntu };
}

describe('vz-omarchy provision', () => {
  it('clones the Omarchy base with a screen and a plain-file seed labelled agentbox', async () => {
    const { w, isos, backend } = await omarchyWorld();
    const h = await backend.provision({
      name: 'desk',
      image: '',
      env: { AGENTBOX_BOX_NAME: 'desk', AGENTBOX_RELAY_TOKEN: 'secret' },
    });
    expect(backend.name).toBe('vz-omarchy');
    expect(h.sandboxId).toMatch(/^vzo-[0-9a-f]+$/);
    const dir = vzBoxDir(h.sandboxId, w.home);
    const vm = JSON.parse(await readFile(join(dir, 'vm.json'), 'utf8')) as Record<string, unknown>;
    expect(vm).toMatchObject({
      kind: 'linux',
      hostname: h.sandboxId,
      disks: [{ path: 'disk.raw' }, { path: 'seed.iso', readOnly: true }],
      display: { widthPixels: 1920, heightPixels: 1080 },
    });
    const seed = isos.get(join(dir, 'seed.iso'))!;
    expect(seed.label).toBe(BOX_SEED_LABEL);
    expect(seed.files.hostname).toBe(`${h.sandboxId}\n`);
    expect(seed.files['instance-id']).toMatch(new RegExp(`^${h.sandboxId}-[0-9a-f]{8}\\n$`));
    expect(seed.files['box.env']).toBe('AGENTBOX_BOX_NAME=desk\n');
    expect(seed.files.authorized_keys).toContain(`agentbox-vz-${h.sandboxId}`);
    // The Ubuntu NoCloud writer is not used for an Omarchy box.
    expect(w.seeds.size).toBe(0);
  });

  it('refuses a disk size and a checkpoint, which an Omarchy box cannot use', async () => {
    const { backend } = await omarchyWorld();
    await expect(backend.provision({ name: 'd', image: '', size: '4x8x128' })).rejects.toThrow(
      /keep the base's 64 GB disk/,
    );
    await expect(backend.provision({ name: 'c', image: '', snapshot: 'cp1' })).rejects.toThrow(
      /vz-omarchy boxes have no checkpoints yet/,
    );
  });

  it('keeps its boxes apart from vz boxes in the shared boxes dir', async () => {
    const { backend, ubuntu } = await omarchyWorld();
    const o = await backend.provision({ name: 'o', image: '' });
    const u = await ubuntu.provision({ name: 'u', image: '' });
    expect((await backend.list!()).map((b) => b.sandboxId)).toEqual([o.sandboxId]);
    expect((await ubuntu.list!()).map((b) => b.sandboxId)).toEqual([u.sandboxId]);
  });

  it('refuses with the vz-omarchy prepare hint when no Omarchy base is baked', async () => {
    const { backend } = await omarchyWorld(false);
    await expect(backend.provision({ name: 'b', image: '' })).rejects.toThrow(
      /agentbox prepare --provider vz-omarchy/,
    );
  });
});

describe('vz-omarchy bake', () => {
  it('bakes only the agentless base', async () => {
    world = await fakeWorld();
    await expect(prepareVzOmarchy({ deps: world.deps, agents: ['claude'] })).rejects.toThrow(
      /without --agents/,
    );
  });

  it('cleanup stops the helper of each boot and removes only bake dirs', async () => {
    world = await fakeWorld();
    const bake = join(vzBakesDir(world.home), 'mabc-0002');
    for (const sub of ['install', 'live', 'boot'])
      await mkdir(join(bake, sub), { recursive: true });
    await world.deps.spawnHelper({ binary: 'x', boxDir: join(bake, 'live') });
    const outside = join(world.home, 'elsewhere');
    await mkdir(outside, { recursive: true });
    const r = await cleanupVzOmarchyBakeResources(
      [
        { kind: 'vm', id: bake },
        { kind: 'vm', id: outside },
      ],
      { deps: world.deps },
    );
    expect(r.deleted).toEqual([{ kind: 'vm', id: bake }]);
    expect(r.failed.map((f) => f.resource.id)).toEqual([outside]);
    expect(existsSync(bake)).toBe(false);
    expect(world.vms.get(join(bake, 'live'))?.alive).toBe(false);
  });

  it('a base exists while its disk does', async () => {
    const { w } = await omarchyWorld();
    const dir = vzBaseDir('vz-omarchy', 'beef', w.home);
    expect(await vzOmarchyPreparedBaseExists({ base: { dir } })).toBe(true);
    expect(await vzOmarchyPreparedBaseExists({ base: { dir: join(w.home, 'x') } })).toBe(false);
    expect(await vzOmarchyPreparedBaseExists(null)).toBeUndefined();
  });

  it('the fingerprint covers the build context and the pinned ISO', () => {
    expect(omarchyFingerprint('a')).not.toBe(omarchyFingerprint('b'));
    expect(omarchyFingerprint('a')).toMatch(/^[0-9a-f]{64}$/);
    expect(OMARCHY_ISO.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(OMARCHY_ISO.url).toContain(OMARCHY_ISO.version);
  });
});

describe('Omarchy guest scripts', () => {
  it('parse as bash', () => {
    for (const name of ['install-box-arch.sh', 'agentbox-vnc-start', 'agentbox-seed']) {
      execFileSync('bash', ['-n', join(SCRIPTS, name)]);
    }
    execFileSync('bash', ['-n'], { input: KEYFILE_SCRIPT });
  });

  it('the clipboard bridge parses as python and the bake installs and enables it', () => {
    const bridge = join(SCRIPTS, 'agentbox-clipboard-bridge');
    execFileSync('python3', ['-c', 'import ast, sys; ast.parse(open(sys.argv[1]).read())', bridge]);
    const install = readFileSync(join(SCRIPTS, 'install-box-arch.sh'), 'utf8');
    expect(install).toMatch(/wayvnc spice-vdagent xclip/);
    expect(install).toContain('/tmp/agentbox-clipboard-bridge');
    expect(install).toContain('systemctl --global enable agentbox-clipboard-bridge.service');
  });

  it('the keyfile step adds a preferred pbkdf2 slot and names it on the kernel command line', () => {
    expect(KEYFILE_SCRIPT).toContain('--pbkdf pbkdf2');
    expect(KEYFILE_SCRIPT).toContain('--priority prefer');
    expect(KEYFILE_SCRIPT).toContain('cryptkey=rootfs:$key');
    expect(KEYFILE_SCRIPT).toContain('FILES+=($key)');
  });
});
