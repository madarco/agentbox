/**
 * `agentbox top` for a vz box: what this Mac can measure about it without entering the guest.
 * Memory as the hub payload counts it (`memory.ts`), CPU of the VM's XPC service process, and the
 * box disk's allocated blocks. Anything else stays null and renders as a dash.
 */
import { isAbsolute, join } from 'node:path';
import { execa } from 'execa';
import type { BoxResourceStats } from '@agentbox/core';
import { probeHelper } from './helper-client.js';
import { countedMemoryMiB } from './memory.js';
import { vzBoxDir } from './paths.js';
import { allocatedBytes } from './usage.js';
import { readVmConfig } from './vm-config.js';

const MIB = 1024 ** 2;
const DEFAULT_TIMEOUT_MS = 1_500;

export interface VzStatsOptions {
  /** HOME whose `~/.agentbox/vz` holds the box (tests and scratch runs). */
  home?: string;
  timeoutMs?: number;
  /** `%cpu` of a pid as `ps` reports it, or null. Injectable for tests. */
  cpuOf?: (pid: number) => Promise<number | null>;
}

/**
 * `ps -o %cpu`: the process's recent CPU as macOS averages it, 100 = one core, like docker's
 * CPU% (which can also exceed 100 on several cores).
 */
async function psCpu(pid: number): Promise<number | null> {
  const r = await execa('ps', ['-o', '%cpu=', '-p', String(pid)], { reject: false });
  const v = Number.parseFloat(String(r.stdout).trim());
  return r.exitCode === 0 && Number.isFinite(v) ? v : null;
}

function empty(source: string): BoxResourceStats {
  return {
    source,
    live: false,
    cpuPercent: null,
    memUsedBytes: null,
    memLimitBytes: null,
    memPercent: null,
    pids: null,
    diskUsedBytes: null,
    snapshotDiskBytes: null,
    checkpointVolumeBytes: null,
    netRxBytes: null,
    netTxBytes: null,
    blockReadBytes: null,
    blockWriteBytes: null,
    limits: { memoryBytes: null, cpus: null, pidsLimit: null, disk: null },
    warnings: [],
  };
}

/**
 * One vz box's row. Disk and limits come from the box dir and need no running VM; memory and CPU
 * need its helper, and stay null when it does not answer in time. Never throws.
 */
export async function vzBoxStats(
  sandboxId: string,
  source: string,
  opts: VzStatsOptions = {},
): Promise<BoxResourceStats> {
  const out = empty(source);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(sandboxId)) return out;
  const dir = vzBoxDir(sandboxId, opts.home);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cfg = await readVmConfig(dir);
  if (cfg) {
    out.limits.cpus = cfg.cpus;
    out.limits.memoryBytes = cfg.memoryMiB * MIB;
    out.memLimitBytes = out.limits.memoryBytes;
    const boot = cfg.disks.find((d) => !d.readOnly);
    if (boot) {
      const path = isAbsolute(boot.path) ? boot.path : join(dir, boot.path);
      // Blocks, not the apparent size: the disk is sparse and a clone of its base.
      out.diskUsedBytes = (await allocatedBytes(path)) || null;
    }
  }
  try {
    const p = await probeHelper(dir, { timeoutMs });
    if (p.status !== 'running') {
      if (p.status === 'unresponsive') out.warnings.push('vz helper did not answer');
      return out;
    }
    const m = await p.client.memory(timeoutMs);
    out.live = p.state.phase === 'running';
    out.limits.cpus = p.state.cpus ?? out.limits.cpus;
    out.limits.memoryBytes = m.configuredMiB * MIB;
    out.memLimitBytes = out.limits.memoryBytes;
    const used = countedMemoryMiB(m, p.state.bootedFrom);
    if (used !== null) {
      out.memUsedBytes = used * MIB;
      out.memPercent = (used / m.configuredMiB) * 100;
    }
    if (m.vmPid !== undefined) out.cpuPercent = await (opts.cpuOf ?? psCpu)(m.vmPid);
    if (p.state.phase === 'paused') out.warnings.push('paused: the VM keeps its memory');
  } catch {
    out.warnings.push('vz helper gave no memory reading');
  }
  return out;
}
