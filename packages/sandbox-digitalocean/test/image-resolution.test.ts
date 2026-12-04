import { describe, expect, it, vi } from 'vitest';
import {
  preparedImageIdFor,
  refNamesPreparedBase,
  resolveImageRef,
  resolvedVariantForImage,
} from '../src/backend.js';
import type { PreparedDigitalOceanState } from '../src/prepared-state.js';

const base = {
  imageId: 100,
  description: 'agentbox-base-abc',
  createdAt: '2026-02-01T00:00:00.000Z',
  contextSha256: 'aaaa',
};
const claude = {
  imageId: 101,
  description: 'agentbox-claude-def',
  createdAt: '2026-02-02T00:00:00.000Z',
  contextSha256: 'cccc',
};

const withVariants: PreparedDigitalOceanState = {
  schema: 3,
  base,
  variants: { '': base, claude },
};
const baseOnly: PreparedDigitalOceanState = { schema: 3, base, variants: { '': base } };

describe('preparedImageIdFor', () => {
  it('picks the variant baked for exactly this agent set', () => {
    expect(preparedImageIdFor(withVariants, { agents: ['claude'] })).toBe(101);
  });

  it('falls back to the agentless base when no variant was baked', () => {
    // THE regression this file exists for. After a base-only `prepare` -- the
    // documented first-run path -- every create must still work: the box boots
    // the base and `ensureAgentInstalled` adds the agent at create. Throwing
    // here (the e2b bug on PR #330) breaks every create for a new user, and a
    // live test never sees it once the variant exists.
    expect(preparedImageIdFor(baseOnly, { agents: ['codex'] })).toBe(100);
  });

  it('picks the base for an agentless create', () => {
    expect(preparedImageIdFor(withVariants, { agents: [] })).toBe(100);
    expect(preparedImageIdFor(withVariants, {})).toBe(100);
  });

  it('is order- and case-insensitive about the agent set', () => {
    const two = {
      ...withVariants,
      variants: { ...withVariants.variants, 'claude,codex': { ...claude, imageId: 102 } },
    };
    expect(preparedImageIdFor(two, { agents: ['codex', 'claude'] })).toBe(102);
  });

  it('returns undefined when nothing is prepared at all, so the caller can throw its hint', () => {
    expect(preparedImageIdFor({ schema: 3 }, { agents: ['claude'] })).toBeUndefined();
    expect(preparedImageIdFor(null, { agents: [] })).toBeUndefined();
  });
});

describe('refNamesPreparedBase', () => {
  it('treats the pinned base description as "no explicit choice"', () => {
    // Every bake pins `box.imageDigitalocean` to the base's own name, so by
    // create time the ref usually names our base. Without this the pin silently
    // defeats variant selection and every box boots the agentless base.
    expect(refNamesPreparedBase(withVariants, { image: 'agentbox-base-abc' })).toBe(true);
    expect(refNamesPreparedBase(withVariants, { image: '100' })).toBe(true);
  });

  it('lets a real choice win', () => {
    expect(refNamesPreparedBase(withVariants, { image: 'ubuntu-24-04-x64' })).toBe(false);
    expect(refNamesPreparedBase(withVariants, { image: 'my-checkpoint' })).toBe(false);
  });

  it('never overrides an explicit snapshot — a checkpoint carries its own agents', () => {
    expect(
      refNamesPreparedBase(withVariants, {
        snapshot: 'agentbox-base-abc',
        image: 'agentbox-base-abc',
      }),
    ).toBe(false);
  });

  it('is false when nothing is prepared', () => {
    expect(refNamesPreparedBase({ schema: 3 }, { image: 'agentbox-base-abc' })).toBe(false);
  });
});

describe('resolvedVariantForImage', () => {
  it('reports the base when a claude create fell back to it', () => {
    // The whole point. `agentbox claude` on a base-only account resolves the
    // BASE, so a cross-region error must say "base snapshot" and suggest
    // re-baking the base -- not name a claude snapshot nobody has baked and
    // suggest `--agents claude`, which cannot place one in the target region.
    const resolved = preparedImageIdFor(baseOnly, { agents: ['claude'] });
    expect(resolved).toBe(100);
    expect(resolvedVariantForImage(baseOnly, resolved!)).toBe('');
  });

  it('reports the variant when one was actually baked', () => {
    const resolved = preparedImageIdFor(withVariants, { agents: ['claude'] });
    expect(resolved).toBe(101);
    expect(resolvedVariantForImage(withVariants, resolved!)).toBe('claude');
  });

  it('returns undefined for an id we never baked (a checkpoint, a stock slug)', () => {
    // Absent, not '' -- an unknown id must not be described as the base.
    expect(resolvedVariantForImage(withVariants, 999)).toBeUndefined();
    expect(resolvedVariantForImage(withVariants, 'ubuntu-24-04-x64')).toBeUndefined();
  });
});

