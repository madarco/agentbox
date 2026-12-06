/**
 * `agentbox doctor` probes for the vz provider: the host it needs (macOS on Apple silicon, the
 * Command Line Tools that build the helper, free disk for bases and boxes) and the base.
 */
import { homedir } from 'node:os';
import { statfs } from 'node:fs/promises';
import { execa } from 'execa';
import { errSummary, type CheckResult, type CredStatusSummary } from '@agentbox/sandbox-core';
import { listAllCloudCheckpoints, portlessDoctorCheck } from '@agentbox/sandbox-cloud';
import { defaultMemoryReserveBytes } from './backend.js';
import { vzMemoryReport } from './memory.js';
import { currentBase, readPreparedState } from './prepared-state.js';
import {
  natLeaseCount,
  orphanCheckpoints,
  vzColdBoots,
  vzDiskUsage,
  vzFailedExits,
} from './usage.js';

/** A bake needs about 10 GB; each box grows from a clone of the base. */
const MIN_FREE_GB = 20;

export function readCredStatusSummary(): CredStatusSummary {
  return { configured: true, label: 'no login needed' };
}

function hostCheck(): CheckResult {
  const ok = process.platform === 'darwin' && process.arch === 'arm64';
  return ok
    ? { label: 'host', status: 'ok', detail: 'macOS on Apple silicon' }
    : {
        label: 'host',
        status: 'fail',
        detail: `${process.platform}-${process.arch}`,
        hint: 'vz runs only on macOS on Apple silicon',
      };
}

async function toolsCheck(): Promise<CheckResult> {
  const sel = await execa('xcode-select', ['-p'], { reject: false });
  const swiftc = await execa('xcrun', ['--find', 'swiftc'], { reject: false });
  if (sel.exitCode === 0 && swiftc.exitCode === 0) {
    return { label: 'command line tools', status: 'ok', detail: String(sel.stdout).trim() };
  }
  return {
    label: 'command line tools',
    status: 'fail',
    detail: 'swiftc not found',
    hint: '`xcode-select --install` (the agentbox-vz helper is built from source)',
  };
}

async function diskCheck(): Promise<CheckResult> {
  // ~/.agentbox/vz may not exist yet; it lives on the home volume.
  const st = await statfs(homedir());
  const freeGB = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
  const detail = `${freeGB.toFixed(0)} GB free`;
  return freeGB >= MIN_FREE_GB
    ? { label: 'free disk', status: 'ok', detail }
    : {
        label: 'free disk',
        status: 'warn',
        detail,
        hint: `a bake needs about 10 GB and boxes grow from there; keep ${String(MIN_FREE_GB)} GB free`,
      };
}

function baseCheck(): CheckResult {
  const state = readPreparedState();
  const base = currentBase(state);
  if (base) return { label: 'base', status: 'ok', detail: base.description };
  return {
    label: 'base',
    status: 'warn',
    detail: state.base ? `${state.base.description} is recorded but its disk is gone` : 'not baked',
    hint: '`agentbox prepare --provider vz`',
  };
}

function gb(bytes: number): string {
  const v = bytes / 1024 ** 3;
  return `${v >= 10 ? v.toFixed(0) : v.toFixed(1)} GB`;
}

/** What vz holds on disk, and checkpoint dirs no manifest names any more. */
async function usageCheck(home?: string): Promise<CheckResult> {
  const u = await vzDiskUsage(home);
  const referenced = new Set<string>();
  for (const group of await listAllCloudCheckpoints('vz')) {
    for (const item of group.items) referenced.add(item.manifest.snapshotName);
  }
  const orphans = orphanCheckpoints(u.checkpointNames, referenced);
  const parts = [
    `bases ${gb(u.bases.bytes)}`,
    `${String(u.boxes.count)} box${u.boxes.count === 1 ? '' : 'es'} ${gb(u.boxes.bytes)}` +
      (u.saves.count > 0 ? ` (${String(u.saves.count)} saved, ${gb(u.saves.bytes)})` : ''),
    `${String(u.checkpoints.count)} checkpoint${u.checkpoints.count === 1 ? '' : 's'} ${gb(u.checkpoints.bytes)}`,
    ...(u.images.count > 0 ? [`images ${gb(u.images.bytes)}`] : []),
    ...(u.bakes.count > 0 ? [`${String(u.bakes.count)} bake dir(s) ${gb(u.bakes.bytes)}`] : []),
  ];
  const detail = `${parts.join(', ')} (allocated; clones share blocks with their base)`;
  if (orphans.length > 0) {
    return {
      label: 'disk usage',
      status: 'warn',
      detail,
      hint: `no checkpoint refers to ${orphans.join(', ')} under ~/.agentbox/vz/checkpoints; safe to delete`,
    };
  }
  return { label: 'disk usage', status: 'ok', detail };
}

