/**
 * Boot a throwaway box from a freshly baked base before keeping it.
 *
 * A bake once produced a base whose boxes all got an address but never opened
 * ssh (their boot stopped at cloud-init-local), and a re-bake of the same inputs
 * was fine. Nothing in the bake itself shows it, so the base is proven the way a
 * box uses it: a clone, a box seed with a new instance-id and key, a cold boot,
 * ssh as `vscode`. A failure fails the bake instead of every later create.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { SshTargetArgs } from '@agentbox/sandbox-core';
import { readHelperLogTail, type HelperClient } from './helper-client.js';
import { BASE_DISK } from './prepared-state.js';
import { boxUserData, metaData, networkConfig } from './seed.js';
import type { VzDeps } from './transport.js';
import { writeVmConfig } from './vm-config.js';

const CHECK_IP_WAIT_MS = 120_000;
/** A box's own create waits 180 s; the check allows the same. */
const CHECK_SSH_WAIT_MS = 180_000;

export interface CheckBaseBootsOptions {
  deps: VzDeps;
  /** The helper binary that runs the check VM. */
  binary: string;
  /** The baked disk; cloned, never booted itself. */
  disk: string;
  /** Scratch dir for the check VM, removed by the caller. */
  dir: string;
  stamp: string;
  progress: (step: string) => void;
}

export async function checkBaseBoots(o: CheckBaseBootsOptions): Promise<void> {
  const { deps } = o;
  await mkdir(o.dir, { recursive: true, mode: 0o700 });
  await deps.cloneFile(o.disk, join(o.dir, BASE_DISK));
  const key = await deps.mintKey(join(o.dir, 'ssh'), `agentbox-vz-check-${o.stamp}`);
  const hostname = `vzcheck-${o.stamp}`.slice(0, 63);
  await deps.writeSeedIso(join(o.dir, 'seed.iso'), {
    metaData: metaData({ instanceId: `check-${o.stamp}`, hostname }),
    userData: boxUserData({ pubkey: key.publicKey, boxName: hostname }),
    networkConfig: networkConfig(),
  });
  await writeVmConfig(o.dir, {
    version: 1,
    kind: 'linux',
    cpus: 2,
    memoryMiB: 2048,
    disks: [{ path: BASE_DISK }, { path: 'seed.iso', readOnly: true }],
    hostname,
    console: true,
  });

  o.progress('booting a box from the new base to check it answers ssh');
  const started = Date.now();
  let client: HelperClient | null = null;
  try {
    client = await deps.spawnHelper({ binary: o.binary, boxDir: o.dir, cold: true });
    const { ip } = await client.ip(CHECK_IP_WAIT_MS);
    if (!ip) {
      throw new Error(
        `vz: a box booted from the new base got no address within ${String(CHECK_IP_WAIT_MS / 1000)} s; ` +
          're-run `agentbox prepare --provider vz --force`\n' +
          (await readHelperLogTail(o.dir, 15)),
      );
    }
    const target: SshTargetArgs = {
      host: ip,
      user: 'vscode',
      identity: key.privatePath,
      knownHosts: join(o.dir, 'ssh', 'known_hosts'),
    };
    if (!(await deps.ssh.waitReady(target, CHECK_SSH_WAIT_MS))) {
      throw new Error(
        `vz: a box booted from the new base (${ip}) did not answer ssh within ` +
          `${String(CHECK_SSH_WAIT_MS / 1000)} s, so the base was not kept; ` +
          're-run `agentbox prepare --provider vz --force`\n' +
          (await readHelperLogTail(o.dir, 15)),
      );
    }
    o.progress(
      `the check box answered ssh after ${String(Math.round((Date.now() - started) / 1000))} s`,
    );
  } finally {
    await client?.stop({ force: true }).catch(() => undefined);
  }
}
