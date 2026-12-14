import { describe, expect, it } from 'vitest';
import {
  hostRunsProvider,
  mergeRemoteProviders,
  withDefaultProvider,
  withoutLocalDocker,
} from '../app/(system)/lib/provider-origin';
import type { ProviderOption } from '../lib/boxes/types';

function local(): ProviderOption[] {
  return [
    { id: 'docker', label: 'Docker (local)', configured: true, baseStatus: 'fresh' },
    { id: 'remote-docker', label: 'Remote Docker', configured: true },
    // This host has hetzner baked and e2b not — neither of which a create on the
    // control box would consult.
    {
      id: 'hetzner',
      label: 'Hetzner',
      configured: true,
      hasCredentials: true,
      baseStatus: 'stale',
    },
    { id: 'e2b', label: 'E2B', configured: false, hasCredentials: false },
  ];
}

const byId = (rows: ProviderOption[], id: string): ProviderOption => rows.find((r) => r.id === id)!;

describe('mergeRemoteProviders', () => {
  it('leaves everything local when no control box is configured', () => {
    const rows = mergeRemoteProviders({ local: local(), remote: undefined });
    expect(rows).toEqual(local());
  });

  it('takes the control box readiness for cloud rows and keeps docker local', () => {
    const rows = mergeRemoteProviders({
      local: local(),
      hubUrl: 'https://hub.example',
      remote: [
        { id: 'hetzner', label: 'hetzner', configured: false, hasCredentials: true },
        { id: 'e2b', label: 'e2b', configured: true, hasCredentials: true, baseStatus: 'fresh' },
      ],
    });
    // Docker's base is a local image — no other host can answer for it.
    expect(byId(rows, 'docker')).toMatchObject({ origin: 'local', configured: true });
    expect(byId(rows, 'remote-docker')).toMatchObject({ origin: 'local' });
    // The verdicts INVERT vs local state, which is the whole point.
    expect(byId(rows, 'hetzner')).toMatchObject({
      origin: 'hub',
      hubUrl: 'https://hub.example',
      configured: false,
    });
    expect(byId(rows, 'hetzner').baseStatus).toBeUndefined();
    expect(byId(rows, 'e2b')).toMatchObject({
      origin: 'hub',
      configured: true,
      baseStatus: 'fresh',
    });
  });

  it('keeps the local label so the picker reads consistently', () => {
    const rows = mergeRemoteProviders({
      local: local(),
      remote: [{ id: 'e2b', label: 'e2b (cloud, whatever the hub calls it)', configured: true }],
    });
    expect(byId(rows, 'e2b').label).toBe('E2B');
  });

  it('reports unknown — never this host’s state — when the control box is unreachable', () => {
    const rows = mergeRemoteProviders({
      local: local(),
      remote: null,
      hubUrl: 'https://hub.example',
    });
    const hetzner = byId(rows, 'hetzner');
    // Locally this row is `configured: true`. Showing that under a "control box"
    // label would be a claim about a machine we did not reach.
    expect(hetzner.configured).toBe(false);
    expect(hetzner.origin).toBe('hub');
    expect(hetzner.reason).toContain('unreachable');
    expect(hetzner.baseStatus).toBeUndefined();
    // Not `false` — "no credentials there" is a claim we have no basis for.
    expect(hetzner.hasCredentials).toBeUndefined();
    // Docker is unaffected by a control box being down.
    expect(byId(rows, 'docker')).toMatchObject({ origin: 'local', configured: true });
  });

  it('marks a provider the control box does not have as not set up there', () => {
    const rows = mergeRemoteProviders({ local: local(), remote: [] });
    expect(byId(rows, 'hetzner')).toMatchObject({ origin: 'hub', configured: false });
    expect(byId(rows, 'hetzner').reason).toContain('control box');
  });
});

describe('withoutLocalDocker', () => {
  it('drops plain docker and lists remote-docker first, keeping the rest in order', () => {
    const rows = withoutLocalDocker([
      { id: 'docker', label: 'Docker (local)', configured: true },
      { id: 'daytona', label: 'Daytona', configured: true },
      { id: 'hetzner', label: 'Hetzner', configured: true },
      { id: 'remote-docker', label: 'Remote Docker', configured: true },
    ]);
    expect(rows.map((p) => p.id)).toEqual(['remote-docker', 'daytona', 'hetzner']);
  });

  it('leaves a list without remote-docker in order', () => {
    const rows = withoutLocalDocker([
      { id: 'docker', label: 'Docker (local)', configured: true },
      { id: 'e2b', label: 'E2B', configured: true },
    ]);
    expect(rows.map((p) => p.id)).toEqual(['e2b']);
  });
});

describe('withDefaultProvider', () => {
  const row = (id: string, extra: Partial<ProviderOption> = {}): ProviderOption => ({
    id,
    label: id,
    configured: true,
    ...extra,
  });
  const marked = (rows: ProviderOption[]) => rows.filter((p) => p.default).map((p) => p.id);

  it('marks the configured provider', () => {
    const rows = [row('docker'), row('hetzner')];
    expect(marked(withDefaultProvider(rows, { provider: 'hetzner' }))).toEqual(['hetzner']);
  });

  it('marks the docker:<alias> row when hosts are expanded, the bare row otherwise', () => {
    const cfg = { provider: 'remote-docker', remoteDockerHost: 'hub' };
    expect(marked(withDefaultProvider([row('docker:hub'), row('docker:lan')], cfg))).toEqual([
      'docker:hub',
    ]);
    expect(marked(withDefaultProvider([row('remote-docker')], cfg))).toEqual(['remote-docker']);
  });

  it('marks nothing for a provider the catalog lacks, or with no config', () => {
    const rows = [row('docker:hub'), row('hetzner')];
    expect(marked(withDefaultProvider(rows, { provider: 'docker' }))).toEqual([]);
    expect(marked(withDefaultProvider(rows, null))).toEqual([]);
  });

  it("drops a control box's own mark", () => {
    const rows = [row('docker'), row('hetzner', { default: true, origin: 'hub' })];
    expect(marked(withDefaultProvider(rows, { provider: 'docker' }))).toEqual(['docker']);
  });
});

describe('hostRunsProvider', () => {
  const mac = { platform: 'darwin', arch: 'arm64' };
  const linux = { platform: 'linux', arch: 'x64' };
  it('lists the vz providers only on an Apple silicon Mac', () => {
    for (const id of ['vz', 'vz-macos', 'vz-omarchy']) {
      expect(hostRunsProvider(id, mac)).toBe(true);
      expect(hostRunsProvider(id, linux)).toBe(false);
      expect(hostRunsProvider(id, { platform: 'darwin', arch: 'x64' })).toBe(false);
    }
  });
  it('keeps every other provider on any host', () => {
    for (const id of ['docker', 'remote-docker', 'hetzner', 'e2b', 'some-plugin']) {
      expect(hostRunsProvider(id, linux)).toBe(true);
    }
  });
});
