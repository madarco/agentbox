import { readFile, rename, writeFile } from 'node:fs/promises';
import { helperPaths } from './paths.js';

/** `<boxDir>/vm.json`, read by the helper at every start. Mirrors native/vz-helper/VMConfig.swift. */
export const VM_CONFIG_VERSION = 1;

/** vsock port the guest reports its IPv4 on (address source 1 in the plan, §5.3). */
export const DEFAULT_IP_REPORT_PORT = 7700;

export interface VmDisk {
  /** Absolute, or relative to the box dir. */
  path: string;
  readOnly?: boolean;
  /** `virtio` (default), `nvme`, or `usb` for installer ISOs. */
  bus?: 'virtio' | 'nvme' | 'usb';
  /** `automatic` (default); Phase 0 measured no difference between modes. */
  cache?: 'automatic' | 'cached' | 'uncached';
  /** `fsync` (default). */
  sync?: 'fsync' | 'full' | 'none';
}

export interface VmShare {
  /** virtiofs tag the guest mounts (`mount -t virtiofs <tag> <dir>`). */
  tag: string;
  path: string;
  readOnly?: boolean;
}

/** `macos` needs a box dir made by `installMacOS` (hardware model, aux storage) and a macOS 27 host. */
export type VmKind = 'linux' | 'macos';

/**
 * macOS only: the admin user VZMacGuestProvisioningOptions creates at the first start, with
 * auto-login and Remote Login on. The helper applies it once, then writes `<boxDir>/provisioned`.
 */
export interface VmProvision {
  /** Must differ from the host user's name: provisioning fails when they match. */
  username: string;
  fullName?: string;
  /** A 0600 file holding the password, absolute or relative to the box dir. */
  passwordFile: string;
}

/**
 * The guest display. macOS: always present, default 1920x1200 at 80 ppi. Linux: absent means
 * headless; set it to give the guest a virtio-gpu display (plus a USB keyboard and pointer) that
 * `HelperClient.show` can open a window on. It is part of the device set a save file records, so
 * change it only on a cold boot.
 */
export interface VmDisplay {
  widthPixels: number;
  heightPixels: number;
  /** macOS only. */
  pixelsPerInch?: number;
}

export interface VmConfig {
  version: typeof VM_CONFIG_VERSION;
  kind: VmKind;
  cpus: number;
  memoryMiB: number;
  /** Boot disk first; a NoCloud seed ISO is usually the second, read-only. */
  disks: VmDisk[];
  shares?: VmShare[];
  /**
   * The guest's DHCP host name. Must be unique per box: the lease lookup matches on it. A macOS
   * clone keeps its base's LocalHostName until the box sets its own, so leave this unset for a
   * macOS box until then and let the MAC lease match.
   */
  hostname?: string;
  ipReportPort?: number;
  /** Serial console to console.log plus the console.in input pipe. Default true for linux, false for macos. */
  console?: boolean;
  provision?: VmProvision;
  display?: VmDisplay;
  /**
   * A SPICE agent port with clipboard sharing (text), answered by the guest's spice-vdagent. Part
   * of the device set a save file records, so it is fixed at create.
   */
  clipboard?: boolean;
}

/**
 * Write vm.json atomically, 0600. The helper reads it once at start, so a change takes effect
 * on the next start (and a restore needs the same devices it was saved with).
 */
export async function writeVmConfig(boxDir: string, config: VmConfig): Promise<void> {
  const { config: path } = helperPaths(boxDir);
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

/** The box's vm.json, or null when it is missing or unreadable. */
export async function readVmConfig(boxDir: string): Promise<VmConfig | null> {
  try {
    return JSON.parse(await readFile(helperPaths(boxDir).config, 'utf8')) as VmConfig;
  } catch {
    return null;
  }
}
