import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsCustodyStore } from '../src/custody/fs-store.js';
import {
  SKILL_BLOB_CHUNK_BYTES,
  boxSkillsRecordPath,
  parseSkillSelection,
  resolveBoxSkills,
  runSkillsRpc,
  skillContextForRegistration,
} from '../src/skills-rpc.js';

const sha = (c: string): string => c.repeat(64);

/** A library laid out exactly as the hub's `importSkill` writes it. */
async function library(
  skills: { name: string; version: string; bytes: Buffer; userId?: string }[],
) {
  const store = new FsCustodyStore({ root: mkdtempSync(join(tmpdir(), 'skrpc-')) });
  await store.put('skills/.seeded', Buffer.from('{}'));
  for (const s of skills) {
    await store.put(`skills/${s.name}/${s.version}.tar.gz`, s.bytes);
    await store.put(
      `skills/${s.name}/meta.json`,
      Buffer.from(
        JSON.stringify({
          schema: 1,
          name: s.name,
          description: 'd',
          current: s.version,
          updatedAt: new Date().toISOString(),
          ...(s.userId ? { userId: s.userId } : {}),
          versions: [
            {
              sha256: s.version,
              tarballBytes: s.bytes.length,
              tarballSha256: 'x',
              size: 1,
              files: 1,
              uploadedAt: '',
              source: {},
            },
          ],
        }),
      ),
    );
  }
  return store;
}

const parse = (r: { stdout: string }) => JSON.parse(r.stdout) as Record<string, unknown>;

describe('skill selection', () => {
  it('parses only well-formed names and applies include, exclude and none', () => {
    expect(parseSkillSelection({ include: ['a', 'BAD', 3], exclude: ['b'] })).toEqual({
      include: ['a'],
      exclude: ['b'],
    });
    expect(parseSkillSelection({})).toBeUndefined();
    expect(parseSkillSelection('nope')).toBeUndefined();
  });
});

describe('skills.get', () => {
  it('is off without custody or before the first seed', async () => {
    expect(await resolveBoxSkills(null, undefined)).toEqual({ library: false, skills: [] });
    const empty = new FsCustodyStore({ root: mkdtempSync(join(tmpdir(), 'skrpc-')) });
    expect(await resolveBoxSkills(empty, undefined)).toEqual({ library: false, skills: [] });
  });

  it('returns each selected skill at its current version', async () => {
    const store = await library([
      { name: 'one', version: sha('a'), bytes: Buffer.from('tar-one') },
      { name: 'two', version: sha('b'), bytes: Buffer.from('tar-two!') },
    ]);
    expect(await resolveBoxSkills(store, undefined)).toEqual({
      library: true,
      skills: [
        { name: 'one', version: sha('a'), bytes: 7 },
        { name: 'two', version: sha('b'), bytes: 8 },
      ],
    });
    expect(parse(await runSkillsRpc(store, { exclude: ['one'] }, 'skills.get', {}))).toEqual({
      library: true,
      skills: [{ name: 'two', version: sha('b'), bytes: 8 }],
    });
  });
});

describe('skipped skills', () => {
  it('never delivers a skipped skill, even to a box bound or flagged to include it', async () => {
    const store = await library([
      { name: 'one', version: sha('a'), bytes: Buffer.from('tar-one') },
      { name: 'two', version: sha('b'), bytes: Buffer.from('tar-two!') },
    ]);
    await store.put(
      'skills/.skipped.json',
      Buffer.from(JSON.stringify({ schema: 1, skipped: { one: { at: '' } } })),
    );
    await store.put(
      'skills/.bindings.json',
      Buffer.from(
        JSON.stringify({
          schema: 1,
          global: {},
          workspace: {},
          project: {},
          box: { b1: { one: 'include' } },
        }),
      ),
    );
    const only = [{ name: 'two', version: sha('b'), bytes: 8 }];
    expect((await resolveBoxSkills(store, undefined)).skills).toEqual(only);
    expect(
      (await resolveBoxSkills(store, { include: ['one', 'two'] }, { boxId: 'b1' })).skills,
    ).toEqual(only);
    // blob is box-scoped to the resolved set, so a skipped skill can't be read either.
    const r = await runSkillsRpc(store, undefined, 'skills.blob', {
      name: 'one',
      version: sha('a'),
      offset: 0,
    });
    expect(r.exitCode).not.toBe(0);
  });

  it('fails skills.get closed when the skips file is corrupt', async () => {
    const store = await library([{ name: 'one', version: sha('a'), bytes: Buffer.from('x') }]);
    await store.put('skills/.skipped.json', Buffer.from('{broken'));
    const r = await runSkillsRpc(store, undefined, 'skills.get', {}, { boxId: 'b1' });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/skipped\.json can't be read \(not valid JSON\)/);
    // Nothing was recorded as served either.
    expect(await store.get(boxSkillsRecordPath('b1'))).toBeNull();
  });

  it('delivers it again once unskipped', async () => {
    const store = await library([{ name: 'one', version: sha('a'), bytes: Buffer.from('x') }]);
    await store.put(
      'skills/.skipped.json',
      Buffer.from(JSON.stringify({ schema: 1, skipped: {} })),
    );
    expect((await resolveBoxSkills(store, undefined)).skills.map((s) => s.name)).toEqual(['one']);
  });
});