describe('resolveImageRef', () => {
  const snapshots = [{ id: '555', name: 'agentbox-ckpt-abc_proj-one' }];
  const fakeClient = (slugs: string[] = [], liveIds: string[] = ['100', '101']) => ({
    listSnapshots: vi.fn(async () => snapshots as never),
    getSnapshot: vi.fn(async (id: string) => (liveIds.includes(id) ? ({ id } as never) : null)),
    getImageBySlug: vi.fn(async (slug: string) => (slugs.includes(slug) ? { id: 1, slug } : null)),
  });
  const deps = { readPrepared: () => withVariants, ensureBase: async () => undefined };

  it('boots the current base for a stale pinned base name, with a warning naming the pin', async () => {
    // The 422 this exists for: the client's config still pins an older base
    // that a bake on the control box replaced. That name must never reach the
    // droplet API as a slug.
    const c = fakeClient();
    const logs: string[] = [];
    const out = await resolveImageRef(
      c,
      { name: 'b', image: 'agentbox-base-mwuf2tvw', onLog: (l: string) => logs.push(l) } as never,
      deps,
    );
    expect(out).toBe(100);
    expect(c.getImageBySlug).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/agentbox-base-mwuf2tvw/);
    expect(logs.join('\n')).toMatch(/config unset box\.imageDigitalocean/);
    expect(logs.join('\n')).toMatch(/current base 'agentbox-base-abc' \(id 100\) instead/);
  });

  it('still picks the agent variant when the stale pin resolves to our base', async () => {
    const out = await resolveImageRef(
      fakeClient(),
      { name: 'b', image: 'agentbox-base-old', agents: ['claude'] } as never,
      deps,
    );
    expect(out).toBe(101);
  });

  it('resolves a checkpoint snapshot by name', async () => {
    const out = await resolveImageRef(
      fakeClient(),
      { name: 'b', snapshot: 'agentbox-ckpt-abc_proj-one' } as never,
      deps,
    );
    expect(out).toBe(555);
  });

  it('fails naming a missing checkpoint instead of sending it as a slug', async () => {
    await expect(
      resolveImageRef(fakeClient(), { name: 'b', snapshot: 'agentbox-ckpt-gone' } as never, deps),
    ).rejects.toThrow(/snapshot 'agentbox-ckpt-gone' not found/);
  });

  it('passes a real stock slug through', async () => {
    const out = await resolveImageRef(
      fakeClient(['ubuntu-24-04-x64']),
      { name: 'b', image: 'ubuntu-24-04-x64' } as never,
      deps,
    );
    expect(out).toBe('ubuntu-24-04-x64');
  });

  it('fails naming an unknown ref that is neither ours nor a slug', async () => {
    await expect(
      resolveImageRef(fakeClient(), { name: 'b', image: 'my-typo' } as never, deps),
    ).rejects.toThrow(/image 'my-typo' not found/);
  });

  it('fails naming the prepared snapshot when it was deleted too, not with a 422', async () => {
    // The prepared record can be as stale as the pin (a hub bake replaced and
    // deleted the base this machine last recorded).
    await expect(
      resolveImageRef(fakeClient([], []), { name: 'b', image: 'agentbox-base' } as never, deps),
    ).rejects.toThrow(/prepared snapshot 'agentbox-base-abc' \(id 100\) no longer exists/);
  });

  it('a gone agent variant names the command that bakes that variant', async () => {
    await expect(
      resolveImageRef(
        fakeClient([], ['100']),
        { name: 'b', image: 'agentbox-base', agents: ['claude'] } as never,
        deps,
      ),
    ).rejects.toThrow(/`agentbox prepare --provider digitalocean --agents claude`/);
  });

  it('names the variant it actually boots in the stale-pin warning', async () => {
    const logs: string[] = [];
    await resolveImageRef(
      fakeClient(),
      {
        name: 'b',
        image: 'agentbox-base-old',
        agents: ['claude'],
        onLog: (l: string) => logs.push(l),
      } as never,
      deps,
    );
    expect(logs.join('\n')).toMatch(/agentbox-claude-def/);
  });
});
