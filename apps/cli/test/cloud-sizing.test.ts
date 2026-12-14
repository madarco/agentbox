import type { EffectiveConfig } from '@agentbox/config';
import { describe, expect, it } from 'vitest';
import { cloudSizingProviderOptions } from '../src/lib/cloud-sizing.js';

// Only the `box` slice is read; cast a minimal shape through unknown.
function makeCfg(box: Record<string, unknown> = {}): EffectiveConfig {
  return {
    box: {
      size: '',
      sizeDocker: '',
      sizeDaytona: '',
      sizeHetzner: '',
      sizeVercel: '',
      sizeE2b: '',
      hetznerLocation: 'nbg1',
      vercelTimeoutMs: 2_700_000,
      vercelNetworkPolicy: 'strict',
      e2bTimeoutMs: 120_000,
      daytonaClass: 'linux-vm',
      daytonaRegion: '',
      daytonaTimeoutMs: 1_500_000,
      ...box,
    },
  } as unknown as EffectiveConfig;
}

/**
 * What every daytona call emits on top of whatever the test is asserting.
 *
 * No `location`: only an EXPLICIT `box.daytonaRegion` is threaded. The
 * class-derived region (linux-vm => us-east-1, the only region with VM runners)
 * belongs to the backend, which derives it from the class it actually boots —
 * and that is the class the base was BAKED as, which is not always the one
 * asked for. Pre-deriving it here sent container-base lookups to the one region
 * with no container runners, where the snapshot reads as missing.
 */
const DAYTONA_BASE = {
  timeoutMs: 1_500_000,
  sandboxClass: 'linux-vm',
};

describe('cloudSizingProviderOptions', () => {
  it('threads the e2b session timeout for e2b boxes', () => {
    expect(cloudSizingProviderOptions('e2b', makeCfg())).toEqual({ timeoutMs: 120_000 });
  });

  it('threads timeout / network policy for vercel boxes (no vcpus key)', () => {
    expect(cloudSizingProviderOptions('vercel', makeCfg())).toEqual({
      timeoutMs: 2_700_000,
      networkPolicy: 'strict',
    });
  });

  it('defaults hetzner to the configured location', () => {
    expect(cloudSizingProviderOptions('hetzner', makeCfg())).toEqual({ location: 'nbg1' });
  });

  it('omits inbound when locked (default) — backend treats absent as locked', () => {
    expect('inbound' in cloudSizingProviderOptions('hetzner', makeCfg({ inbound: 'locked' }))).toBe(
      false,
    );
    expect(
      'inbound' in cloudSizingProviderOptions('digitalocean', makeCfg({ inbound: 'locked' })),
    ).toBe(false);
  });

  it('emits inbound for hetzner/digitalocean when open or a CIDR list', () => {
    expect(cloudSizingProviderOptions('hetzner', makeCfg({ inbound: 'open' })).inbound).toBe(
      'open',
    );
    expect(
      cloudSizingProviderOptions('digitalocean', makeCfg({ inbound: '203.0.113.5/32' })).inbound,
    ).toBe('203.0.113.5/32');
  });

  it('lets the --inbound flag win over box.inbound', () => {
    expect(
      cloudSizingProviderOptions('hetzner', makeCfg({ inbound: 'locked' }), { inbound: 'open' })
        .inbound,
    ).toBe('open');
  });

  it('never emits inbound for non-VPS providers', () => {
    expect('inbound' in cloudSizingProviderOptions('vercel', makeCfg({ inbound: 'open' }))).toBe(
      false,
    );
  });

  it('emits no size when neither flag nor config sets one', () => {
    expect(cloudSizingProviderOptions('docker', makeCfg())).toEqual({});
    expect(cloudSizingProviderOptions('daytona', makeCfg())).toEqual(DAYTONA_BASE);
  });

  it('emits the resolved size for every provider', () => {
    const cfg = makeCfg({ size: '4-8-20' });
    expect(cloudSizingProviderOptions('daytona', cfg)).toEqual({ ...DAYTONA_BASE, size: '4-8-20' });
    expect(cloudSizingProviderOptions('docker', cfg)).toEqual({ size: '4-8-20' });
    expect(cloudSizingProviderOptions('hetzner', cfg)).toEqual({
      size: '4-8-20',
      location: 'nbg1',
    });
  });

  it('prefers the per-provider size key over the generic one', () => {
    const cfg = makeCfg({ size: '4-8-20', sizeHetzner: 'cx33' });
    expect(cloudSizingProviderOptions('hetzner', cfg)).toMatchObject({ size: 'cx33' });
  });

  it('lets the --size flag win over config, trimming whitespace', () => {
    const cfg = makeCfg({ sizeVercel: '2' });
    expect(cloudSizingProviderOptions('vercel', cfg, { size: ' 4 ' })).toMatchObject({ size: '4' });
    // A blank flag falls back to config rather than clearing the size.
    expect(cloudSizingProviderOptions('vercel', cfg, { size: '  ' })).toMatchObject({ size: '2' });
  });

  it('lets the --location flag win over box.hetznerLocation and box.daytonaRegion', () => {
    const cfg = makeCfg();
    expect(cloudSizingProviderOptions('hetzner', cfg, { location: ' fsn1 ' })).toEqual({
      location: 'fsn1',
      locationPinned: true,
    });
    // Daytona declares regions, so a typed --location reaches it as a pin and
    // wins over box.daytonaRegion.
    expect(cloudSizingProviderOptions('daytona', cfg, { location: 'eu' })).toEqual({
      ...DAYTONA_BASE,
      location: 'eu',
      locationPinned: true,
    });
    expect(
      cloudSizingProviderOptions('daytona', makeCfg({ daytonaRegion: 'us' }), { location: 'eu' }),
    ).toMatchObject({ location: 'eu' });
  });

  it('pins only a --location flag, never a configured location', () => {
    // box.hetznerLocation is config: hetzner may fail over from it.
    expect(cloudSizingProviderOptions('hetzner', makeCfg())).not.toHaveProperty('locationPinned');
    expect(cloudSizingProviderOptions('hetzner', makeCfg(), { location: '  ' })).not.toHaveProperty(
      'locationPinned',
    );
    // A flag on a provider without locations is ignored, so nothing is pinned.
    expect(
      cloudSizingProviderOptions('vercel', makeCfg(), { location: 'fsn1' }),
    ).not.toHaveProperty('locationPinned');
  });

  it('threads only an explicitly pinned daytona region, never the class-derived one', () => {
    // Default config asks for linux-vm, which implies us-east-1 — but that must
    // NOT be threaded: the base may have been baked as a container (the linux-vm
    // bake falls back when no box image is published), and us-east-1 has no
    // container runners, so the backend would look the snapshot up in the wrong
    // region and report it missing. The backend derives the region from the class
    // it actually boots.
    expect(cloudSizingProviderOptions('daytona', makeCfg())).not.toHaveProperty('location');
    expect(cloudSizingProviderOptions('daytona', makeCfg({ daytonaRegion: 'eu' }))).toEqual({
      ...DAYTONA_BASE,
      location: 'eu',
    });
  });
});

