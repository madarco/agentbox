import { join } from 'node:path';
import type { VzFlavor } from '../flavor.js';
import type { VmDisplay } from '../vm-config.js';
import { BOX_SEED_LABEL, boxSeedFiles, writeLabelledIso, type WriteIso } from './seed.js';
import { currentOmarchyBase, OMARCHY_PROVIDER, readOmarchyPreparedState } from './state.js';

/** Hyprland's mode on virtio-gpu in Phase 0 (plan §3.5). */
export const OMARCHY_DISPLAY: VmDisplay = { widthPixels: 1920, heightPixels: 1080 };

export interface OmarchyFlavorOptions {
  /** Seed ISO writer; tests pass a fake so they need no hdiutil. */
  writeIso?: WriteIso;
}

/** `vz-omarchy`: an Omarchy base, a plain-file seed for agentbox-seed.service, a screen. */
export function omarchyFlavor(opts: OmarchyFlavorOptions = {}): VzFlavor {
  const writeIso = opts.writeIso ?? writeLabelledIso;
  return {
    name: OMARCHY_PROVIDER,
    idPrefix: 'vzo-',
    // No cloud-init to grow the LUKS root, and no checkpoint support tested yet.
    checkpoints: false,
    growsDisk: false,
    imageKey: 'box.imageVzOmarchy',
    checkpointKey: 'box.defaultCheckpointVzOmarchy',
    prepareHint:
      'Run `agentbox prepare --provider vz-omarchy` first (it installs Omarchy from its pinned ' +
      'aarch64 ISO and bakes a base: a few minutes, plus a 6 GB download the first time).',
    currentBase: (home) => currentOmarchyBase(readOmarchyPreparedState(home)),
    async writeSeed(req) {
      await writeIso(
        join(req.boxDir, 'seed.iso'),
        BOX_SEED_LABEL,
        boxSeedFiles({
          instanceId: req.instanceId,
          hostname: req.hostname,
          boxName: req.boxName,
          pubkey: req.publicKey,
          boxEnv: req.boxEnv,
        }),
      );
      return [{ path: 'seed.iso', readOnly: true }];
    },
    display: OMARCHY_DISPLAY,
  };
}
