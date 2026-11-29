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
import { arch, cpus, platform } from 'node:os';
import { promisify } from 'node:util';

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
    return { ncpu, memBytes, os: typeof j.OperatingSystem === 'string' ? j.OperatingSystem : '' };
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
): { label(): Promise<string | null>; role(override?: string): Promise<LabRole> } {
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
  return {
    label: async () => {
      const e = await info();
      return e ? machineLabel(chipFamily(cpus()[0]?.model, arch()), e) : null;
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
