/**
 * The vz-macos provider: `vz` run with macOS guests. Same package, helper and SSH comms as the
 * Linux provider; its own base, boxes (`vzm-` ids), slot accounting and `doctor` checks.
 */
import { statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { CreateBoxRequest, Provider } from '@agentbox/core';
import { UserFacingError } from '@agentbox/core';
import {
  errSummary,
  resolveAgentSpec,
  type CheckResult,
  type ProviderModule,
} from '@agentbox/sandbox-core';
import { createCloudProvider } from '@agentbox/sandbox-cloud';
import {
  makeVzMacosBackend,
  macosSlotsInUse,
  VZ_MACOS_DEFAULT_CPUS,
  VZ_MACOS_DEFAULT_MEMORY_GB,
  VZ_MACOS_DISK_GB,
} from './macos-backend.js';
import {
  currentMacosBase,
  currentVzMacosBaseFileHashes,
  currentVzMacosBaseFingerprintLive,
  readMacosPreparedState,
  vzMacosPreparedBaseExists,
} from './macos-prepared-state.js';
import { prepareVzMacosProvider } from './macos-prepare.js';
import { assertMacOSGuestHost, hostMacOSVersion, MACOS_SLOT_LIMIT } from './macos.js';
import { cleanupVzBakeResources } from './prepare.js';
import { readCredStatusSummary } from './provider-module.js';

/** The IPSW (about 26 GB, kept for later bakes) plus a base of about 35 GB. */
const MIN_FREE_GB = 70;

export const vzMacosBackend = makeVzMacosBackend();

/**
 * The agents whose install recipe and launch have run in a macOS box (Phase 6): claude's native
 * installer has a darwin-arm64 build, and codex, opencode and pi come from npm with darwin
 * binaries. Any other agent (openclaw, a plugin agent) is refused at create rather than left to
 * fail halfway through an install recipe written for Linux.
 */
export const VZ_MACOS_AGENTS: readonly string[] = ['claude', 'codex', 'opencode', 'pi'];

function canonicalAgent(id: string): string {
  try {
    return resolveAgentSpec(id).id;
  } catch {
    return id;
  }
}

/** Refuse a create for an agent that does not run in a macOS box. */
export function assertVzMacosAgents(req: Pick<CreateBoxRequest, 'agent' | 'agents'>): void {
  const wanted = [...(req.agent ? [req.agent] : []), ...(req.agents ?? [])].map(canonicalAgent);
  const refused = [...new Set(wanted.filter((a) => !VZ_MACOS_AGENTS.includes(a)))];
  if (refused.length === 0) return;
  throw new UserFacingError(
    `vz-macos: ${refused.join(', ')} ${refused.length === 1 ? 'does' : 'do'} not run in a macOS box yet ` +
      `(supported: ${VZ_MACOS_AGENTS.join(', ')}). Use a Linux provider for ${refused.length === 1 ? 'it' : 'them'}, e.g. --provider vz.`,
  );
}

const vzMacosCloudProvider = createCloudProvider(vzMacosBackend, {
  defaultResources: {
    cpu: VZ_MACOS_DEFAULT_CPUS,
    memory: VZ_MACOS_DEFAULT_MEMORY_GB,
    disk: VZ_MACOS_DISK_GB,
  },
  // No nested virtualization in a macOS guest, so no in-box dockerd.
  launchDockerd: false,
});

export const vzMacosProvider: Provider = {
  ...vzMacosCloudProvider,
  create: async (req) => {
    assertVzMacosAgents(req);
    return vzMacosCloudProvider.create(req);
  },
  prepare: prepareVzMacosProvider,
  cleanupBakeResources: (resources, opts) => cleanupVzBakeResources(resources, opts),
  baseFingerprint: () => currentVzMacosBaseFingerprintLive(),
};

function hostCheck(): CheckResult {
  const ok = process.platform === 'darwin' && process.arch === 'arm64';
  return ok
    ? { label: 'host', status: 'ok', detail: 'macOS on Apple silicon' }
    : {
        label: 'host',
        status: 'fail',
        detail: `${process.platform}-${process.arch}`,
        hint: 'vz-macos runs only on macOS on Apple silicon',
      };
}

async function macosVersionCheck(): Promise<CheckResult> {
  const v = await hostMacOSVersion();
  try {
    assertMacOSGuestHost(v);
    return { label: 'macOS version', status: 'ok', detail: v };
  } catch {
    return {
      label: 'macOS version',
      status: 'fail',
      detail: v,
      hint: 'vz-macos needs macOS 27 or later on this Mac: the unattended first boot of a macOS guest uses the macOS 27 guest provisioning API',
    };
  }
}

async function diskCheck(): Promise<CheckResult> {
  const st = await statfs(homedir());
  const freeGB = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
  const detail = `${freeGB.toFixed(0)} GB free`;
  return freeGB >= MIN_FREE_GB
    ? { label: 'free disk', status: 'ok', detail }
    : {
        label: 'free disk',
        status: 'warn',
        detail,
        hint: `a bake keeps the macOS restore image (about 26 GB) and a base of about 35 GB; keep ${String(MIN_FREE_GB)} GB free`,
      };
}

function baseCheck(): CheckResult {
  const state = readMacosPreparedState();
  const base = currentMacosBase(state);
  if (base) {
    const os = base.macosVersion ? ` (macOS ${base.macosVersion} ${base.macosBuild ?? ''})` : '';
    return { label: 'base', status: 'ok', detail: `${base.description}${os}`.trim() };
  }
  return {
    label: 'base',
    status: 'warn',
    detail: state.base
      ? `${state.base.description} is recorded but its files are gone`
      : 'not baked',
    hint: '`agentbox prepare --provider vz-macos`',
  };
}

async function slotsCheck(): Promise<CheckResult> {
  const holders = await macosSlotsInUse();
  const detail = `${String(holders.length)} of ${String(MACOS_SLOT_LIMIT)} macOS slots in use by AgentBox`;
  return holders.length >= MACOS_SLOT_LIMIT
    ? {
        label: 'macOS slots',
        status: 'warn',
        detail,
        hint: 'stop a vz-macos box before starting another',
      }
    : { label: 'macOS slots', status: 'ok', detail };
}

async function guarded(label: string, probe: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await probe();
  } catch (err) {
    return { label, status: 'warn', detail: errSummary(err) };
  }
}

export async function vzMacosDoctorChecks(): Promise<CheckResult[]> {
  const host = hostCheck();
  if (host.status !== 'ok') return [host];
  const version = await guarded('macOS version', macosVersionCheck);
  if (version.status === 'fail') return [host, version];
  return [
    host,
    version,
    await guarded('free disk', diskCheck),
    baseCheck(),
    await guarded('macOS slots', slotsCheck),
  ];
}

/** Uniform surface the CLI and hub provider loaders resolve `vz-macos` through. */
export const vzMacosProviderModule: ProviderModule = {
  provider: vzMacosProvider,
  backend: vzMacosBackend,
  readCredStatus: readCredStatusSummary,
  preparedBaseExists: (record) => vzMacosPreparedBaseExists(record),
  currentBaseFingerprintLive: () => currentVzMacosBaseFingerprintLive(),
  currentBaseFileHashes: () => currentVzMacosBaseFileHashes(),
  doctorChecks: vzMacosDoctorChecks,
};
