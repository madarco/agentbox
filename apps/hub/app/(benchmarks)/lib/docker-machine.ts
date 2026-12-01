// What a docker box runs on, as one coarse label (docs/bench-lab-plan.md, Phase 4):
// `apple-m3-8c-8g`, `apple-m3-pro-11c-18g`, `x86-8c-16g`: the host's chip family,
// then the docker engine's vCPUs and memory (on a Mac, Docker Desktop's or
// OrbStack's VM; on Linux, the machine itself). It is the size of every docker
// row the hub sends, user data and lab alike, so the site can tell an M3 laptop
// from a cloud VM. The site allowlist matches DOCKER_MACHINE_RE; nothing else
// about the machine (model name, serial, host name) leaves the hub.
//
// And whether this hub is a server or a developer's machine, which decides the
// lab's default matrix: a server runs the cloud cells, a local hub the docker and
// plugin-provider cells (the Mac measures docker, the control box the clouds).
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { arch, cpus, platform } from 'node:os';
import { promisify } from 'node:util';
import type { BenchHost, BenchRuntime } from '@agentbox/usage-view';

const run = promisify(execFile);

/** The contract with the site's allowlist (benchprov). */
export const DOCKER_MACHINE_RE = /^(apple-m[1-9](-pro|-max|-ultra)?|x86|arm)-\d+c-\d+g$/;

export interface DockerEngineInfo {
  /** `docker info` NCPU: the engine's vCPUs. */
  ncpu: number;
  /** `docker info` MemTotal, bytes. */
  memBytes: number;
  /** `docker info` OperatingSystem, e.g. `Docker Desktop`, `OrbStack`, `Ubuntu 24.04 LTS`. */
  os: string;
  /** The whole `docker info` JSON, read only to tell the runtime apart. */
  raw?: Record<string, unknown>;
}

/** What the benchmark rows say about an engine: two enums, nothing identifying. */
export interface EngineClass {
  runtime?: BenchRuntime;
  host?: BenchHost;
}

/** The local engine as the rows carry it: the size label and the engine class. */
export interface MachineInfo extends EngineClass {
  label: string | null;
}

/**
 * The container runtime from `docker info` and `systemd-detect-virt`. Pure.
 * Desktop runtimes name themselves in OperatingSystem or Name; WSL2 shows its
 * kernel; anything else is a native dockerd, on bare metal (`virt` none) or in a
 * VM (any other `virt`). Unknown when nothing decides it.
 */
export function detectRuntime(
  info: Record<string, unknown> | null,
  virt: string | null,
  /** The docker endpoint the CLI talks to (`DOCKER_HOST` or the context's), when known. */
  endpoint: string | null = null,
): BenchRuntime | undefined {
  if (!info) return undefined;
  const str = (k: string): string => (typeof info[k] === 'string' ? (info[k] as string) : '');
  const os = str('OperatingSystem');
  const name = str('Name');
  const kernel = str('KernelVersion');
  if (/docker desktop/i.test(os)) return 'docker-desktop';
  if (/orbstack/i.test(os) || /orbstack/i.test(name)) return 'orbstack';
  if (/rancher/i.test(os) || /rancher-desktop/i.test(name)) return 'rancher-desktop';
  if (/colima/i.test(os) || /colima/i.test(name)) return 'colima';
  // Podman's docker API names itself in the OS or the socket path, not reliably
  // elsewhere; the whole JSON would also match a host merely named "podman-x".
  if (/podman/i.test(os) || /podman/i.test(endpoint ?? '')) return 'podman';
  if (/microsoft|wsl/i.test(kernel)) return 'wsl2';
  const v = virt?.trim();
  if (!v) return undefined;
  return v === 'none' ? 'native' : 'native-vm';
}

/** DMI vendor strings of public clouds (never sent: only `datacenter` is). */
const CLOUD_VENDOR =
  /hetzner|amazon|\bec2\b|google|digitalocean|openstack|linode|akamai|vultr|oracle|alibaba|aliyun|scaleway|ovh|exoscale|upcloud|equinix|\bibm\b|tencent|contabo|ionos|civo|cherry servers|leaseweb/i;
/** Azure VMs carry this chassis asset tag; a desktop Hyper-V VM does not. */
const AZURE_ASSET_TAG = '7783-7084-3265-9085-8269-3286-77';

