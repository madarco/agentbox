import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import { HelperError } from '../src/helper-client.js';
import type { HelperClient, HelperProbe, SpawnHelperOptions } from '../src/helper-client.js';
import { helperPaths } from '../src/paths.js';
import type { SeedFiles } from '../src/seed.js';
import type { TunnelOpenOptions, VzDeps } from '../src/transport.js';
import { BASE_DISK, writePreparedState } from '../src/prepared-state.js';

interface FakeVm {
  pid: number;
  phase: 'running' | 'paused';
  alive: boolean;
  ip: string | null;
  cold?: boolean;
  bootedFrom: 'cold' | 'restore';
  restoreError?: string;
  memoryMiB: number;
}

export interface FakeWorld {
  home: string;
  deps: VzDeps;
  vms: Map<string, FakeVm>;
  seeds: Map<string, SeedFiles>;
  execs: Array<{ host: string; user?: string; cmd: string; controlPath?: string }>;
  uploads: string[];
  downloads: string[];
  tunnelOps: string[];
  /** Ops sent to helpers, `<op> <boxDir>`. */
  helperOps: string[];
  /** Address the next VM boots with; null makes the guest never get one. */
  nextIp: string | null;
  /** stdout an exec matching the key (substring) returns. */
  execStdout: Record<string, string>;
  /** Exit code an exec matching the key (substring) returns. */
  execExit: Record<string, number>;
  /** A restore that VZ refuses, as with the screen locked: the helper cold boots. */
  restoreFails: string | null;
  /** The helper's `save` fails with this code. */
  saveFails: string | null;
  saveSupported: boolean;
}

let nextPid = 70_000;

