/**
 * `agentbox prepare --provider vz`: bake the base disk every vz box clones.
 *
 * Hetzner's bake run locally (plan §5): Ubuntu's arm64 cloud image, converted to raw once, is
 * cloned into a builder VM seeded like hetzner's prepare cloud-init (root logs in with a bake
 * key; `users:` lists only root so install-box.sh can give UID 1000 to `vscode`). The runtime
 * assets go over scp, install-box.sh runs as root, then the guest is generalised (cloud-init
 * state, machine id and the bake key removed, so every box boots as a new instance), synced and
 * powered off. A throwaway box then boots from a clone of the disk and must answer ssh
 * (`checkBaseBoots`) before the disk moves to `~/.agentbox/vz/bases/vz/<fingerprint>/disk.raw`.
 *
 * The base is agentless and carries none of the host's agent config: the agent installs at
 * create, and the host config is seeded per box (`seedsAgentStaticAtCreate`).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, stat, truncate } from 'node:fs/promises';
import { cpus as hostCpus } from 'node:os';
import { join, resolve } from 'node:path';
import type { BakeCleanupResult, BakeResource, BakeResourceEvent, Provider } from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import {
  bakedByStamp,
  computeContextManifest,
  readCliStamp,
  type SshTargetArgs,
} from '@agentbox/sandbox-core';
import { findStagedCliRuntimeRoot, resolveRuntimeAssets } from '@agentbox/sandbox-hetzner';
import { checkBaseBoots } from './base-check.js';
import { pullPublishedVzBase, vzPullRegistry } from './base-pull.js';
import { HelperError, readHelperLogTail } from './helper-client.js';
import { vzBakesDir, vzBaseDir, vzHome } from './paths.js';
import {
  BASE_DISK,
  currentBase,
  preparedStatePath,
  readPreparedState,
  writePreparedState,
  type PreparedVzBase,
} from './prepared-state.js';
import { builderUserData, metaData, networkConfig } from './seed.js';
import { defaultVzDeps, type VzDeps } from './transport.js';
import { ensureUbuntuRaw } from './ubuntu-image.js';
import { writeVmConfig } from './vm-config.js';

const BAKE_DISK_GB = 32;
const BAKE_MEMORY_GB = 8;
const IP_WAIT_MS = 120_000;
const SSH_WAIT_MS = 5 * 60_000;
const INSTALL_TIMEOUT_MS = 30 * 60_000;
/** Bake ledger kind: a bake dir, holding the builder VM's disk and helper. */
const BAKE_DIR_KIND = 'vm';

export interface PrepareVzOptions {
  name?: string;
  force?: boolean;
  agents?: string[];
  cliRuntimeRoot?: string;
  repoRoot?: string;
  onLog?: (line: string) => void;
  onResource?: (event: BakeResourceEvent) => void;
  deps?: VzDeps;
  /** The machine stamped as the baker; null stamps none. Default: this machine. */
  machineId?: string | null;
  /** Ubuntu image mirror override (tests). */
  imageBaseUrl?: string;
  /** Try the published base before baking (default true; `--build` sets false). */
  allowPull?: boolean;
  /** Registry repo the published base is pulled from (`box.imageRegistry`); empty bakes locally. */
  registry?: string;
  /** fetch for the registry pull (tests). */
  fetchImpl?: typeof fetch;
}