describe('skills.blob', () => {
  it('serves a tarball in bounded chunks that reassemble exactly', async () => {
    const big = Buffer.alloc(SKILL_BLOB_CHUNK_BYTES * 2 + 123, 7);
    big[0] = 1;
    big[big.length - 1] = 9;
    const store = await library([{ name: 'big', version: sha('c'), bytes: big }]);
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const r = parse(
        await runSkillsRpc(store, undefined, 'skills.blob', {
          name: 'big',
          version: sha('c'),
          offset,
        }),
      );
      const data = Buffer.from(r.data as string, 'base64');
      expect(data.length).toBeLessThanOrEqual(SKILL_BLOB_CHUNK_BYTES);
      parts.push(data);
      offset += data.length;
      if (r.eof) break;
    }
    expect(Buffer.concat(parts).equals(big)).toBe(true);
    expect(parts).toHaveLength(3);
  });

  it('refuses a skill outside the box set, a wrong version, and bad params', async () => {
    const store = await library([
      { name: 'one', version: sha('a'), bytes: Buffer.from('x') },
      { name: 'two', version: sha('b'), bytes: Buffer.from('y') },
    ]);
    const blob = (sel: Parameters<typeof runSkillsRpc>[1], p: unknown) =>
      runSkillsRpc(store, sel, 'skills.blob', p);
    expect(
      (await blob({ exclude: ['two'] }, { name: 'two', version: sha('b'), offset: 0 })).exitCode,
    ).toBe(1);
    expect((await blob(undefined, { name: 'one', version: sha('f'), offset: 0 })).exitCode).toBe(1);
    expect((await blob(undefined, { name: '../x', version: sha('a'), offset: 0 })).exitCode).toBe(
      1,
    );
    expect((await blob(undefined, { name: 'one', version: sha('a'), offset: -1 })).exitCode).toBe(
      1,
    );
    expect((await blob(undefined, { name: 'one', version: sha('a'), offset: 0 })).exitCode).toBe(0);
  });
});

describe('served-set record (Phase 5)', () => {
  it('records what skills.get served a box, rewriting only on change', async () => {
    const store = await library([{ name: 'a', version: sha('a'), bytes: Buffer.from('A') }]);
    await runSkillsRpc(store, undefined, 'skills.get', {}, { boxId: 'box1', now: new Date(1000) });
    const first = await store.get(boxSkillsRecordPath('box1'));
    expect(JSON.parse(first!.data.toString('utf8'))).toEqual({
      at: new Date(1000).toISOString(),
      skills: { a: sha('a') },
    });
    await runSkillsRpc(store, undefined, 'skills.get', {}, { boxId: 'box1', now: new Date(2000) });
    const again = await store.get(boxSkillsRecordPath('box1'));
    expect(JSON.parse(again!.data.toString('utf8')).at).toBe(new Date(1000).toISOString());
  });

  it('records nothing without a box id or a library', async () => {
    const store = await library([{ name: 'a', version: sha('a'), bytes: Buffer.from('A') }]);
    await runSkillsRpc(store, undefined, 'skills.get', {});
    await runSkillsRpc(store, undefined, 'skills.get', {}, { boxId: '../x' });
    expect(await store.list('boxes')).toEqual([]);
  });
});

