// A person's own skills and the team library: who may add a version, who
// moves a skill into the team library, and which skills a box's owner gets.
import { describe, expect, it } from 'vitest';
import { writeTar } from '@agentbox/sandbox-core';
import { previewSkillSet } from '../app/(skills)/lib/skill-bindings';
import { createSkillProposals } from '../app/(skills)/lib/skill-proposals';
import { reassignBoxSkills } from '../app/(skills)/lib/skill-reassign';
import {
  discardSkill,
  importSkill,
  listSkills,
  publishSkillToTeam,
  readSkillMeta,
  SkillsError,
  withdrawTeamRequest,
  type SkillWriter,
  type SkillsStore,
} from '../app/(skills)/lib/skills';
import { memStore } from './_skills-mem-store';
import { fixtureBody, fixtureSha } from './_skill-tar';

const A: SkillWriter = { userId: 'user-a', admin: false };
const B: SkillWriter = { userId: 'user-b', admin: false };
const ADMIN: SkillWriter = { userId: 'user-admin', admin: true };
const OPERATOR: SkillWriter = { userId: null, admin: true };

function put(store: SkillsStore, name: string, v: string, writer?: SkillWriter) {
  return importSkill(store, {
    name,
    meta: { sha256: fixtureSha(v), description: name, size: 1, files: 1 },
    body: fixtureBody(v),
    ...(writer ? { writer } : {}),
  });
}

async function refusal(p: Promise<unknown>): Promise<Record<string, unknown> | undefined> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SkillsError);
    expect((err as SkillsError).code).toBe('conflict');
    return (err as SkillsError).details;
  }
  throw new Error('expected a refusal');
}

describe('skill owners', () => {
  it('a member’s new skill is their own; an admin or an operator key adds a team skill', async () => {
    const store = memStore();
    await put(store, 'mine', 'a', A);
    await put(store, 'shared', 'b', OPERATOR);
    await put(store, 'old', 'c');
    await put(store, 'seeded', 'd', ADMIN);
    expect((await readSkillMeta(store, 'seeded'))?.userId).toBeUndefined();
    expect((await readSkillMeta(store, 'mine'))?.userId).toBe('user-a');
    expect((await readSkillMeta(store, 'shared'))?.userId).toBeUndefined();
    expect((await readSkillMeta(store, 'old'))?.userId).toBeUndefined();
    const rows = (await listSkills(store)).skills;
    expect(rows.find((r) => r.name === 'mine')?.owner).toEqual({ id: 'user-a', name: 'user-a' });
    expect(rows.find((r) => r.name === 'shared')?.owner).toBeUndefined();
  });

  it('only the owner or an admin adds a version of a person’s skill', async () => {
    const store = memStore();
    await put(store, 'mine', 'a', A);
    expect(await refusal(put(store, 'mine', 'b', B))).toEqual({
      reason: 'owned',
      owner: 'user-a',
    });
    await put(store, 'mine', 'b', A);
    await put(store, 'mine', 'c', ADMIN);
    // A version keeps the skill its owner's, whoever added it.
    expect((await readSkillMeta(store, 'mine'))?.userId).toBe('user-a');
  });

  it('a team skill is an admin’s to change', async () => {
    const store = memStore();
    await put(store, 'shared', 'a', OPERATOR);
    expect(await refusal(put(store, 'shared', 'b', A))).toEqual({ reason: 'team' });
    expect(await refusal(discardSkill(store, 'shared', A))).toEqual({ reason: 'team' });
    await put(store, 'shared', 'b', ADMIN);
    expect((await readSkillMeta(store, 'shared'))?.userId).toBeUndefined();
  });

  it('a member discards only their own skill', async () => {
    const store = memStore();
    await put(store, 'mine', 'a', A);
    expect(await refusal(discardSkill(store, 'mine', B))).toMatchObject({ reason: 'owned' });
    expect(await discardSkill(store, 'mine', A)).toEqual({ removed: 2 });
  });

  it('the owner asks, an admin moves it into the team library', async () => {
    const store = memStore();
    await put(store, 'mine', 'a', A);
    expect(await refusal(publishSkillToTeam(store, 'mine', B))).toMatchObject({
      reason: 'owned',
    });
    const asked = await publishSkillToTeam(store, 'mine', A, new Date('2026-12-03T10:00:00Z'));
    expect(asked.result).toBe('requested');
    expect(asked.skill.teamRequest).toEqual({ at: '2026-12-03T10:00:00.000Z' });
    expect((await publishSkillToTeam(store, 'mine', A)).result).toBe('unchanged');
    // Withdrawn by its owner, then asked again and approved.
    expect((await withdrawTeamRequest(store, 'mine', A)).result).toBe('withdrawn');
    await publishSkillToTeam(store, 'mine', A);
    const done = await publishSkillToTeam(store, 'mine', ADMIN);
    expect(done.result).toBe('published');
    expect(done.skill.owner).toBeUndefined();
    expect(done.skill.teamRequest).toBeUndefined();
    const meta = await readSkillMeta(store, 'mine');
    expect(meta?.userId).toBeUndefined();
    expect(meta?.teamRequest).toBeUndefined();
    // Now a team skill: its former owner no longer changes it alone.
    expect(await refusal(put(store, 'mine', 'b', A))).toEqual({ reason: 'team' });
  });

  it('a box’s preview holds the team skills and its owner’s own only', async () => {
    const store = memStore();
    await put(store, 'team-one', 'a', OPERATOR);
    await put(store, 'alice', 'b', A);
    await put(store, 'bob', 'c', B);
    const names = async (owner?: string) =>
      (await previewSkillSet(store, owner ? { ownerUserId: owner } : {})).skills
        .map((s) => s.name)
        .sort();
    expect(await names('user-a')).toEqual(['alice', 'team-one']);
    expect(await names('user-b')).toEqual(['bob', 'team-one']);
    expect(await names()).toEqual(['team-one']);
  });
});

