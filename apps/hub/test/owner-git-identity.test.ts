import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  boxCreateGitIdentity,
  boxGitIdentityArgv,
  describeUserGitIdentity,
  gitIdentityPath,
  readUserGitIdentity,
  reassignBoxGitIdentity,
  writeUserGitIdentity,
  type OwnerIdentityDeps,
} from '../app/(user)/lib/git-identity';

const ADA = { name: 'Ada', email: 'ada@acme.dev' };
const HUB = { name: 'Hub Owner', email: 'owner@acme.dev', source: 'hub-default' as const };

function deps(over: Partial<OwnerIdentityDeps> = {}): OwnerIdentityDeps {
  return {
    hasUsers: () => true,
    profile: () => Promise.resolve(null),
    name: (id) => Promise.resolve(id === 'alice' ? 'Alice' : id === 'bob' ? 'Bob' : undefined),
    noreply: (id) =>
      Promise.resolve(id === 'alice' ? '11+alice-gh@users.noreply.github.com' : undefined),
    hubDefault: () => Promise.resolve(HUB),
    ...over,
  };
}

describe("a box's commit identity on a hub with users", () => {
  it("is the owner's profile when they set one", async () => {
    const id = await boxCreateGitIdentity(
      undefined,
      { ownerUserId: 'alice', createdByUserId: 'bob' },
      deps({ profile: (u) => Promise.resolve(u === 'alice' ? ADA : null) }),
    );
    expect(id).toEqual({ ...ADA, source: 'owner-profile' });
  });

  it("is the owner's name with their GitHub noreply when the profile is empty", async () => {
    expect(await boxCreateGitIdentity(undefined, { ownerUserId: 'alice' }, deps())).toEqual({
      name: 'Alice',
      email: '11+alice-gh@users.noreply.github.com',
      source: 'owner-github',
    });
  });

  it("never the requester's identity when someone else asked", async () => {
    // Bob's PC sends Bob's git config; the box is Alice's.
    const id = await boxCreateGitIdentity(
      { name: 'Bob', email: 'bob@acme.dev' },
      { ownerUserId: 'alice', createdByUserId: 'bob' },
      deps(),
    );
    expect(id?.email).toBe('11+alice-gh@users.noreply.github.com');
  });

  it("is the request's when the owner asked themselves", async () => {
    const id = await boxCreateGitIdentity(
      ADA,
      { ownerUserId: 'alice', createdByUserId: 'alice' },
      deps(),
    );
    expect(id).toEqual({ ...ADA, source: 'request' });
  });

  it('never the hub default, the machine config or the fallback: the create fails naming the owner', async () => {
    const hubDefault = vi.fn(() => Promise.resolve(HUB));
    await expect(
      boxCreateGitIdentity(undefined, { ownerUserId: 'bob' }, deps({ hubDefault })),
    ).rejects.toThrow(/no git identity for Bob, the box's owner/);
    expect(hubDefault).not.toHaveBeenCalled();
  });

  it('a hub without users, or a box without owner, keeps the old order', async () => {
    expect(
      await boxCreateGitIdentity(
        undefined,
        { ownerUserId: 'bob' },
        deps({ hasUsers: () => false }),
      ),
    ).toEqual(HUB);
    expect(await boxCreateGitIdentity(undefined, {}, deps())).toEqual(HUB);
  });
});

describe('the per-user identity store', () => {
  it('writes 0600 and reads back; null clears', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gid-'));
    await writeUserGitIdentity('u1', ADA, dir);
    expect(await readUserGitIdentity('u1', dir)).toEqual(ADA);
    expect(statSync(gitIdentityPath('u1', dir)).mode & 0o777).toBe(0o600);
    await writeUserGitIdentity('u1', null, dir);
    expect(await readUserGitIdentity('u1', dir)).toBeNull();
    expect(() => gitIdentityPath('../x', dir)).toThrow();
  });
});

describe('the reassign step', () => {
  it("writes the NEW owner's identity into the box as author and committer", async () => {
    const exec = vi.fn(() => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }));
    const id = await reassignBoxGitIdentity({ newOwnerUserId: 'alice', exec, deps: deps() });
    expect(id.source).toBe('owner-github');
    expect(exec).toHaveBeenCalledWith(boxGitIdentityArgv(id));
    expect(boxGitIdentityArgv(id).slice(-2)).toEqual([
      'Alice',
      '11+alice-gh@users.noreply.github.com',
    ]);
  });

  it('stops, naming the new owner, when they have no identity', async () => {
    const exec = vi.fn();
    await expect(
      reassignBoxGitIdentity({ newOwnerUserId: 'bob', exec, deps: deps() }),
    ).rejects.toThrow(/Bob/);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("a person's identity as their profile reports it", () => {
  it('is null when nothing resolves: an identity they lack, not a failure', async () => {
    expect(await describeUserGitIdentity('bob', deps())).toEqual({
      identity: null,
      effective: null,
    });
  });

  it('is the profile identity when they set one', async () => {
    const r = await describeUserGitIdentity(
      'alice',
      deps({ profile: (u) => Promise.resolve(u === 'alice' ? ADA : null) }),
    );
    expect(r).toEqual({ identity: ADA, effective: { ...ADA, source: 'owner-profile' } });
  });

  it('throws when a lookup fails, so a reader can say unavailable', async () => {
    await expect(
      describeUserGitIdentity(
        'alice',
        deps({ noreply: () => Promise.reject(new Error('db down')) }),
      ),
    ).rejects.toThrow('db down');
  });
});
