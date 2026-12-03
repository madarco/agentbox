import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HubApiError } from '../src/control-plane/hub-api-client.js';

const hub = vi.hoisted(() => ({
  answer: (() => Promise.resolve({ ok: true })) as () => Promise<unknown>,
  reachable: true,
  url: undefined as string | undefined,
}));

vi.mock('../src/control-plane/with-hub.js', () => ({
  withHubClientQuiet: async (
    opts: { url?: string },
    fn: (client: { attachCheck: () => Promise<unknown> }) => Promise<unknown>,
  ) => {
    hub.url = opts.url;
    if (!hub.reachable) return { ok: false, error: 'unreachable' };
    return { ok: true, value: await fn({ attachCheck: hub.answer }) };
  },
}));

const { attachVerdict } = await import('../src/lib/attach-gate.js');

const box = { id: 'b1' };

describe('the attach gate', () => {
  beforeEach(() => {
    hub.answer = () => Promise.resolve({ ok: true });
    hub.reachable = true;
  });

  it("lets the owner through, asking the box's own control box, else the configured hub", async () => {
    expect(await attachVerdict(box)).toEqual({ ok: true });
    expect(hub.url).toBeUndefined();
    await attachVerdict({ id: 'b2', cloud: { controlPlaneUrl: 'https://cb.example' } } as never);
    expect(hub.url).toBe('https://cb.example');
  });

  it("stops someone else, with the hub's hint", async () => {
    hub.answer = () =>
      Promise.reject(
        new HubApiError(
          'box b1 is assigned to Ada; run `agentbox assign b1` to take it',
          'not_box_owner',
          403,
        ),
      );
    expect(await attachVerdict(box)).toEqual({
      ok: false,
      code: 'not_box_owner',
      message: 'box b1 is assigned to Ada; run `agentbox assign b1` to take it',
    });
  });

  it('stops while a reassign runs', async () => {
    hub.answer = () => Promise.reject(new HubApiError('being reassigned', 'reassigning', 409));
    expect((await attachVerdict(box)).ok).toBe(false);
  });

  it('lets an attach go ahead when the hub cannot answer', async () => {
    hub.answer = () => Promise.reject(new HubApiError('no route', 'not_found', 404));
    expect(await attachVerdict(box)).toEqual({ ok: true });
    hub.reachable = false;
    expect(await attachVerdict(box)).toEqual({ ok: true });
  });
});
