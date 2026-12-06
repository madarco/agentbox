import { join } from 'node:path';
import type { VzFlavor } from '../flavor.js';
import type { VmDisplay } from '../vm-config.js';
import { BOX_SEED_LABEL, boxSeedFiles, writeLabelledIso, type WriteIso } from './seed.js';
import { currentOmarchyBase, OMARCHY_PROVIDER, readOmarchyPreparedState } from './state.js';

/** Hyprland's mode on virtio-gpu in Phase 0 (plan §3.5). */
export const OMARCHY_DISPLAY: VmDisplay = { widthPixels: 1920, heightPixels: 1080 };

/**
 * Omarchy 4.6's own shell locks the session after 5 idle minutes (its idle service, not
 * hypridle, whose config the bake already empties), and the lock asks for the box user's
 * password, which nobody knows: the screen is then unusable over VNC and in the window [T].
 * Omarchy's own "stay awake" toggle turns the idle lock and screensaver off; it is a state file,
 * so setting it on every boot also covers boxes from bases baked before this.
 */
export const OMARCHY_STAY_AWAKE =
  'mkdir -p "$HOME/.local/state/omarchy/indicators" && touch "$HOME/.local/state/omarchy/indicators/stay-awake"';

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
    bootCommand: OMARCHY_STAY_AWAKE,
  };
}
