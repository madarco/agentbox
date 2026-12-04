import { describe, expect, it, vi } from 'vitest';
import { resolveImageId } from '../src/backend.js';
import type { PreparedHetznerState } from '../src/prepared-state.js';

const base = {
  imageId: 100,
  description: 'agentbox-base-abc',
  createdAt: '2026-02-01T00:00:00.000Z',
};
const claude = {
  imageId: 101,
  description: 'agentbox-claude-def',
  createdAt: '2026-02-02T00:00:00.000Z',
};
const prepared = {
  schema: 3,
  base,
  variants: { '': base, claude },
} as unknown as PreparedHetznerState;

const deps = { readPrepared: () => prepared, ensureBase: async () => undefined };

function fakeClient(opts: { systemImages?: string[]; liveIds?: number[] } = {}) {
  const live = opts.liveIds ?? [100, 101];
  return {
    getImage: vi.fn(async (id: number) => (live.includes(id) ? ({ id } as never) : null)),
    listImages: vi.fn(async (q?: { type?: string; name?: string }) => {
      if (q?.type === 'snapshot') {
        return [{ id: 555, description: 'agentbox-ckpt-abc_proj-one' }] as never;
      }
      return (opts.systemImages ?? [])
        .filter((n) => n === q?.name)
        .map((n) => ({ id: 1, name: n })) as never;
    }),
  };
}

describe('hetzner resolveImageId', () => {
  it('boots the pinned current base by description', async () => {
    expect(await resolveImageId(fakeClient(), { image: 'agentbox-base-abc' } as never, deps)).toBe(
      100,
    );
  });

  it('boots the current base for a stale pinned base name, with a warning naming the pin', async () => {
    // A bake on another machine (the control box hub) replaced the base without
    // re-pinning this machine's `box.imageHetzner`. That name must not reach the
    // server create as a stock image name.
    const logs: string[] = [];
    const out = await resolveImageId(
      fakeClient(),
      { image: 'agentbox-base-gone', onLog: (l: string) => logs.push(l) } as never,
      deps,
    );
    expect(out).toBe(100);
    expect(logs.join('\n')).toMatch(/agentbox-base-gone/);
    expect(logs.join('\n')).toMatch(/config unset box\.imageHetzner/);
  });

  it('keeps variant selection on the stale-pin path', async () => {
    expect(
      await resolveImageId(
        fakeClient(),
        { image: 'agentbox-base-gone', agents: ['claude'] } as never,
        deps,
      ),
    ).toBe(101);
  });

  it('resolves a checkpoint by description and fails naming a missing one', async () => {
    expect(
      await resolveImageId(fakeClient(), { snapshot: 'agentbox-ckpt-abc_proj-one' } as never, deps),
    ).toBe(555);
    await expect(
      resolveImageId(fakeClient(), { snapshot: 'agentbox-ckpt-gone' } as never, deps),
    ).rejects.toThrow(/snapshot 'agentbox-ckpt-gone' not found/);
  });

  it('passes a real stock image through and fails naming an unknown one', async () => {
    const c = fakeClient({ systemImages: ['ubuntu-24.04'] });
    expect(await resolveImageId(c, { image: 'ubuntu-24.04' } as never, deps)).toBe('ubuntu-24.04');
    await expect(resolveImageId(c, { image: 'ubuntu-typo' } as never, deps)).rejects.toThrow(
      /image 'ubuntu-typo' not found/,
    );
  });

  it('fails naming the prepared snapshot when it was deleted too', async () => {
    await expect(
      resolveImageId(fakeClient({ liveIds: [] }), { image: 'agentbox-base' } as never, deps),
    ).rejects.toThrow(/prepared snapshot 'agentbox-base-abc' \(id 100\) no\s+longer exists/);
  });

  it('a gone agent variant names the command that bakes that variant', async () => {
    await expect(
      resolveImageId(
        fakeClient({ liveIds: [100] }),
        { image: 'agentbox-base', agents: ['claude'] } as never,
        deps,
      ),
    ).rejects.toThrow(/`agentbox prepare --provider hetzner --agents claude`/);
  });

  it('asks for deprecated stock images too (still bootable)', async () => {
    const c = fakeClient({ systemImages: ['ubuntu-20.04'] });
    await resolveImageId(c, { image: 'ubuntu-20.04' } as never, deps);
    expect(c.listImages).toHaveBeenCalledWith({ name: 'ubuntu-20.04', include_deprecated: true });
  });
});