describe('skill bindings in skills.get (Phase 4)', () => {
  const lib = () =>
    library([
      { name: 'alpha', version: sha('a'), bytes: Buffer.from('A') },
      { name: 'beta', version: sha('b'), bytes: Buffer.from('B') },
    ]);
  const bind = async (store: FsCustodyStore, doc: unknown) =>
    store.put('skills/.bindings.json', Buffer.from(JSON.stringify(doc)));
  const names = (r: { skills: { name: string }[] }) => r.skills.map((s) => s.name);

  it('gives the same repo the same set from two PCs', async () => {
    const store = await lib();
    await bind(store, { project: { 'github.com/acme/app': { alpha: 'exclude' } } });
    const pcA = skillContextForRegistration({
      boxId: 'b1',
      originUrl: 'git@github.com:Acme/App.git',
      originMachineId: '11111111-1111-4111-8111-111111111111',
      originFolder: '/Users/a/code/app',
    });
    const pcB = skillContextForRegistration({
      boxId: 'b2',
      originUrl: 'https://github.com/acme/app',
      originMachineId: '22222222-2222-4222-8222-222222222222',
      originFolder: '/home/b/src/app',
    });
    expect(pcA.projectKey).toBe('github.com/acme/app');
    expect(pcB.projectKey).toBe('github.com/acme/app');
    expect(names(await resolveBoxSkills(store, undefined, pcA))).toEqual(['beta']);
    expect(names(await resolveBoxSkills(store, undefined, pcB))).toEqual(['beta']);
    // Another repo is untouched.
    const other = skillContextForRegistration({
      boxId: 'b3',
      originUrl: 'https://github.com/acme/web',
    });
    expect(names(await resolveBoxSkills(store, undefined, other))).toEqual(['alpha', 'beta']);
  });

  it('applies workspace bindings and only looks the workspace up when one exists', async () => {
    const store = await lib();
    let lookups = 0;
    const inWs = { workspaceId: async () => (lookups++, 'a1b2c3d4e5f60718') };
    expect(names(await resolveBoxSkills(store, undefined, inWs))).toEqual(['alpha', 'beta']);
    expect(lookups).toBe(0);
    await bind(store, {
      global: { alpha: 'exclude' },
      workspace: { a1b2c3d4e5f60718: { alpha: 'include' } },
    });
    expect(names(await resolveBoxSkills(store, undefined, inWs))).toEqual(['alpha', 'beta']);
    expect(lookups).toBe(1);
    const elsewhere = { workspaceId: async () => 'ffffffffffffffff' };
    expect(names(await resolveBoxSkills(store, undefined, elsewhere))).toEqual(['beta']);
    expect(names(await resolveBoxSkills(store, undefined, {}))).toEqual(['beta']);
  });

  it('refuses a blob the bindings excluded', async () => {
    const store = await lib();
    await bind(store, { box: { b1: { alpha: 'exclude' } } });
    const r = await runSkillsRpc(
      store,
      undefined,
      'skills.blob',
      { name: 'alpha', version: sha('a'), offset: 0 },
      { boxId: 'b1' },
    );
    expect(r.exitCode).toBe(1);
    const ok = await runSkillsRpc(
      store,
      undefined,
      'skills.blob',
      { name: 'alpha', version: sha('a'), offset: 0 },
      { boxId: 'b2' },
    );
    expect(ok.exitCode).toBe(0);
  });
});

describe('skills of the box owner', () => {
  const lib = () =>
    library([
      { name: 'team', version: sha('a'), bytes: Buffer.from('t') },
      { name: 'alice', version: sha('b'), bytes: Buffer.from('a'), userId: 'user-a' },
      { name: 'bob', version: sha('c'), bytes: Buffer.from('b'), userId: 'user-b' },
    ]);
  const names = (r: { skills: { name: string }[] }) => r.skills.map((s) => s.name).sort();

  it("serves the team skills plus the owner's own, never another person's", async () => {
    const store = await lib();
    expect(names(await resolveBoxSkills(store, undefined, { ownerUserId: 'user-a' }))).toEqual([
      'alice',
      'team',
    ]);
    expect(names(await resolveBoxSkills(store, undefined, { ownerUserId: 'user-b' }))).toEqual([
      'bob',
      'team',
    ]);
    // A box with no owner (a hub without users) gets the team library.
    expect(names(await resolveBoxSkills(store, undefined))).toEqual(['team']);
  });

  it("refuses another person's skill even when the create flags name it", async () => {
    const store = await lib();
    const box = { boxId: 'b1', ownerUserId: 'user-a' };
    expect(names(await resolveBoxSkills(store, { include: ['bob'] }, box))).toEqual([]);
    const r = await runSkillsRpc(
      store,
      undefined,
      'skills.blob',
      {
        name: 'bob',
        version: sha('c'),
        offset: 0,
      },
      box,
    );
    expect(r.exitCode).toBe(1);
  });

  it('takes the owner from the registration', () => {
    expect(skillContextForRegistration({ boxId: 'b1', ownerUserId: 'user-a' }).ownerUserId).toBe(
      'user-a',
    );
    expect(skillContextForRegistration({ boxId: 'b1' }).ownerUserId).toBeUndefined();
  });
});
