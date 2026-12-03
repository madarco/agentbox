import { describe, expect, it, vi } from 'vitest';
import type { BoxRecord } from '@agentbox/core';
import { assignSteps, type AssignDeps, type AssignStepContext } from '../app/(boxes)/lib/assign';
import { gitIdentityAssignStep } from '../app/(user)/lib/assign-git-identity';
import type { OwnerIdentityDeps } from '../app/(user)/lib/git-identity';

const record = { id: 'b1', name: 'b1' } as BoxRecord;
const ctx: AssignStepContext = {
  boxId: 'b1',
  tenant: { organizationId: 'org_default', teamId: null },
  record,
  from: 'alice',
  to: 'bob',
  by: 'bob',
  jobId: 'assign-1',
};
const identity: OwnerIdentityDeps = {
  hasUsers: () => true,
  profile: () => Promise.resolve(null),
  name: (id) => Promise.resolve(id === 'bob' ? 'Bob' : 'Carol'),
  noreply: (id) => Promise.resolve(id === 'bob' ? '7+bob@users.noreply.github.com' : undefined),
};
const deps = (execInBox: AssignDeps['execInBox']): AssignDeps =>
  ({ execInBox }) as unknown as AssignDeps;

describe('the git identity step of a reassign', () => {
  it('is registered with every reassign, after the built-in steps', () => {
    const names = assignSteps().map((s) => s.name);
    expect(names).toContain('git-identity');
    expect(names.indexOf('git-identity')).toBeGreaterThan(names.indexOf('owner'));
  });

  it("writes the NEW owner's identity into the box", async () => {
    const exec = vi.fn(() => Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }));
    const note = await gitIdentityAssignStep({ hasUsers: () => true, identity }).run(
      ctx,
      deps(exec),
    );
    expect(note).toBe('commits as Bob <7+bob@users.noreply.github.com>');
    expect(exec).toHaveBeenCalledWith(record, [
      'bash',
      '-lc',
      'git config --global user.name "$1" && git config --global user.email "$2"',
      'bash',
      'Bob',
      '7+bob@users.noreply.github.com',
    ]);
  });

  it('fails the reassign, naming the new owner, when they have no identity', async () => {
    const exec = vi.fn();
    await expect(
      gitIdentityAssignStep({ hasUsers: () => true, identity }).run(
        { ...ctx, to: 'carol' },
        deps(exec),
      ),
    ).rejects.toThrow(/no git identity for Carol/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('says so when the box is not running, instead of leaving the old identity silently', async () => {
    await expect(
      gitIdentityAssignStep({ hasUsers: () => true, identity }).run(
        ctx,
        deps(async () => null),
      ),
    ).rejects.toThrow(/not running.*previous owner/);
  });

  it('does nothing on a hub without users', async () => {
    const exec = vi.fn();
    expect(await gitIdentityAssignStep({ hasUsers: () => false }).run(ctx, deps(exec))).toMatch(
      /no users/,
    );
    expect(exec).not.toHaveBeenCalled();
  });
});
