import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adoptHubWideBoxInstructions,
  applyOwnerBoxInstructions,
  boxInstructionsForOwner,
  boxInstructionsPath,
  readBoxInstructions,
  writeBoxInstructions,
} from '../src/box-instructions-store.js';

describe('box instructions store', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'abx-bis-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps one file per person and one for a hub without users', async () => {
    expect(boxInstructionsPath('u1', dir)).toBe(join(dir, 'users', 'u1', 'box-instructions.md'));
    expect(boxInstructionsPath(null, dir)).toBe(join(dir, 'box-instructions.md'));
    expect(() => boxInstructionsPath('../x', dir)).toThrow();
  });

  it('writes 0600, reads back normalized, deletes on null', async () => {
    await writeBoxInstructions('u1', '  - never push to main\r\n', dir);
    expect(statSync(boxInstructionsPath('u1', dir)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'users', 'u1')).mode & 0o777).toBe(0o700);
    expect(await readBoxInstructions('u1', dir)).toBe('- never push to main');
    await writeBoxInstructions('u1', null, dir);
    expect(await readBoxInstructions('u1', dir)).toBeNull();
  });

  it('refuses text that does not pass the check', async () => {
    await expect(writeBoxInstructions('u1', 'x'.repeat(20_000), dir)).rejects.toThrow(/16 KiB/);
  });

  it("gives a box its owner's text and never anyone else's", async () => {
    await writeBoxInstructions('alice', 'alice rules', dir);
    await writeBoxInstructions('bob', 'bob rules', dir);
    await writeBoxInstructions(null, 'hub rules', dir);
    expect(await boxInstructionsForOwner({ ownerUserId: 'alice' }, dir)).toBe('alice rules');
    expect(await boxInstructionsForOwner({ ownerUserId: 'bob' }, dir)).toBe('bob rules');
    // An owner with no text gets none, not the hub-wide text.
    expect(await boxInstructionsForOwner({ ownerUserId: 'carol' }, dir)).toBeNull();
    // A box with no owner: the hub-wide text, unless the hub is known to have users.
    expect(await boxInstructionsForOwner({}, dir)).toBe('hub rules');
    expect(await boxInstructionsForOwner({ hasUsers: true }, dir)).toBeNull();
    expect(await boxInstructionsForOwner({ ownerUserId: '../alice' }, dir)).toBeNull();
  });

  it("applies the owner's text through exec, and strips when the owner has none", async () => {
    await writeBoxInstructions('alice', 'alice rules', dir);
    await writeBoxInstructions('bob', 'bob rules', dir);
    const scripts: string[] = [];
    const exec = async (argv: string[]) => {
      scripts.push(argv[2] ?? '');
      return { exitCode: 0, stdout: 'agentbox-box-instructions: claude=set\n', stderr: '' };
    };
    const logs: string[] = [];
    await applyOwnerBoxInstructions({ exec, ownerUserId: 'alice', log: (l) => logs.push(l), dir });
    await applyOwnerBoxInstructions({ exec, ownerUserId: 'carol', log: (l) => logs.push(l), dir });
    const b64 = (t: string) => Buffer.from(t).toString('base64');
    expect(scripts[0]).toContain(b64('alice rules'));
    expect(scripts[0]).not.toContain(b64('bob rules'));
    // Carol has none: the script still runs, with an empty text, so a block a
    // checkpoint carried from someone else's box is removed.
    expect(scripts).toHaveLength(2);
    expect(scripts[1]).toContain(`"$P" ''`);
    expect(logs[0]).toMatch(/applied the owner's/);
  });

  it('never fails the create', async () => {
    const logs: string[] = [];
    await applyOwnerBoxInstructions({
      exec: async () => ({ exitCode: 127, stdout: '', stderr: 'node not found' }),
      log: (l) => logs.push(l),
      dir,
    });
    expect(logs[0]).toMatch(/not applied \(continuing\): .*node not found/);
  });

  it('hands a pre-users hub-wide text to the first owner, never over their own', async () => {
    await writeBoxInstructions(null, 'old hub text', dir);
    expect(await adoptHubWideBoxInstructions('owner1', dir)).toBe('adopted');
    expect(await readBoxInstructions('owner1', dir)).toBe('old hub text');
    expect(await boxInstructionsForOwner({}, dir)).toBeNull();
    await writeBoxInstructions(null, 'older', dir);
    expect(await adoptHubWideBoxInstructions('owner1', dir)).toBe('dropped');
    expect(await readBoxInstructions('owner1', dir)).toBe('old hub text');
    expect(await adoptHubWideBoxInstructions('owner1', dir)).toBeNull();
  });
});
