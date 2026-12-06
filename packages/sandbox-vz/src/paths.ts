import { homedir } from 'node:os';
import { join } from 'node:path';

/** `~/.agentbox/vz`, under the HOME in use (tests and scratch runs pass their own). */
export function vzHome(home: string = homedir()): string {
  return join(home, '.agentbox', 'vz');
}

/** Where built helpers live, one dir of app bundles per source hash. */
export function vzBinDir(home?: string): string {
  return join(vzHome(home), 'bin');
}

/**
 * The guest kinds a helper bundle is built for. One bundle each, with the same binary, so each
 * kind's window has its own icon (a screen in that guest's color) in the Dock, the app switcher
 * and Dock replacements that only read the bundle's icon.
 */
export const HELPER_FLAVORS = ['vz', 'vz-omarchy', 'vz-macos'] as const;
export type HelperFlavor = (typeof HELPER_FLAVORS)[number];

/** `bin/agentbox-vz-<hash>/`: the bundles built from one set of sources. */
export function helperBuildDir(sourceHash: string, home?: string): string {
  return join(vzBinDir(home), `agentbox-vz-${sourceHash}`);
}

/** The app bundle of one guest kind. */
export function helperBundlePath(sourceHash: string, flavor: HelperFlavor, home?: string): string {
  return join(helperBuildDir(sourceHash, home), `${flavor}.app`);
}

/** The executable inside the bundle: what spawns and `version` checks run. */
export function helperBinaryPath(sourceHash: string, flavor: HelperFlavor, home?: string): string {
  return join(helperBundlePath(sourceHash, flavor, home), 'Contents', 'MacOS', 'agentbox-vz');
}

/** One dir per box: the helper's files, the box disk, and its SSH key under `ssh/`. */
export function vzBoxesDir(home?: string): string {
  return join(vzHome(home), 'boxes');
}

export function vzBoxDir(sandboxId: string, home?: string): string {
  return join(vzBoxesDir(home), sandboxId);
}

/** Baked bases, `bases/<kind>/<fingerprint>/disk.raw`. */
export function vzBaseDir(kind: string, fingerprint: string, home?: string): string {
  return join(vzHome(home), 'bases', kind, fingerprint);
}

/** Downloaded and converted distro images, shared by every bake. */
export function vzImagesDir(home?: string): string {
  return join(vzHome(home), 'images');
}

/** Checkpoints, `checkpoints/<snapshotName>/disk.raw`: APFS clones of a box disk (plan §5.5). */
export function vzCheckpointsDir(home?: string): string {
  return join(vzHome(home), 'checkpoints');
}

export function vzCheckpointDir(snapshotName: string, home?: string): string {
  return join(vzCheckpointsDir(home), snapshotName);
}

/** Per-box record of saves, restores and cold boots, so a box that came back cold says so. */
export const LIFECYCLE_LOG = 'lifecycle.log';

/** Builder VMs of in-flight bakes. */
export function vzBakesDir(home?: string): string {
  return join(vzHome(home), 'bakes');
}

/** The files the helper owns inside a box dir. Names are fixed by native/vz-helper/Support.swift. */
export interface HelperPaths {
  boxDir: string;
  config: string;
  socket: string;
  pid: string;
  log: string;
  exit: string;
  save: string;
  consoleLog: string;
  consoleIn: string;
}

export function helperPaths(boxDir: string): HelperPaths {
  return {
    boxDir,
    config: join(boxDir, 'vm.json'),
    socket: join(boxDir, 'helper.sock'),
    pid: join(boxDir, 'helper.pid'),
    log: join(boxDir, 'helper.log'),
    exit: join(boxDir, 'helper.exit.json'),
    save: join(boxDir, 'state.vzvmsave'),
    consoleLog: join(boxDir, 'console.log'),
    consoleIn: join(boxDir, 'console.in'),
  };
}

/** macOS `sun_path` is 104 bytes including the NUL. */
export const MAX_SOCKET_PATH_BYTES = 103;
