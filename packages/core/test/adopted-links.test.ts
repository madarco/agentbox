import { describe, expect, it } from 'vitest';
import type { BoxRecord } from '../src/box-record.js';
import { aliasesHeldByOthers, withAdoptedLinkFields } from '../src/adopted-links.js';
import { boxLinksResolveOnThisMachine, isSshForwardProvider } from '../src/box-ownership.js';
import { buildNoVncUrl, noVncPasswordOf } from '../src/vnc.js';

const plane = { controlPlaneUrl: 'https://cp.example' };

describe('boxLinksResolveOnThisMachine', () => {
  it('is true for a hetzner or digitalocean box a control box knows', () => {
    expect(boxLinksResolveOnThisMachine({ provider: 'hetzner', cloud: plane })).toBe(true);
    expect(boxLinksResolveOnThisMachine({ provider: 'digitalocean', cloud: plane })).toBe(true);
  });

  it('is false on the control box itself, whose own records carry its URL', () => {
    expect(boxLinksResolveOnThisMachine({ provider: 'hetzner', cloud: plane }, true)).toBe(false);
  });

  it('is false for a box with no control plane (this machine owns it)', () => {
    expect(boxLinksResolveOnThisMachine({ provider: 'hetzner' })).toBe(false);
  });

  it('is false for public-URL clouds and the docker family', () => {
    for (const p of ['vercel', 'e2b', 'daytona', 'docker', 'remote-docker', 'vz']) {
      expect(boxLinksResolveOnThisMachine({ provider: p, cloud: plane }), p).toBe(false);
      expect(isSshForwardProvider(p), p).toBe(false);
    }
  });
});

describe('noVncPasswordOf', () => {
  it('reads back what buildNoVncUrl wrote', () => {
    expect(noVncPasswordOf(buildNoVncUrl('http://127.0.0.1:40757', 'a b&c'))).toBe('a b&c');
  });

  it('is undefined for a URL with no password or no URL at all', () => {
    expect(noVncPasswordOf('http://127.0.0.1:1/vnc.html?autoconnect=1')).toBeUndefined();
    expect(noVncPasswordOf('not a url')).toBeUndefined();
  });
});

function box(over: Partial<BoxRecord> = {}): BoxRecord {
  return {
    id: 'hz-1',
    name: 'design-system',
    provider: 'hetzner',
    container: 'cloud:1',
    image: '',
    workspacePath: '/workspace',
    relayToken: 't',
    createdAt: '',
    ...over,
  } as BoxRecord;
}

describe('withAdoptedLinkFields', () => {
  it('gives an adopted record the aliases a create registers and the VNC facts', () => {
    const next = withAdoptedLinkFields(box(), { vncEnabled: true, vncPassword: 'pw' });
    expect(next.portlessAlias).toBe('design-system');
    expect(next.portlessVncAlias).toBe('vnc-design-system');
    expect(next.vncEnabled).toBe(true);
    expect(next.vncPassword).toBe('pw');
    expect(next.vncContainerPort).toBe(6080);
  });

  it('keeps existing aliases and returns the same object when nothing changes', () => {
    const done = box({
      portlessAlias: 'mine',
      portlessVncAlias: 'vnc-mine',
      vncEnabled: true,
      vncContainerPort: 6080,
      vncPassword: 'pw',
    });
    expect(withAdoptedLinkFields(done, { vncEnabled: true, vncPassword: 'pw' })).toBe(done);
  });

  it('leaves the web alias off for a daemon that refuses proxied requests', () => {
    expect(
      withAdoptedLinkFields(box(), { rejectsProxyHeaders: true }).portlessAlias,
    ).toBeUndefined();
  });

  it('adds no VNC fields when the owning hub reports VNC off', () => {
    const next = withAdoptedLinkFields(box(), { vncEnabled: false });
    expect(next.vncEnabled).toBeUndefined();
    expect(next.portlessVncAlias).toBeUndefined();
  });

  it('never takes an alias another box on this machine holds', () => {
    const taken = aliasesHeldByOthers(
      [
        {
          id: 'local-docker',
          portlessAlias: 'design-system',
          portlessVncAlias: 'vnc-design-system',
        },
        { id: 'hz-1', portlessAlias: 'ignored-self' },
      ],
      'hz-1',
    );
    expect(taken.has('ignored-self')).toBe(false);
    const next = withAdoptedLinkFields(box(), { vncEnabled: true, takenAliases: taken });
    expect(next.portlessAlias).toBe('design-system-hz-1');
    expect(next.portlessVncAlias).toBe('vnc-design-system-hz-1');
  });

  it('clears vncEnabled when the owning hub says VNC is off', () => {
    const on = box({ vncEnabled: true, portlessVncAlias: 'vnc-x', portlessAlias: 'x' });
    expect(withAdoptedLinkFields(on, { vncEnabled: false }).vncEnabled).toBe(false);
  });

  it('keeps the screen of a box whose VNC password it holds, and restores a cleared one', () => {
    const made = box({ vncEnabled: true, vncPassword: 'pw', portlessAlias: 'x' });
    expect(withAdoptedLinkFields(made, { vncEnabled: false }).vncEnabled).toBe(true);
    const cleared = box({ vncEnabled: false, vncPassword: 'pw', portlessAlias: 'x' });
    expect(withAdoptedLinkFields(cleared, { vncEnabled: false }).vncEnabled).toBe(true);
  });
});
