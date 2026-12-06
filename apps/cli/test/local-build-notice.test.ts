import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EffectiveConfig } from '@agentbox/config';

// `controlBoxIsThisMachine` reads ~/.agentbox/control-plane/deploy.json: never the real one.
const HOME = mkdtempSync(join(tmpdir(), 'agentbox-local-build-notice-'));
process.env.HOME = HOME;

const { localBuildNotice, remoteHubConfigured } =
  await import('../src/control-plane/remote-hub.js');

/**
 * A box built on this machine beside a control box elsewhere prints one line
 * (docs/plans/local-hub-exception-plan.md, decision 8): it is no longer refused
 * or warned about, but the person should know it stops with this machine.
 */
const cfg = (controlPlaneUrl?: string): EffectiveConfig =>
  ({ relay: { controlPlaneUrl } }) as unknown as EffectiveConfig;

beforeEach(() => {
  rmSync(join(HOME, '.agentbox'), { recursive: true, force: true });
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
});
afterAll(() => rmSync(HOME, { recursive: true, force: true }));

describe('remoteHubConfigured', () => {
  it('is the control-plane URL being set', () => {
    expect(remoteHubConfigured(cfg())).toBe(false);
    expect(remoteHubConfigured(cfg('https://cp.example'))).toBe(true);
  });
});

describe('localBuildNotice', () => {
  it('names this Mac when a control box elsewhere is configured', async () => {
    expect(await localBuildNotice(cfg('https://cp.example'), 'docker')).toBe(
      'Built on this Mac: it stops when this Mac sleeps or shuts down, and the control box does not run it.',
    );
  });

  it('says nothing with no control box', async () => {
    expect(await localBuildNotice(cfg(), 'docker')).toBeNull();
  });

  it('says nothing when the control box is this machine (`hub expose`)', async () => {
    mkdirSync(join(HOME, '.agentbox', 'control-plane'), { recursive: true });
    writeFileSync(
      join(HOME, '.agentbox', 'control-plane', 'deploy.json'),
      JSON.stringify({ provider: 'local' }),
    );
    expect(await localBuildNotice(cfg('https://cp.example'), 'docker')).toBeNull();
  });

  it('names a vz box too', async () => {
    expect(await localBuildNotice(cfg('https://cp.example'), 'vz-omarchy')).toMatch(
      /^Built on this Mac:/,
    );
  });

  it('says nothing for a box that does not run here (cloud fallback, remote-docker)', async () => {
    expect(await localBuildNotice(cfg('https://cp.example'), 'e2b')).toBeNull();
    expect(await localBuildNotice(cfg('https://cp.example'), 'remote-docker')).toBeNull();
  });

  it('says this computer off a Mac', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    expect(await localBuildNotice(cfg('https://cp.example'), 'docker')).toMatch(
      /^Built on this computer:/,
    );
  });
});