describe('reassign step', () => {
  it('syncs the box, and fails only when its sync failed', async () => {
    const calls: string[][] = [];
    const ok = await reassignBoxSkills(
      {
        syncSkillBoxes: async ({ boxIds }) => {
          calls.push(boxIds);
          return [{ boxId: boxIds[0]!, status: 'synced', detail: '1 installed, 1 removed' }];
        },
      },
      'box-1',
    );
    expect(calls).toEqual([['box-1']]);
    expect(ok).toEqual({ status: 'done', detail: '1 installed, 1 removed' });
    const stopped = await reassignBoxSkills(
      { syncSkillBoxes: async () => [{ boxId: 'box-1', status: 'not-running' }] },
      'box-1',
    );
    expect(stopped.status).toBe('done');
    const failed = await reassignBoxSkills(
      { syncSkillBoxes: async () => [{ boxId: 'box-1', status: 'failed', detail: 'timed out' }] },
      'box-1',
    );
    expect(failed).toEqual({ status: 'failed', detail: 'timed out' });
  });
});

describe('box proposals', () => {
  const tarOf = (name: string, body: string): Buffer =>
    writeTar([
      {
        path: 'SKILL.md',
        mode: 0o644,
        data: Buffer.from(`---\nname: ${name}\ndescription: d\n---\n${body}\n`),
      },
    ]);

  it("refuses a box's proposal over another person's skill, and gives a new one to the box's owner", async () => {
    const store = memStore();
    await put(store, 'bobs', 'a', B);
    const proposals = createSkillProposals({
      store,
      approve: () => Promise.resolve(true),
      ownerOf: async (boxId) => (boxId === 'box-a' ? 'user-a' : null),
      changed: () => undefined,
    });
    const box = { id: 'box-a', name: 'a' };
    await expect(
      proposals.propose({ name: 'bobs', tarball: tarOf('bobs', 'mine now'), box }),
    ).rejects.toThrow(/cannot use/);
    expect((await readSkillMeta(store, 'bobs'))?.userId).toBe('user-b');
    const r = await proposals.propose({ name: 'fresh', tarball: tarOf('fresh', 'x'), box });
    expect(r.status).toBe('pending');
    // The approval resolves at once; its import runs right after.
    await new Promise((res) => setTimeout(res, 50));
    expect((await readSkillMeta(store, 'fresh'))?.userId).toBe('user-a');
  });
});
