import { describe, expect, it } from 'vitest';
import {
  chipFamily,
  createDockerMachine,
  detectLabRole,
  DOCKER_MACHINE_RE,
  machineLabel,
} from '../lib/backend/docker-machine';

const GiB = 1024 ** 3;

describe('docker machine label', () => {
  it('names the chip family from the CPU model, else the architecture', () => {
    expect(chipFamily('Apple M3', 'arm64')).toBe('apple-m3');
    expect(chipFamily('Apple M3 Pro', 'arm64')).toBe('apple-m3-pro');
    expect(chipFamily('Apple M2 Max', 'arm64')).toBe('apple-m2-max');
    expect(chipFamily('Apple M1 Ultra', 'arm64')).toBe('apple-m1-ultra');
    expect(chipFamily('Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz', 'x64')).toBe('x86');
    expect(chipFamily('AMD EPYC 7763', 'x64')).toBe('x86');
    expect(chipFamily('Neoverse-N1', 'arm64')).toBe('arm');
    expect(chipFamily(undefined, 'x64')).toBe('x86');
  });

  it('rounds the engine to vCPUs and GB, in the site allowlist format', () => {
    // Docker Desktop on an M3 Air: 8 vCPUs, 7.75 GiB VM.
    expect(machineLabel('apple-m3', { ncpu: 8, memBytes: 7.75 * GiB })).toBe('apple-m3-8c-8g');
    expect(machineLabel('apple-m3-pro', { ncpu: 11, memBytes: 17.6 * GiB })).toBe(
      'apple-m3-pro-11c-18g',
    );
    expect(machineLabel('x86', { ncpu: 8, memBytes: 15.6 * GiB })).toBe('x86-8c-16g');
    expect(machineLabel('x86', { ncpu: 2, memBytes: 0.4 * GiB })).toBe('x86-2c-1g');
    expect(machineLabel('x86', { ncpu: 0, memBytes: GiB })).toBeNull();
    expect(machineLabel('x86', { ncpu: 2, memBytes: Number.NaN })).toBeNull();
    for (const l of ['apple-m3-8c-8g', 'apple-m3-pro-11c-18g', 'x86-8c-16g', 'arm-4c-8g']) {
      expect(DOCKER_MACHINE_RE.test(l)).toBe(true);
    }
    expect(DOCKER_MACHINE_RE.test('apple-m3-pro')).toBe(false);
  });
});

describe('lab role', () => {
  const base = {
    profile: 'localhost',
    exposed: undefined,
    platform: 'linux',
    engineOs: 'Ubuntu 24.04 LTS',
  };
  it('a deployed or exposed Linux hub is a server; a Mac stays local even exposed', () => {
    expect(detectLabRole({ ...base, profile: 'hetzner' })).toBe('server');
    expect(detectLabRole({ ...base, exposed: '1', engineOs: 'Docker Desktop' })).toBe('server');
    expect(detectLabRole({ ...base, profile: 'hetzner', exposed: '1', platform: 'darwin' })).toBe(
      'local',
    );
  });
  it('macOS and Windows are local; Linux only with Docker Desktop; no engine is local', () => {
    expect(detectLabRole({ ...base, platform: 'darwin', engineOs: 'OrbStack' })).toBe('local');
    expect(detectLabRole({ ...base, platform: 'win32' })).toBe('local');
    expect(detectLabRole({ ...base, engineOs: 'Docker Desktop' })).toBe('local');
    expect(detectLabRole(base)).toBe('server');
    // Fails toward a docker cell that costs nothing, never toward the clouds.
    expect(detectLabRole({ ...base, engineOs: null })).toBe('local');
  });
  it('an explicit role wins, and docker info is read once per 10 minutes', async () => {
    let reads = 0;
    let t = 0;
    const m = createDockerMachine(
      async () => {
        reads++;
        return { ncpu: 4, memBytes: 8 * GiB, os: 'Ubuntu' };
      },
      () => t,
    );
    expect(await m.role('local')).toBe('local');
    await m.label();
    await m.label();
    expect(reads).toBe(1);
    t += 11 * 60_000;
    await m.label();
    expect(reads).toBe(2);
    expect(await m.label()).toMatch(/^(x86|arm|apple-m\d.*)-4c-8g$/);
  });

  it('a docker that did not answer is asked again after 30 s, not 10 minutes', async () => {
    let up = false;
    let reads = 0;
    let t = 0;
    const m = createDockerMachine(
      async () => {
        reads++;
        return up ? { ncpu: 8, memBytes: 8 * GiB, os: 'Docker Desktop' } : null;
      },
      () => t,
    );
    expect(await m.label()).toBeNull();
    up = true;
    t += 10_000;
    expect(await m.label()).toBeNull();
    t += 25_000;
    expect(await m.label()).toMatch(/-8c-8g$/);
    expect(reads).toBe(2);
  });
});
