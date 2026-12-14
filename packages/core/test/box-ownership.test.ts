import { describe, expect, it } from 'vitest';
import { boxOwningHubIsLocal, isDockerProvider, isVzProvider } from '../src/box-ownership.js';

describe('boxOwningHubIsLocal (the one ownership predicate)', () => {
  const plane = { controlPlaneUrl: 'https://cp.example' };

  it('is local-owned for every vz kind, whatever the record carries', () => {
    for (const p of ['vz', 'vz-macos', 'vz-omarchy']) {
      expect(boxOwningHubIsLocal({ provider: p }), p).toBe(true);
      expect(boxOwningHubIsLocal({ provider: p, cloud: plane }), p).toBe(true);
    }
  });

  it('is local-owned for docker and remote-docker built here', () => {
    expect(boxOwningHubIsLocal({ provider: 'docker' })).toBe(true);
    expect(boxOwningHubIsLocal({ provider: 'remote-docker' })).toBe(true);
    expect(boxOwningHubIsLocal({})).toBe(true); // undefined provider defaults to docker
  });

  it('is NOT local-owned for a docker-family box a control box built (docker:hub)', () => {
    expect(boxOwningHubIsLocal({ provider: 'remote-docker', cloud: plane })).toBe(false);
    expect(boxOwningHubIsLocal({ provider: 'docker', cloud: plane })).toBe(false);
  });

  it('stays local for a docker-family box this machine seeded, whose plane is only its relay', () => {
    const cloud = { ...plane, hostSeeded: true };
    expect(boxOwningHubIsLocal({ provider: 'remote-docker', cloud })).toBe(true);
    expect(boxOwningHubIsLocal({ provider: 'docker', cloud })).toBe(true);
  });

  it('is NOT local-owned for any cloud provider, even hostSeeded', () => {
    for (const p of ['e2b', 'vercel', 'hetzner', 'daytona', 'digitalocean']) {
      expect(boxOwningHubIsLocal({ provider: p }), p).toBe(false);
      expect(boxOwningHubIsLocal({ provider: p, cloud: { ...plane, hostSeeded: true } }), p).toBe(
        false,
      );
    }
  });
});

describe('provider families', () => {
  it('isDockerProvider covers docker and remote-docker only', () => {
    expect(isDockerProvider('docker')).toBe(true);
    expect(isDockerProvider('remote-docker')).toBe(true);
    expect(isDockerProvider('vz')).toBe(false);
    expect(isDockerProvider('e2b')).toBe(false);
  });

  it('isVzProvider covers the three vz kinds only', () => {
    expect(['vz', 'vz-macos', 'vz-omarchy'].every(isVzProvider)).toBe(true);
    expect(isVzProvider('docker')).toBe(false);
    expect(isVzProvider('vzx')).toBe(false);
  });
});
