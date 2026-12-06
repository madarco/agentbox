/**
 * `agentbox doctor` probes for the vz provider: the host it needs (macOS on Apple silicon, the
 * Command Line Tools that build the helper, free disk for bases and boxes) and the base.
 */
import { homedir } from 'node:os';
import { statfs } from 'node:fs/promises';
import { execa } from 'execa';
import { errSummary, type CheckResult, type CredStatusSummary } from '@agentbox/sandbox-core';
import { portlessDoctorCheck } from '@agentbox/sandbox-cloud';
import { currentBase, readPreparedState } from './prepared-state.js';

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

async function guarded(label: string, probe: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await probe();
  } catch (err) {
    return { label, status: 'warn', detail: errSummary(err) };
  }
}

export async function doctorChecks(): Promise<CheckResult[]> {
  const host = hostCheck();
  if (host.status !== 'ok') return [host];
  return [
    host,
    await guarded('command line tools', toolsCheck),
    await guarded('free disk', diskCheck),
    baseCheck(),
    // Host Portless mints the <box>.localhost alias for the SSH-forwarded port.
    await portlessDoctorCheck(),
  ];
}