/**
 * `local` for a desktop runtime or bare metal, `datacenter` for a Linux VM whose
 * DMI vendor is a cloud (or a cloud-only hypervisor). Pure. Unknown when the
 * runtime is.
 */
export function hostClass(
  runtime: BenchRuntime | undefined,
  virt: string | null,
  dmi: string | null,
): BenchHost | undefined {
  if (!runtime) return undefined;
  if (runtime === 'native') return 'local';
  const vm = runtime === 'native-vm' || (runtime === 'podman' && !!virt && virt.trim() !== 'none');
  if (!vm) return 'local';
  if (virt?.trim() === 'amazon') return 'datacenter';
  const d = dmi ?? '';
  if (CLOUD_VENDOR.test(d) || d.includes(AZURE_ASSET_TAG)) return 'datacenter';
  return 'local';
}

/** The engine class from the raw facts (local or a remote host's). Pure. */
export function engineClass(
  info: Record<string, unknown> | null,
  virt: string | null,
  dmi: string | null,
  endpoint: string | null = null,
): EngineClass {
  const runtime = detectRuntime(info, virt, endpoint);
  const host = hostClass(runtime, virt, dmi);
  return { ...(runtime ? { runtime } : {}), ...(host ? { host } : {}) };
}

/** `probeHostFacts` text (a remote host) to the engine class. Pure. */
export function engineClassFromFacts(f: { info: string; virt: string; dmi: string }): EngineClass {
  let info: Record<string, unknown> | null = null;
  try {
    info = JSON.parse(f.info) as Record<string, unknown>;
  } catch {
    info = null;
  }
  return engineClass(info, f.virt || null, f.dmi || null);
}

/** This machine's virtualization and DMI vendor lines (Linux; null elsewhere or unreadable). */
async function localVirtAndDmi(): Promise<{
  virt: string | null;
  dmi: string | null;
  endpoint: string | null;
}> {
  const endpoint =
    process.env.DOCKER_HOST ??
    (await run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      timeout: 10_000,
    })
      .then((r) => r.stdout.trim() || null)
      .catch(() => null));
  if (platform() !== 'linux') return { virt: null, dmi: null, endpoint };
  // `--vm`: a hub in a container on bare metal is still bare metal.
  const virt = await run('systemd-detect-virt', ['--vm'], { timeout: 5_000 })
    .then((r) => r.stdout.trim())
    // It exits 1 printing "none" on bare metal.
    .catch(
      (e: { stdout?: string }) => (typeof e.stdout === 'string' ? e.stdout.trim() : '') || null,
    );
  const parts = await Promise.all(
    ['sys_vendor', 'product_name', 'chassis_asset_tag', 'bios_vendor'].map((f) =>
      readFile(`/sys/class/dmi/id/${f}`, 'utf8').catch(() => ''),
    ),
  );
  const dmi = parts.join('\n').trim();
  return { virt: virt || null, dmi: dmi || null, endpoint };
}

/** The chip family from the host's CPU model and architecture. Pure. */
export function chipFamily(cpuModel: string | undefined, hostArch: string): string {
  const m = /\bApple M([1-9])(?:\s+(Pro|Max|Ultra))?\b/i.exec(cpuModel ?? '');
  if (m) return `apple-m${m[1]!}${m[2] ? `-${m[2].toLowerCase()}` : ''}`;
  return hostArch === 'arm64' || hostArch === 'arm' ? 'arm' : 'x86';
}

/** `apple-m3-pro-11c-18g`: chip, vCPUs and GB (rounded, at least 1). Null on nonsense input. Pure. */
export function machineLabel(
  chip: string,
  engine: Pick<DockerEngineInfo, 'ncpu' | 'memBytes'>,
): string | null {
  const c = Math.round(engine.ncpu);
  const g = Math.max(1, Math.round(engine.memBytes / 1024 ** 3));
  if (!Number.isFinite(c) || c < 1 || !Number.isFinite(engine.memBytes) || engine.memBytes <= 0) {
    return null;
  }
  const label = `${chip}-${String(c)}c-${String(g)}g`;
  return DOCKER_MACHINE_RE.test(label) ? label : null;
}

