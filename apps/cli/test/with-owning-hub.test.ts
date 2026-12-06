import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HubOwned } from '@agentbox/core';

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

/**
 * `agentbox git` on a box this machine's hub owns, with a control box configured
 * (backlog item 3): the ops went to the control box, which never registered the
 * box, and failed with `box <id> not found`.
 */
describe('git ops route to the hub that owns the box', () => {
  const ops = ['push', 'push-host', 'pull', 'checkout', 'branch'] as const;

  it.each([
    { id: 'b1', provider: 'vz' },
    { id: 'b1', provider: 'docker' },
  ])('$provider: every op goes to the local hub only', async (box) => {
    knownBy = [LOCAL];
    for (const op of ops) {
      expect(
        await withOwningHub(box, async (c) => {
          await c.git(box.id, op, {});
        }),
      ).toBe('ok');
    }
    expect(calls).toEqual(ops.map((op) => `${LOCAL}/boxes/b1/git/${op}`));
  });

  it('a cloud box goes to the control box', async () => {
    knownBy = [PLANE];
    const box = { id: 'b1', provider: 'hetzner' };
    expect(
      await withOwningHub(box, async (c) => {
        await c.git(box.id, 'push', {});
      }),
    ).toBe('ok');
    expect(calls).toEqual([`${PLANE}/boxes/b1/git/push`]);
  });

  it('not-found on both hubs is reported as such, not as success', async () => {
    knownBy = [];
    const box = { id: 'b1', provider: 'vz' };
    expect(
      await withOwningHub(box, async (c) => {
        await c.git(box.id, 'push', {});
      }),
    ).toBe('not-found');
  });
});

describe("a git op's own not-found", () => {
  it('is reported from the owning hub, not retried and called an unknown box', async () => {
    const { onOwningHub } = await import('../src/commands/git.js');
    const { log } = await import('@clack/prompts');
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.endsWith('/health')) return json(200, { ok: true, apiVersion: 'v1' });
      calls.push(url.replace('/api/v1', ''));
      return json(404, { error: { code: 'not_found', message: 'branch nope not found' } });
    });
    const box = { id: 'b1', name: 'lhx', provider: 'vz' } as unknown as Parameters<
      typeof onOwningHub
    >[0];
    await onOwningHub(box, async (c) => {
      await c.git('b1', 'checkout', { branch: 'nope' });
    });
    expect(calls).toEqual([`${LOCAL}/boxes/b1/git/checkout`]);
    expect(vi.mocked(log.error)).toHaveBeenLastCalledWith('branch nope not found');
    process.exitCode = 0;
  });
});
