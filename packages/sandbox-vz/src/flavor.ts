/**
 * What differs between the guest kinds that share the vz `CloudBackend`: the provider name, the
 * base a box clones, the per-box seed and the display. `vz` boots Ubuntu with a cloud-init
 * NoCloud seed and no screen; `vz-omarchy` boots an Omarchy base whose seed unit reads a plain
 * file seed, with a virtio-gpu screen for Hyprland. Everything else (comms, lifecycle, the
 * workspace) is the backend's.
 */
import { join } from 'node:path';
import { pullPublishedVzBase, vzBaseBuildContext } from './base-pull.js';
import {
  currentBase,
  readPreparedState,
  writePreparedState,
  type PreparedVzBase,
} from './prepared-state.js';
import { boxUserData, metaData, networkConfig } from './seed.js';
import type { VzDeps } from './transport.js';
import type { HelperFlavor } from './paths.js';
import type { VmDisk, VmDisplay } from './vm-config.js';

export interface VzSeedRequest {
  boxDir: string;
  sandboxId: string;
  /** Fresh per box, with the MAC and machine identifier the helper mints (plan §3.1). */
  instanceId: string;
  /** The guest's DHCP host name (the sandbox id): the address lookup matches on it. */
  hostname: string;
  boxName: string;
  publicKey: string;
  boxEnv: Record<string, string>;
  deps: VzDeps;
}

export interface VzFetchBaseRequest {
  home: string;
  /** Non-empty registry repo (`box.imageRegistry`). */
  registry: string;
  log: (line: string) => void;
}

export interface VzFlavor {
  /** Provider and backend name; also picks the helper bundle (its Dock icon). */
  name: HelperFlavor;
  /** Sandbox ids are `<idPrefix><hex>` (`vz-`, `vzo-`); the prefix keeps each kind's boxes apart in one dir. */
  idPrefix: string;
  /** APFS checkpoints (`checkpoint create`, `--snapshot`). */
  checkpoints: boolean;
  /** The guest grows its root filesystem to a bigger disk at boot (cloud-init growpart). */
  growsDisk: boolean;
  /** Config keys named in messages. */
  imageKey: string;
  checkpointKey: string;
  /** What to run when there is no base, for the error a create without one gets. */
  prepareHint: string;
  /** The current base under `home`, when its disk is still there. */
  currentBase(home: string): PreparedVzBase | null;
  /**
   * Pull the published base for the current fingerprint and record it (plan Phase 9), for a
   * create that finds none. Null when the registry has none. Absent for guest kinds whose bases
   * are only ever baked on the Mac (vz-omarchy, vz-macos).
   */
  fetchBase?(req: VzFetchBaseRequest): Promise<PreparedVzBase | null>;
  /** Write the box's seed into its dir; returns the disks to attach after the boot disk. */
  writeSeed(req: VzSeedRequest): Promise<VmDisk[]>;
  /** A screen for the guest (absent: headless). */
  display?: VmDisplay;
  /**
   * Run as the box user after every boot and restore, once SSH answers. Best-effort and
   * idempotent: a failure is logged, never fatal.
   */
  bootCommand?: string;
}

export const ubuntuFlavor: VzFlavor = {
  name: 'vz',
  idPrefix: 'vz-',
  checkpoints: true,
  growsDisk: true,
  imageKey: 'box.imageVz',
  checkpointKey: 'box.defaultCheckpointVz',
  prepareHint:
    'Run `agentbox prepare --provider vz` first (it builds the agentbox-vz helper and bakes an ' +
    'Ubuntu base, about 5-10 minutes).',
  currentBase: (home) => currentBase(readPreparedState(home)),
  async fetchBase({ home, registry, log }) {
    const { fingerprint } = await vzBaseBuildContext('vz');
    return pullPublishedVzBase({
      provider: 'vz',
      fingerprint,
      registry,
      home,
      record: (base) => writePreparedState({ schema: 1, base }, home),
      current: () => currentBase(readPreparedState(home)),
      log,
    });
  },
  async writeSeed(req) {
    await req.deps.writeSeedIso(join(req.boxDir, 'seed.iso'), {
      metaData: metaData({ instanceId: req.instanceId, hostname: req.hostname }),
      userData: boxUserData({ pubkey: req.publicKey, boxName: req.boxName, boxEnv: req.boxEnv }),
      networkConfig: networkConfig(),
    });
    return [{ path: 'seed.iso', readOnly: true }];
  },
};
