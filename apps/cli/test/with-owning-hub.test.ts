import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubOwned } from '../src/control-plane/with-hub.js';

/**
 * Which hub a box op reaches, with both hubs up and BOTH holding a record of the
 * box — the `docker:hub` shape: the control box built it, and adopting it here put
 * a copy in this machine's state.json. The local hub then answers `ok` for a box
 * it does not own, so the retry on `not_found` can never correct a wrong first
 * pick: a destroy removed the container and left the control box listing it.
 */
const LOCAL = 'http://local.test';
const PLANE = 'http://plane.test';

vi.mock('../src/commands/control-plane.js', () => ({
  resolveHubApiTarget: async (_url: string | undefined, opts: { preferLocal?: boolean } = {}) => ({
    url: opts.preferLocal ? LOCAL : PLANE,
    apiKey: 'k',
  }),
}));
vi.mock('@clack/prompts', () => ({ log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const { withOwningHub } = await import('../src/control-plane/with-hub.js');

/** Hubs that know the box. */
let knownBy: string[] = [];
let calls: string[] = [];

beforeEach(() => {
  knownBy = [LOCAL, PLANE];
  calls = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = String(input);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    if (url.endsWith('/health')) return json(200, { ok: true, apiVersion: 'v1' });
    calls.push(url.replace('/api/v1', ''));
    if (!knownBy.some((h) => url.startsWith(h))) {
      return json(404, { error: { code: 'not_found', message: 'box not found' } });
    }
    return json(200, { ok: true });
  });
});

const hubBox = {
  id: 'b1',
  provider: 'remote-docker',
  cloud: { controlPlaneUrl: PLANE },
} satisfies HubOwned & { id: string };

describe('withOwningHub on a docker:hub box', () => {
  it('destroys through the control box, not the local hub that adopted it', async () => {
    expect(await withOwningHub(hubBox, (c) => c.destroy(hubBox.id))).toBe('ok');
    expect(calls).toEqual([`${PLANE}/boxes/b1/destroy`]);
  });

  it.each(['start', 'stop', 'pause', 'resume'] as const)('%s goes there too', async (action) => {
    expect(await withOwningHub(hubBox, (c) => c.lifecycle(hubBox.id, action))).toBe('ok');
    expect(calls).toEqual([`${PLANE}/boxes/b1/${action}`]);
  });

  it('falls back to the local hub when the control box no longer knows it', async () => {
    knownBy = [LOCAL];
    expect(await withOwningHub(hubBox, (c) => c.destroy(hubBox.id))).toBe('ok');
    expect(calls).toEqual([`${PLANE}/boxes/b1/destroy`, `${LOCAL}/boxes/b1/destroy`]);
  });
});

describe('withOwningHub on a locally built box', () => {
  it.each([
    { id: 'b1', provider: 'docker' },
    { id: 'b1', provider: 'remote-docker' },
    { id: 'b1', provider: 'remote-docker', cloud: { controlPlaneUrl: PLANE, hostSeeded: true } },
  ])('stays on the local hub (%o)', async (box) => {
    expect(await withOwningHub(box, (c) => c.destroy(box.id))).toBe('ok');
    expect(calls).toEqual([`${LOCAL}/boxes/b1/destroy`]);
  });
});
