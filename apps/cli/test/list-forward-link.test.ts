import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'agentbox-list-forward-home-'));
process.env['HOME'] = TEST_HOME;

const { adoptedIndex, forwardLinkTargets } = await import('../src/commands/list.js');
type Args = Parameters<typeof forwardLinkTargets>;

afterAll(async () => {
  await rm(TEST_HOME, { recursive: true, force: true });
});

const LOCAL: NonNullable<Args[1]> = {
  target: { url: 'http://127.0.0.1:8787/', apiKey: 'tok' },
  adopted: adoptedIndex([{ id: 'hz-1' }, { id: 'pc-own-id', cloud: { sandboxId: '4242' } }]),
};

function box(over: Partial<Args[0]> = {}): Args[0] {
  return {
    id: 'hz-1',
    name: 'design-system',
    provider: 'hetzner',
    status: 'running',
    state: 'running',
    webUrl: 'http://127.0.0.1:41055',
    vncEnabled: true,
    sshForwardLinks: true,
    ...over,
  } as Args[0];
}

describe('forwardLinkTargets (a control box hetzner box in `ls`)', () => {
  it("sends both clicks to this machine's hub, never the control box loopback", () => {
    expect(forwardLinkTargets(box(), LOCAL, true)).toEqual({
      web: 'http://127.0.0.1:8787/boxes/hz-1/web?token=tok',
      vnc: 'http://127.0.0.1:8787/boxes/hz-1/vnc?token=tok',
    });
  });

  it('links nothing for a box not adopted here, or with no hub here', () => {
    expect(forwardLinkTargets(box({ id: 'other' }), LOCAL, true)).toEqual({
      web: null,
      vnc: null,
    });
    expect(forwardLinkTargets(box(), undefined, true)).toEqual({ web: null, vnc: null });
  });

  it('links nothing for a box that is not running', () => {
    expect(forwardLinkTargets(box({ state: 'paused' }), LOCAL, true)).toEqual({
      web: null,
      vnc: null,
    });
  });

  it('falls back to the provider when an older control box sends no flag', () => {
    const b = box({ sshForwardLinks: undefined, provider: 'digitalocean' });
    expect(forwardLinkTargets(b, LOCAL, true)?.web).toContain('/boxes/hz-1/web');
  });

  it("leaves this machine's own section and public-URL clouds alone", () => {
    expect(forwardLinkTargets(box(), LOCAL, false)).toBeNull();
    const pub = box({ provider: 'vercel', sshForwardLinks: undefined });
    expect(forwardLinkTargets(pub, LOCAL, true)).toBeNull();
  });

  it("links a box adopted under this machine's own id by its sandbox", () => {
    const b = box({ id: 'cb-id', sandboxId: '4242' });
    expect(forwardLinkTargets(b, LOCAL, true)?.web).toBe(
      'http://127.0.0.1:8787/boxes/pc-own-id/web?token=tok',
    );
  });
});