/** A `VzDeps` with no VM, process, ssh or APFS behind it, plus a prepared base in a temp home. */
export async function fakeWorld(opts: { withBase?: boolean } = {}): Promise<FakeWorld> {
  const home = await mkdtemp(join(tmpdir(), 'vzh-'));
  const world: FakeWorld = {
    home,
    vms: new Map(),
    seeds: new Map(),
    execs: [],
    uploads: [],
    downloads: [],
    tunnelOps: [],
    helperOps: [],
    nextIp: '192.168.64.20',
    execStdout: {},
    execExit: {},
    restoreFails: null,
    saveFails: null,
    saveSupported: true,
    deps: undefined as unknown as VzDeps,
  };

  const stateOf = (vm: FakeVm) => ({
    pid: vm.pid,
    phase: vm.phase,
    vmState: vm.phase,
    bootedFrom: vm.bootedFrom,
    ...(vm.restoreError ? { restoreError: vm.restoreError } : {}),
    memoryMiB: vm.memoryMiB,
    saveSupported: world.saveSupported,
    ...(world.saveSupported ? {} : { saveUnsupportedReason: 'no save on this config' }),
  });

  const clientFor = (boxDir: string, vm: FakeVm): HelperClient =>
    ({
      boxDir,
      pid: vm.pid,
      state: async () => stateOf(vm),
      ip: async () => ({ ip: vm.ip, source: vm.ip ? 'lease-name' : null }),
      pause: async () => {
        world.helperOps.push(`pause ${boxDir}`);
        vm.phase = 'paused';
        return { phase: 'paused', ms: 1 };
      },
      resume: async () => {
        world.helperOps.push(`resume ${boxDir}`);
        vm.phase = 'running';
        return { phase: 'running', ms: 1 };
      },
      save: async () => {
        world.helperOps.push(`save ${boxDir}`);
        if (world.saveFails) throw new HelperError(world.saveFails, 'save refused', 'save');
        await writeFile(helperPaths(boxDir).save, 'memory');
        vm.alive = false;
        return { path: helperPaths(boxDir).save, bytes: 6, ms: 900 };
      },
      stop: async (o: { guestShutdown?: () => Promise<unknown>; force?: boolean } = {}) => {
        world.helperOps.push(`stop ${boxDir}`);
        if (o.guestShutdown && !o.force) await o.guestShutdown();
        vm.alive = false;
        return { how: o.force ? 'force' : o.guestShutdown ? 'guest' : 'requestStop', exit: null };
      },
    }) as unknown as HelperClient;

  const probe = async (boxDir: string): Promise<HelperProbe> => {
    const vm = world.vms.get(boxDir);
    if (!vm || !vm.alive) return { status: 'exited', exit: null };
    return {
      status: 'running',
      client: clientFor(boxDir, vm),
      state: stateOf(vm) as unknown as Extract<HelperProbe, { status: 'running' }>['state'],
    };
  };

  world.deps = {
    home: () => home,
    helperBinary: async (flavor) => `/fake/${flavor}.app/Contents/MacOS/agentbox-vz`,
    spawnHelper: async (o: SpawnHelperOptions) => {
      const existing = world.vms.get(o.boxDir);
      if (existing?.alive) throw new Error('already running');
      const save = helperPaths(o.boxDir).save;
      const hasSave = existsSync(save);
      const restore = hasSave && !o.cold && world.restoreFails === null;
      let memoryMiB = 0;
      try {
        memoryMiB = (
          JSON.parse(readFileSync(helperPaths(o.boxDir).config, 'utf8')) as { memoryMiB: number }
        ).memoryMiB;
      } catch {
        // no vm.json
      }
      const vm: FakeVm = {
        pid: nextPid++,
        phase: 'running',
        alive: true,
        ip: world.nextIp,
        bootedFrom: restore ? 'restore' : 'cold',
        ...(hasSave && !restore
          ? { restoreError: o.cold ? 'cold boot requested' : (world.restoreFails ?? '') }
          : {}),
        memoryMiB,
        ...(o.cold !== undefined ? { cold: o.cold } : {}),
      };
      // The real helper deletes the file once a guest runs from this start.
      if (hasSave) await rm(save, { force: true });
      world.vms.set(o.boxDir, vm);
      return clientFor(o.boxDir, vm);
    },
    probeHelper: probe,
    // Sparse, like a clone: the source's size, none of its bytes beyond a marker.
    cloneFile: async (src, dst) => {
      const { size } = await stat(src);
      await writeFile(dst, `clone-of:${src}`);
      await truncate(dst, Math.max(size, `clone-of:${src}`.length));
    },
    writeSeedIso: async (isoPath, files) => {
      world.seeds.set(isoPath, files);
      await writeFile(isoPath, 'iso');
    },
    mintKey: async (dir, comment) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'id_ed25519'), 'key');
      return {
        dir,
        privatePath: join(dir, 'id_ed25519'),
        publicPath: join(dir, 'id_ed25519.pub'),
        publicKey: `ssh-ed25519 AAAAfake ${comment}`,
      };
    },
    ssh: {
      exec: async (t: SshTargetArgs, cmd: string) => {
        world.execs.push({
          host: t.host,
          ...(t.user ? { user: t.user } : {}),
          cmd,
          ...(t.controlPath ? { controlPath: t.controlPath } : {}),
        });
        const hit = Object.entries(world.execStdout).find(([k]) => cmd.includes(k));
        const exit = Object.entries(world.execExit).find(([k]) => cmd.includes(k));
        return { exitCode: exit ? exit[1] : 0, stdout: hit ? hit[1] : '', stderr: '' };
      },
      upload: async (_t, local, remote) => {
        world.uploads.push(`${local}->${remote}`);
      },
      download: async (_t, remote, local) => {
        world.downloads.push(`${remote}->${local}`);
      },
      waitReady: async () => true,
      argv: (t) => ['-i', t.identity ?? ''],
    },
    tunnels: {
      open: async (o: TunnelOpenOptions) => {
        world.tunnelOps.push(`open ${o.boxId} ${o.user}@${o.host}`);
      },
      refresh: async (o: TunnelOpenOptions) => {
        world.tunnelOps.push(`refresh ${o.boxId} ${o.user}@${o.host}`);
      },
      forward: async (id, port) => {
        world.tunnelOps.push(`forward ${id} ${String(port)}`);
        return 40_000 + port;
      },
      controlPath: (id) => `/tmp/cm-${id}.sock`,
      close: async (id) => {
        world.tunnelOps.push(`close ${id}`);
      },
    },
  };

  if (opts.withBase !== false) {
    const dir = join(home, '.agentbox', 'vz', 'bases', 'vz', 'f00d');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, BASE_DISK), 'base');
    writePreparedState(
      {
        schema: 1,
        base: {
          description: 'agentbox-base-vz-f00df00df00d',
          dir,
          contextSha256: 'f00d'.repeat(16),
          createdAt: new Date().toISOString(),
        },
      },
      home,
    );
  }
  return world;
}