export interface PrepareVzResult {
  snapshotName: string;
  dir: string;
  /** False when the current base already matched, or was pulled, and nothing was baked. */
  baked: boolean;
  /** The published artifact the base came from, when it was pulled. */
  pulledFrom?: string;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function bakeCpus(): number {
  return Math.max(2, Math.min(8, Math.floor(hostCpus().length / 2)));
}

export async function prepareVz(opts: PrepareVzOptions = {}): Promise<PrepareVzResult> {
  const deps = opts.deps ?? defaultVzDeps();
  const home = deps.home();
  const log = opts.onLog ?? (() => {});
  const progress = (step: string) => log(`prepare-vz: ${step}`);
  const started = Date.now();

  if ((opts.agents ?? []).length > 0) {
    throw new UserFacingError(
      'vz bakes only the agentless base: the agent installs into each box at create. ' +
        'Run `agentbox prepare --provider vz` without --agents.',
    );
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new UserFacingError('the vz provider needs macOS on Apple silicon');
  }

  const assets = resolveRuntimeAssets({
    cliRuntimeRoot: opts.cliRuntimeRoot ?? findStagedCliRuntimeRoot(),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
  });
  const manifest = await computeContextManifest(
    assets.map((a) => ({ rel: a.name, abs: a.localPath })),
  );
  const fp = manifest.contextSha256;
  const description = opts.name ?? `agentbox-base-vz-${fp.slice(0, 12)}`;

  const existing = currentBase(readPreparedState(home));
  if (!opts.force && existing && existing.contextSha256 === fp) {
    progress(
      `base ${existing.description} already matches the build context (${fp.slice(0, 12)}); ` +
        'skipping the bake (pass --force to rebuild)',
    );
    return { snapshotName: existing.description, dir: existing.dir, baked: false };
  }
  if (existing) {
    progress(
      existing.contextSha256 === fp
        ? 'rebuilding the base (--force)'
        : `build context changed (was ${existing.contextSha256.slice(0, 12)}, now ${fp.slice(0, 12)}); rebuilding the base`,
    );
  }

  // The helper first: a missing Command Line Tools install fails here, before the download.
  progress('building the agentbox-vz helper (cached after the first build)');
  const binary = await deps.helperBinary('vz', log);

  // The published base for this fingerprint first, as docker pulls its box image before building.
  const registry = vzPullRegistry(opts);
  if (!registry) {
    progress(
      opts.allowPull === false
        ? 'baking locally (--build)'
        : 'box.imageRegistry is empty: baking locally',
    );
  } else {
    try {
      const pulled = await pullPublishedVzBase({
        provider: 'vz',
        fingerprint: fp,
        registry,
        home,
        ...(opts.name ? { description: opts.name } : {}),
        record: (base) => writePreparedState({ schema: 1, base }, home),
        existing,
        current: () => currentBase(readPreparedState(home)),
        log: progress,
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      if (pulled) {
        progress(`base ${pulled.description} ready (${pulled.dir})`);
        return {
          snapshotName: pulled.description,
          dir: pulled.dir,
          baked: false,
          ...(pulled.pulledFrom ? { pulledFrom: pulled.pulledFrom } : {}),
        };
      }
    } catch (err) {
      progress(
        `pulling the published base failed (${(err as Error).message}); baking locally instead`,
      );
    }
  }

  progress('fetching the Ubuntu 24.04 arm64 cloud image');
  const ubuntu = await ensureUbuntuRaw({
    home,
    log: (l) => log(`prepare-vz: ${l}`),
    ...(opts.imageBaseUrl ? { baseUrl: opts.imageBaseUrl } : {}),
  });

  const stamp = `${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
  const bakeDir = join(vzBakesDir(home), stamp);
  const resource: BakeResource = { kind: BAKE_DIR_KIND, id: bakeDir };
  await mkdir(vzBakesDir(home), { recursive: true, mode: 0o700 });
  await mkdir(bakeDir, { mode: 0o700 });
  opts.onResource?.({ type: 'created', resource });

  try {
    const disk = join(bakeDir, BASE_DISK);
    await deps.cloneFile(ubuntu.path, disk);
    await truncate(disk, BAKE_DISK_GB * 1024 ** 3);

    const key = await deps.mintKey(join(bakeDir, 'ssh'), `agentbox-vz-bake-${stamp}`);
    const hostname = `vzbake-${stamp}`.slice(0, 63);
    await deps.writeSeedIso(join(bakeDir, 'seed.iso'), {
      metaData: metaData({ instanceId: `bake-${stamp}`, hostname }),
      userData: builderUserData(key.publicKey),
      networkConfig: networkConfig(),
    });
    const cpus = bakeCpus();
    await writeVmConfig(bakeDir, {
      version: 1,
      kind: 'linux',
      cpus,
      memoryMiB: BAKE_MEMORY_GB * 1024,
      disks: [{ path: BASE_DISK }, { path: 'seed.iso', readOnly: true }],
      hostname,
      console: true,
    });

    progress(`booting the builder VM (${String(cpus)} vCPU / ${String(BAKE_MEMORY_GB)} GB)`);
    const client = await deps.spawnHelper({ binary, boxDir: bakeDir, cold: true });
    const ipRes = await client.ip(IP_WAIT_MS);
    if (!ipRes.ip) {
      throw new Error(
        `vz: the builder VM got no address within ${String(IP_WAIT_MS / 1000)} s\n` +
          (await readHelperLogTail(bakeDir, 15)),
      );
    }
    const target: SshTargetArgs = {
      host: ipRes.ip,
      user: 'root',
      identity: key.privatePath,
      knownHosts: join(bakeDir, 'ssh', 'known_hosts'),
    };
    progress(`waiting for ssh on ${ipRes.ip}`);
    if (!(await deps.ssh.waitReady(target, SSH_WAIT_MS))) {
      throw new Error(`vz: ssh on the builder VM (${ipRes.ip}) did not come up`);
    }

    // Sequentially, as on hetzner: a burst of fresh connections trips sshd's MaxStartups.
    progress(`ssh up; copying ${String(assets.length)} runtime assets`);
    for (const asset of assets) {
      const remote = `/tmp/${asset.remoteBasename}`;
      await deps.ssh.upload(target, asset.localPath, remote);
      if (asset.remoteMode !== undefined) {
        await deps.ssh.exec(target, `chmod ${asset.remoteMode.toString(8)} ${shellQuote(remote)}`);
      }
    }

    progress('running install-box.sh in the builder VM (about 5-10 min)');
    const install = await deps.ssh.exec(
      target,
      'mkdir -p /var/log/agentbox && set -o pipefail && bash -x /tmp/agentbox-install.sh 2>&1 | tee /var/log/agentbox/install.log',
      { timeoutMs: INSTALL_TIMEOUT_MS, onLine: (line) => log(`[install] ${line}`) },
    );
    if (install.exitCode !== 0) {
      throw new Error(
        install.exitCode === 71
          ? "vz: Claude Code's native installer could not be reached after its retries (a " +
              'transient CDN refusal). Wait a moment and re-run `agentbox prepare --provider vz --force`.'
          : `vz: install-box.sh failed in the builder VM (exit ${String(install.exitCode)}); ` +
              `the trace is in ${bakeDir} until the next bake cleanup.\n${install.stderr.slice(-500)}`,
      );
    }
    progress('install script complete; generalising the guest');

    // Each box then boots as a new cloud-init instance: fresh host keys, machine id and DHCP
    // identity, its own user-data. The guest must sync before power-off: the disk is the
    // artifact. The bake key stays until the power-off command below, which needs a login.
    const generalise = await deps.ssh.exec(
      target,
      [
        'cloud-init clean --logs --machine-id',
        'rm -f /etc/netplan/50-cloud-init.yaml',
        'rm -rf /var/lib/cloud/instances /var/lib/cloud/instance',
        'journalctl --rotate >/dev/null 2>&1; journalctl --vacuum-time=1s >/dev/null 2>&1',
        'fstrim -av >/dev/null 2>&1 || true',
        'sync',
      ].join(' && '),
      { timeoutMs: 180_000 },
    );
    if (generalise.exitCode !== 0) {
      throw new Error(
        `vz: generalising the builder VM failed (exit ${String(generalise.exitCode)}): ${generalise.stderr.slice(-300)}`,
      );
    }

    // One session removes the bake key and powers off, so the base holds no login. Removing the
    // key in the step above made this a new connection that could not log in, and the builder
    // waited 60 s for VZ's stop request instead.
    progress('powering the builder VM off');
    const poweroffStarted = Date.now();
    const stopped = await client.stop({
      guestShutdown: () =>
        deps.ssh.exec(target, 'rm -f /root/.ssh/authorized_keys && sync && poweroff', {
          timeoutMs: 15_000,
        }),
      guestShutdownTimeoutMs: 60_000,
    });
    if (stopped.how === 'force') {
      throw new Error('vz: the builder VM did not shut down cleanly; refusing to keep its disk');
    }
    if (stopped.how !== 'guest') {
      // Clean, but not through the command above, so the bake key may still be on the disk.
      throw new Error(
        `vz: the builder VM did not power off over ssh (stopped by ${stopped.how}); refusing to keep a disk that may still hold the bake key`,
      );
    }
    progress(
      `builder VM off (${stopped.how}) after ${String(Math.round((Date.now() - poweroffStarted) / 1000))} s`,
    );

    await checkBaseBoots({
      deps,
      binary,
      disk,
      dir: join(bakeDir, 'check'),
      stamp,
      progress,
    });

    const baseDir = vzBaseDir('vz', fp.slice(0, 16), home);
    const aside = existsSync(baseDir) ? `${baseDir}.old-${stamp}` : null;
    await mkdir(resolve(baseDir, '..'), { recursive: true, mode: 0o700 });
    if (aside) await rename(baseDir, aside);
    await mkdir(baseDir, { mode: 0o700 });
    await rename(disk, join(baseDir, BASE_DISK));
    const diskBytes = (await stat(join(baseDir, BASE_DISK))).size;

    const cli = readCliStamp();
    const base: PreparedVzBase = {
      ...(opts.machineId !== undefined ? bakedByStamp(opts.machineId) : bakedByStamp()),
      description,
      dir: baseDir,
      contextSha256: fp,
      files: manifest.files,
      createdAt: new Date().toISOString(),
      imageSha256: ubuntu.sha256,
      diskBytes,
      cliVersion: cli.cliVersion,
      cliCommit: cli.cliCommit,
    };
    writePreparedState({ schema: 1, base }, home);
    progress(`wrote ${preparedStatePath(home)}`);

    // Boxes are independent clones, so the superseded base can go as soon as the record moved.
    if (aside) await rm(aside, { recursive: true, force: true });
    if (
      existing &&
      resolve(existing.dir) !== resolve(baseDir) &&
      isUnderVzHome(existing.dir, home)
    ) {
      await rm(existing.dir, { recursive: true, force: true });
      progress(`removed the superseded base ${existing.description}`);
    }

    await rm(bakeDir, { recursive: true, force: true });
    opts.onResource?.({ type: 'released', resource });
    progress(
      `base ${description} ready in ${String(Math.round((Date.now() - started) / 1000))} s (${baseDir})`,
    );
    return { snapshotName: description, dir: baseDir, baked: true };
  } catch (err) {
    progress('bake failed; removing the builder VM');
    const res = await cleanupVzBakeResources([resource], { deps, onLog: log });
    if (res.deleted.length > 0) opts.onResource?.({ type: 'released', resource });
    throw err;
  }
}

function isUnderVzHome(dir: string, home: string): boolean {
  return resolve(dir).startsWith(`${resolve(vzHome(home))}/`);
}

export const prepareVzProvider: NonNullable<Provider['prepare']> = async (req) => {
  const r = await prepareVz({
    ...(req.name ? { name: req.name } : {}),
    ...(req.force ? { force: req.force } : {}),
    ...(req.agents ? { agents: req.agents } : {}),
    ...(req.onLog ? { onLog: req.onLog } : {}),
    ...(req.onResource ? { onResource: req.onResource } : {}),
    ...(req.allowPull !== undefined ? { allowPull: req.allowPull } : {}),
    ...(req.registry !== undefined ? { registry: req.registry } : {}),
  });
  return { snapshotName: r.snapshotName };
};

/**
 * Remove what an interrupted bake left: stop its builder VM and check box (when their helpers
 * still run) and delete its dir. Only dirs under `~/.agentbox/vz/bakes/` are touched.
 */
export async function cleanupVzBakeResources(
  resources: BakeResource[],
  opts: { onLog?: (line: string) => void; deps?: VzDeps } = {},
): Promise<BakeCleanupResult> {
  const deps = opts.deps ?? defaultVzDeps();
  const log = opts.onLog ?? (() => {});
  const bakes = resolve(vzBakesDir(deps.home()));
  const result: BakeCleanupResult = { deleted: [], failed: [] };
  for (const r of resources) {
    try {
      if (r.kind !== BAKE_DIR_KIND) throw new Error(`unknown vz bake resource kind '${r.kind}'`);
      const dir = resolve(r.id);
      if (!dir.startsWith(`${bakes}/`)) throw new Error(`${r.id} is not a vz bake dir`);
      // The builder VM, and the check box booted from its disk (checkBaseBoots).
      for (const vmDir of [dir, join(dir, 'check')]) {
        const p = await deps.probeHelper(vmDir);
        if (p.status === 'running') {
          await p.client.stop({ force: true }).catch((e: unknown) => {
            if (!(e instanceof HelperError)) throw e;
          });
        } else if (p.status === 'unresponsive') {
          try {
            process.kill(p.pid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
      await rm(dir, { recursive: true, force: true });
      log(`prepare-vz: removed bake ${dir}`);
      result.deleted.push(r);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log(`prepare-vz: could not remove bake ${r.id}: ${error}`);
      result.failed.push({ resource: r, error });
    }
  }
  return result;
}

/** `preparedBaseExists` for the provider module: a vz base exists while its disk does. */
export function vzPreparedBaseExists(record: unknown): Promise<boolean | undefined> {
  const dir = (record as { base?: { dir?: unknown } } | null)?.base?.dir;
  if (typeof dir !== 'string') return Promise.resolve(undefined);
  return Promise.resolve(existsSync(join(dir, BASE_DISK)));
}
