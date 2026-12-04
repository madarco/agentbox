import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoxRecord } from '@agentbox/core';
import { writeBoxInstructions } from '@agentbox/sandbox-core';
import { assignSteps, type AssignDeps, type AssignStepContext } from '../app/(boxes)/lib/assign';
import '../app/(user)/lib/assign-box-instructions';
import {
  boxInstructionsAssignStep,
  describeBoxInstructions,
  setBoxInstructions,
  writeOwnerInstructionsIntoBox,
} from '../app/(user)/lib/box-instructions';

const b64 = (t: string) => Buffer.from(t).toString('base64');
const ok = { exitCode: 0, stdout: 'agentbox-box-instructions: claude=set\n', stderr: '' };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'abx-hub-bi-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('whose box instructions a request edits', () => {
  const users = { hasUsers: () => true, firstOwner: async () => 'owner1' };

  it("is the caller's own on a hub with users, never another person's", async () => {
    await setBoxInstructions({ userId: 'alice' }, 'alice text', { ...users, dir });
    await setBoxInstructions({ userId: 'bob' }, 'bob text', { ...users, dir });
    expect(await describeBoxInstructions({ userId: 'alice' }, { ...users, dir })).toEqual({
      text: 'alice text',
      scope: 'user',
      maxBytes: 16384,
    });
    expect((await describeBoxInstructions({ userId: 'bob' }, { ...users, dir })).text).toBe(
      'bob text',
    );
  });

  it('the API key and the hub token act for the first owner', async () => {
    await setBoxInstructions({ userId: null }, 'operator text', { ...users, dir });
    expect((await describeBoxInstructions({ userId: 'owner1' }, { ...users, dir })).text).toBe(
      'operator text',
    );
  });

  it('a hub without users has one text', async () => {
    const none = { hasUsers: () => false, dir };
    const v = await setBoxInstructions({ userId: null }, '- one rule', none);
    expect(v).toEqual({ text: '- one rule', scope: 'hub', maxBytes: 16384 });
  });

  it('refuses text over the cap and clears on null', async () => {
    await expect(
      setBoxInstructions({ userId: 'alice' }, 'x'.repeat(16 * 1024 + 1), { ...users, dir }),
    ).rejects.toMatchObject({ name: 'BoxInstructionsError', code: 'invalid_request' });
    await setBoxInstructions({ userId: 'alice' }, 'x', { ...users, dir });
    expect(
      (await setBoxInstructions({ userId: 'alice' }, null, { ...users, dir })).text,
    ).toBeNull();
  });
});

describe('writing the owner text into a box', () => {
  it("writes the box owner's text, whoever asks", async () => {
    await writeBoxInstructions('alice', 'alice text', dir);
    await writeBoxInstructions('bob', 'bob text', dir);
    const exec = vi.fn(async (_argv: string[]) => ok);
    const r = await writeOwnerInstructionsIntoBox('alice', exec, { hasUsers: () => true, dir });
    expect(r.status).toBe('applied');
    const script = exec.mock.calls[0]?.[0][2] ?? '';
    expect(script).toContain(b64('alice text'));
    expect(script).not.toContain(b64('bob text'));
  });

  it('an ownerless box on a hub with users gets none, not the hub-wide text', async () => {
    await writeBoxInstructions(null, 'hub text', dir);
    const exec = vi.fn(async (_argv: string[]) => ok);
    await writeOwnerInstructionsIntoBox(null, exec, { hasUsers: () => true, dir });
    expect(exec.mock.calls[0]?.[0][2]).not.toContain(b64('hub text'));
  });

  it('says so when the box is not running', async () => {
    const r = await writeOwnerInstructionsIntoBox('alice', async () => null, { dir });
    expect(r.status).toBe('not-running');
  });
});

describe('the box-instructions step of a reassign', () => {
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
  const deps = (execInBox: AssignDeps['execInBox']): AssignDeps =>
    ({ execInBox }) as unknown as AssignDeps;

  it('is registered after the git identity step', () => {
    const names = assignSteps().map((s) => s.name);
    expect(names).toContain('box-instructions');
    expect(names.indexOf('box-instructions')).toBeGreaterThan(names.indexOf('owner'));
  });

  it("swaps the box onto the NEW owner's text", async () => {
    await writeBoxInstructions('alice', 'alice text', dir);
    await writeBoxInstructions('bob', 'bob text', dir);
    const exec = vi.fn(async () => ok);
    const note = await boxInstructionsAssignStep({ dir, hasUsers: () => true }).run(
      ctx,
      deps(exec),
    );
    expect(note).toBe("the new owner's instructions");
    const argv = (exec.mock.calls[0] as unknown as [BoxRecord, string[]])[1];
    expect(argv[2]).toContain(b64('bob text'));
    expect(argv[2]).not.toContain(b64('alice text'));
  });

  it("removes the previous owner's when the new owner has none", async () => {
    await writeBoxInstructions('alice', 'alice text', dir);
    const exec = vi.fn(async () => ok);
    expect(
      await boxInstructionsAssignStep({ dir, hasUsers: () => true }).run(ctx, deps(exec)),
    ).toMatch(/removed any/);
    const argv = (exec.mock.calls[0] as unknown as [BoxRecord, string[]])[1];
    expect(argv[2]).toContain(`"$P" ''`);
  });

  it('leaves the box alone on a hub without users', async () => {
    const exec = vi.fn(async () => ok);
    expect(
      await boxInstructionsAssignStep({ dir, hasUsers: () => false }).run(ctx, deps(exec)),
    ).toMatch(/no users/);
    expect(exec).not.toHaveBeenCalled();
  });

  it('stops the reassign when the box is not running', async () => {
    await expect(
      boxInstructionsAssignStep({ dir, hasUsers: () => true }).run(
        ctx,
        deps(async () => null),
      ),
    ).rejects.toThrow(/not running.*previous owner's instructions/);
  });
});
