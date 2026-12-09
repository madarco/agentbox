import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxRecord, Provider } from '@agentbox/core';

/**
 * `GET /boxes/:id/web` and `/vnc` on THIS machine's hub, for a hetzner box the
 * control box built and this machine adopted. The old path probed the box with
 * this machine's Hetzner token (none on a teammate's PC: "missing") and gave
 * up on VNC because the adopted record had no VNC fields.
 */
const h = vi.hoisted(() => ({
  box: null as unknown as BoxRecord,
  persisted: [] as BoxRecord[],
  resolveUrl: vi.fn(),
  probeState: vi.fn(),
  control: { state: 'running', vncEnabled: true } as Record<string, unknown>,
}));

vi.mock('../app/(boxes)/lib/box-access', () => ({
  errMsg: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  resolveBoxProvider: () =>
    Promise.resolve({
      box: h.box,
      provider: { probeState: h.probeState, resolveUrl: h.resolveUrl } as unknown as Provider,
    }),
}));

vi.mock('@agentbox/relay', () => ({
  isControlBoxProcess: () => false,
  resolveControlBox: () => Promise.resolve({ url: 'https://cp.example', apiKey: 'k' }),
}));

vi.mock('@agentbox/sandbox-core', async (orig) => ({
  ...(await orig<typeof import('@agentbox/sandbox-core')>()),
  readState: () => Promise.resolve({ version: 1, boxes: [] }),
  recordBox: (b: BoxRecord) => {
    h.persisted.push(b);
    return Promise.resolve();
  },
}));

vi.mock('@agentbox/sandbox-docker', () => ({
  resolveVncViewerUrl: (box: BoxRecord) =>
    Promise.resolve(
      `http://${box.portlessVncAlias ?? 'x'}.localhost/vnc.html?password=${box.vncPassword ?? ''}`,
    ),
}));

const { createBoxLinksBackend } = await import('../app/(boxes)/lib/box-links');

beforeEach(() => {
  h.box = {
    id: 'hz-design',
    name: 'design-system',
    provider: 'hetzner',
    container: 'cloud:123',
    image: '',
    workspacePath: '/workspace',
    relayToken: 't',
    createdAt: '',
    cloud: { backend: 'hetzner', sandboxId: '123', controlPlaneUrl: 'https://cp.example' },
  } as BoxRecord;
  h.persisted = [];
  h.probeState.mockReset().mockResolvedValue('missing');
  h.resolveUrl
    .mockReset()
    .mockImplementation((box: BoxRecord) =>
      Promise.resolve(`http://${box.portlessAlias ?? '127.0.0.1:5000'}.localhost`),
    );
  h.control = { state: 'running', vncEnabled: true };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            url.endsWith('/vnc')
              ? { url: 'http://127.0.0.1:40757/vnc.html?autoconnect=1&password=pw1' }
              : h.control,
          ),
        ),
      ),
    ),
  );
});

describe('box links for an adopted SSH-forward box', () => {
  it('resolves the web URL here from the control box state, without the probe', async () => {
    const backend = createBoxLinksBackend({} as never);
    const res = await backend.webUrl('hz-design');
    expect(res).toMatchObject({ ok: true, url: 'http://design-system.localhost' });
    expect(h.probeState).not.toHaveBeenCalled();
    expect(h.persisted[0]?.portlessAlias).toBe('design-system');
  });

  it('refuses a box the control box reports stopped', async () => {
    h.control = { state: 'stopped' };
    const res = await createBoxLinksBackend({} as never).webUrl('hz-design');
    expect(res).toMatchObject({ ok: false });
    expect(h.resolveUrl).not.toHaveBeenCalled();
  });

  it('resolves the desktop here with the password the control box handed out', async () => {
    const res = await createBoxLinksBackend({} as never).vncUrl('hz-design');
    expect(res).toEqual({
      ok: true,
      url: 'http://vnc-design-system.localhost/vnc.html?password=pw1',
    });
    expect(h.persisted.at(-1)).toMatchObject({ vncEnabled: true, vncPassword: 'pw1' });
  });

  it('leaves a box this machine owns on the probe path', async () => {
    h.box = { ...h.box, cloud: { backend: 'hetzner', sandboxId: '123' } } as BoxRecord;
    h.probeState.mockResolvedValue('running');
    const res = await createBoxLinksBackend({} as never).webUrl('hz-design');
    expect(res).toMatchObject({ ok: true });
    expect(h.probeState).toHaveBeenCalled();
    expect(h.persisted).toHaveLength(0);
  });
});