/** Boxes that came back cold after a refused restore, or whose helper last exited on an error. */
async function boxesCheck(home?: string): Promise<CheckResult> {
  const cold = await vzColdBoots(home);
  const failed = await vzFailedExits(home);
  const leases = await natLeaseCount();
  const leaseNote = leases === null ? '' : `; ${String(leases)} of about 250 NAT leases in use`;
  if (cold.length === 0 && failed.length === 0) {
    return { label: 'boxes', status: 'ok', detail: `no failed restores${leaseNote}` };
  }
  const lines = [
    ...cold.map((c) => `${c.sandboxId}: ${c.line.replace(/^\S+ /, '')}`),
    ...failed.map((f) => `${f.sandboxId}: last start failed: ${f.error}`),
  ];
  return {
    label: 'boxes',
    status: 'warn',
    detail: `${lines.join('; ')}${leaseNote}`,
    hint: 'a refused restore (screen locked, macOS updated) cold boots the box: files are kept, processes are not',
  };
}

const MIB = 1024 ** 2;

/** `3.6 / 8 GB`: what a VM holds against its size. */
export function usedOfSize(usedMiB: number, sizeMiB: number): string {
  const g = (mib: number): string => {
    const t = (mib / 1024).toFixed(1);
    return t.endsWith('.0') ? t.slice(0, -2) : t;
  };
  return `${g(usedMiB)} / ${g(sizeMiB)} GB`;
}

/**
 * What the running vz VMs of this Mac hold (all kinds: vz, vz-omarchy, vz-macos, and bake
 * builders), one row for the total against RAM and the admission reserve, one per VM. Admission
 * counts configured sizes, so both totals are shown.
 */
async function memoryChecks(home?: string): Promise<CheckResult[]> {
  const r = await vzMemoryReport({ home, reserveBytes: defaultMemoryReserveBytes });
  if (r.vms.length === 0 && r.unreadable.length === 0) {
    return [{ label: 'memory', status: 'ok', detail: 'no vz VM running' }];
  }
  const used = r.vms.reduce((n, v) => n + v.usedMiB, 0) * MIB;
  const configured = r.vms.reduce((n, v) => n + v.sizeMiB, 0) * MIB;
  const forBoxes = r.hostBytes - r.reserveBytes;
  const count = r.vms.length + r.unreadable.length;
  const total: CheckResult = {
    label: 'memory',
    status: used > forBoxes ? 'warn' : 'ok',
    detail:
      `${String(count)} VM${count === 1 ? ' holds' : 's hold'} ${gb(used)} (${gb(configured)} configured) ` +
      `of ${gb(forBoxes)} for boxes: ${gb(r.hostBytes)} RAM, ${gb(r.reserveBytes)} kept for macOS`,
    ...(used > forBoxes
      ? { hint: 'the Mac is short of memory; `agentbox stop` a box to give its memory back' }
      : {}),
  };
  return [
    total,
    ...r.vms.map(
      (v): CheckResult => ({
        label: `  ${v.name ?? v.id}`,
        status: 'info',
        detail:
          usedOfSize(v.usedMiB, v.sizeMiB) +
          (v.bake ? ' (bake builder)' : '') +
          (v.paused ? ' (paused)' : ''),
      }),
    ),
    ...r.unreadable.map(
      (id): CheckResult => ({
        label: `  ${id}`,
        status: 'info',
        detail: 'no reading (helper busy, or started by an older agentbox)',
      }),
    ),
  ];
}

async function guarded(label: string, probe: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await probe();
  } catch (err) {
    return { label, status: 'warn', detail: errSummary(err) };
  }
}

export async function doctorChecks(opts: { memory?: boolean } = {}): Promise<CheckResult[]> {
  const host = hostCheck();
  if (host.status !== 'ok') return [host];
  return [
    host,
    await guarded('command line tools', toolsCheck),
    await guarded('free disk', diskCheck),
    baseCheck(),
    await guarded('disk usage', () => usageCheck()),
    await guarded('boxes', () => boxesCheck()),
    ...(opts.memory === false
      ? []
      : await memoryChecks().catch((err: unknown): CheckResult[] => [
          { label: 'memory', status: 'warn', detail: errSummary(err) },
        ])),
    // Host Portless mints the <box>.localhost alias for the SSH-forwarded port.
    await portlessDoctorCheck(),
  ];
}
