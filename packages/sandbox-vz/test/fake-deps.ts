import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import type { HelperClient, HelperProbe, SpawnHelperOptions } from '../src/helper-client.js';
import type { SeedFiles } from '../src/seed.js';
import type { TunnelOpenOptions, VzDeps } from '../src/transport.js';
import { BASE_DISK, writePreparedState } from '../src/prepared-state.js';

interface FakeVm {
  pid: number;
  phase: 'running' | 'paused';
  alive: boolean;
  ip: string | null;
  cold?: boolean;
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
  /** Address the next VM boots with; null makes the guest never get one. */
  nextIp: string | null;
  /** stdout an exec matching the key (substring) returns. */
  execStdout: Record<string, string>;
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
    nextIp: '192.168.64.20',
    execStdout: {},
    deps: undefined as unknown as VzDeps,
  };

  const clientFor = (boxDir: string, vm: FakeVm): HelperClient =>
    ({
      boxDir,
      pid: vm.pid,
      ip: async () => ({ ip: vm.ip, source: vm.ip ? 'lease-name' : null }),
      pause: async () => {
        vm.phase = 'paused';
        return { phase: 'paused', ms: 1 };
      },
      resume: async () => {
        vm.phase = 'running';
        return { phase: 'running', ms: 1 };
      },
      stop: async (o: { guestShutdown?: () => Promise<unknown>; force?: boolean } = {}) => {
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
      state: {
        pid: vm.pid,
        phase: vm.phase,
        vmState: vm.phase,
      } as unknown as Extract<HelperProbe, { status: 'running' }>['state'],
    };
  };

  world.deps = {
    home: () => home,
    helperBinary: async () => '/fake/agentbox-vz',
    spawnHelper: async (o: SpawnHelperOptions) => {
      const existing = world.vms.get(o.boxDir);
      if (existing?.alive) throw new Error('already running');
      const vm: FakeVm = {
        pid: nextPid++,
        phase: 'running',
        alive: true,
        ip: world.nextIp,
        ...(o.cold !== undefined ? { cold: o.cold } : {}),
      };
      world.vms.set(o.boxDir, vm);
      return clientFor(o.boxDir, vm);
    },
    probeHelper: probe,
    cloneFile: async (_src, dst) => {
      await writeFile(dst, 'disk');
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
        return { exitCode: 0, stdout: hit ? hit[1] : '', stderr: '' };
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
