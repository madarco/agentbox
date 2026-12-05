import { rename, writeFile } from 'node:fs/promises';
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

export interface VmConfig {
  version: typeof VM_CONFIG_VERSION;
  kind: 'linux';
  cpus: number;
  memoryMiB: number;
  /** Boot disk first; a NoCloud seed ISO is usually the second, read-only. */
  disks: VmDisk[];
  shares?: VmShare[];
  /** The guest's DHCP host name. Must be unique per box: the lease lookup matches on it. */
  hostname?: string;
  ipReportPort?: number;
  /** Serial console to console.log plus the console.in input pipe. Default true. */
  console?: boolean;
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