export async function readDockerEngine(): Promise<DockerEngineInfo | null> {
  try {
    const { stdout } = await run('docker', ['info', '--format', '{{json .}}'], { timeout: 15_000 });
    const j = JSON.parse(stdout) as {
      NCPU?: unknown;
      MemTotal?: unknown;
      OperatingSystem?: unknown;
    };
    const ncpu = Number(j.NCPU);
    const memBytes = Number(j.MemTotal);
    if (!Number.isFinite(ncpu) || !Number.isFinite(memBytes)) return null;
    return {
      ncpu,
      memBytes,
      os: typeof j.OperatingSystem === 'string' ? j.OperatingSystem : '',
      raw: j as Record<string, unknown>,
    };
  } catch {
    return null;
  }
}

export type LabRole = 'server' | 'local';

/**
 * Whether this hub is a server (the lab runs its cloud cells) or a developer's
 * machine (its docker and plugin cells). Pure. In order:
 * - macOS and Windows are local: docker runs there in a desktop VM, and neither
 *   is ever the control box (an exposed Mac, `hub expose`, is still a laptop);
 * - on Linux, a deployed or exposed hub (`AGENTBOX_HUB_PROFILE` hetzner/vercel,
 *   `AGENTBOX_HUB_EXPOSED=1`) is a server;
 * - else Docker Desktop is local and a native dockerd a server (a Linux laptop
 *   with native docker sets `bench.lab.role local`);
 * - an engine that does not answer is local: the mistake is then a docker cell
 *   that fails at no cost, never a billed cloud matrix on someone's laptop.
 */
export function detectLabRole(input: {
  profile: string | undefined;
  exposed: string | undefined;
  platform: string;
  engineOs: string | null;
}): LabRole {
  if (input.platform === 'darwin' || input.platform === 'win32') return 'local';
  if ((input.profile && input.profile !== 'localhost') || input.exposed === '1') return 'server';
  if (input.engineOs === null) return 'local';
  return /docker desktop/i.test(input.engineOs) ? 'local' : 'server';
}

/**
 * The hub's machine label and role, from one `docker info` kept 10 minutes (the
 * docker VM's size changes only when its owner changes it).
 */
export function createDockerMachine(
  read: () => Promise<DockerEngineInfo | null> = readDockerEngine,
  now: () => number = Date.now,
  facts: () => Promise<{
    virt: string | null;
    dmi: string | null;
    endpoint?: string | null;
  }> = localVirtAndDmi,
): {
  label(): Promise<string | null>;
  machine(): Promise<MachineInfo | null>;
  role(override?: string): Promise<LabRole>;
} {
  // An answer is kept 10 minutes; no answer (the engine still starting) only 30 s.
  let cached: { until: number; info: Promise<DockerEngineInfo | null> } | null = null;
  const info = (): Promise<DockerEngineInfo | null> => {
    if (cached && now() < cached.until) return cached.info;
    const t = now();
    const p = read().catch(() => null);
    const entry = { until: t + 30_000, info: p };
    cached = entry;
    void p.then((r) => {
      if (r && cached === entry) entry.until = t + 10 * 60_000;
    });
    return p;
  };
  // The virtualization and DMI facts never change while the hub runs.
  let hostFacts: Promise<{
    virt: string | null;
    dmi: string | null;
    endpoint?: string | null;
  }> | null = null;
  const labelOf = (e: DockerEngineInfo): string | null =>
    machineLabel(chipFamily(cpus()[0]?.model, arch()), e);
  const label = async (): Promise<string | null> => {
    const e = await info();
    return e ? labelOf(e) : null;
  };
  return {
    label,
    machine: async () => {
      const e = await info();
      if (!e) return null;
      hostFacts ??= facts().catch(() => ({ virt: null, dmi: null, endpoint: null }));
      const f = await hostFacts;
      // The label from the same `docker info` as the class: never a mix of two reads.
      return {
        label: labelOf(e),
        ...engineClass(e.raw ?? null, f.virt, f.dmi, f.endpoint ?? null),
      };
    },
    role: async (override) => {
      if (override === 'server' || override === 'local') return override;
      return detectLabRole({
        profile: process.env.AGENTBOX_HUB_PROFILE,
        exposed: process.env.AGENTBOX_HUB_EXPOSED,
        platform: platform(),
        engineOs: (await info())?.os ?? null,
      });
    },
  };
}