describe('daytona class / region coupling', () => {
  it('threads the requested class but leaves the derived region to the backend', () => {
    // linux-vm implies us-east-1 (the only region with VM runners), but deriving
    // that HERE is what broke: the base may have been baked as a container (the
    // linux-vm bake falls back when no box image is published for the build), and
    // us-east-1 has no container runners — so the snapshot lookup went to the
    // wrong region and the create died with "no linux-vm base snapshot" right
    // after a successful `prepare`. The backend derives the region from the class
    // it actually boots.
    const out = cloudSizingProviderOptions('daytona', makeCfg());
    expect(out).toMatchObject({ sandboxClass: 'linux-vm' });
    expect('location' in out).toBe(false);
  });

  it('emits no region for container boxes, leaving them on the account default', () => {
    // This is what preserves today's behavior byte-for-byte for anyone who opts
    // out of VMs (e.g. for EU data residency).
    const out = cloudSizingProviderOptions('daytona', makeCfg({ daytonaClass: 'container' }));
    expect(out).toMatchObject({ sandboxClass: 'container' });
    expect('location' in out).toBe(false);
  });

  it('threads an explicitly pinned region', () => {
    expect(cloudSizingProviderOptions('daytona', makeCfg({ daytonaRegion: 'eu' }))).toMatchObject({
      location: 'eu',
    });
  });

  it('leaves timeoutMs to the backend when daytonaTimeoutMs is unset (it picks by class)', () => {
    const out = cloudSizingProviderOptions('daytona', makeCfg({ daytonaTimeoutMs: undefined }));
    expect('timeoutMs' in out).toBe(false);
  });

  it('passes daytonaTimeoutMs=0 through, so "disable auto-stop" is not silently dropped', () => {
    expect(cloudSizingProviderOptions('daytona', makeCfg({ daytonaTimeoutMs: 0 }))).toMatchObject({
      timeoutMs: 0,
    });
  });
});

describe('digitalocean project', () => {
  it('passes box.digitaloceanProject through as providerOptions.project', () => {
    const cfg = makeCfg({ digitaloceanRegion: 'nyc3', digitaloceanProject: 'client-x' });
    expect(cloudSizingProviderOptions('digitalocean', cfg)).toEqual({
      location: 'nyc3',
      project: 'client-x',
    });
  });

  // Unset must emit nothing: an absent project means "the account's default",
  // which is DigitalOcean's own behavior and costs no API call in the backend.
  it('emits nothing when unset', () => {
    const cfg = makeCfg({ digitaloceanRegion: 'nyc3', digitaloceanProject: '' });
    expect(cloudSizingProviderOptions('digitalocean', cfg)).toEqual({ location: 'nyc3' });
  });

  it('is ignored for every other provider', () => {
    const cfg = makeCfg({ digitaloceanProject: 'client-x' });
    for (const p of ['hetzner', 'daytona', 'vercel', 'e2b', 'docker']) {
      expect(cloudSizingProviderOptions(p, cfg).project).toBeUndefined();
    }
  });
});

describe('box.swap', () => {
  it('passes a non-default value to the providers that make swap', () => {
    for (const p of ['hetzner', 'digitalocean', 'e2b', 'vercel']) {
      expect(cloudSizingProviderOptions(p, makeCfg({ swap: 'off' })).swap).toBe('off');
      expect(cloudSizingProviderOptions(p, makeCfg({ swap: '4G' })).swap).toBe('4G');
    }
  });

  // auto is the backend default, so it rides as nothing.
  it('emits nothing for auto or unset', () => {
    expect(cloudSizingProviderOptions('hetzner', makeCfg({ swap: 'auto' })).swap).toBeUndefined();
    expect(cloudSizingProviderOptions('hetzner', makeCfg({ swap: '' })).swap).toBeUndefined();
  });

  // Daytona is a container: swapon cannot work there.
  it('is ignored by the providers with no swap', () => {
    for (const p of ['daytona', 'docker', 'remote-docker']) {
      expect(
        cloudSizingProviderOptions(p, makeCfg({ swap: 'off', remoteDockerHost: 'me@host' })).swap,
      ).toBeUndefined();
    }
  });
});
