import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applySkillsManifest, BOX_SKILLS_LIBRARY_DIR, filledManifestEntry } from '@agentbox/core';
import { parseAgentDescriptors, parseSkillsManifest } from '../src/agent-registry.js';
import { registerSkillsManifests } from '../src/skills-manifest.js';

const agy = {
  kind: 'manifest',
  file: '~/.gemini/config/skills.json',
  arrayPath: ['entries'],
  entry: { path: '{dir}' },
} as const;

describe('applySkillsManifest', () => {
  const entry = { path: '/lib' };

  it('creates the file with the one entry', () => {
    const r = applySkillsManifest(null, ['entries'], entry);
    expect(r).toEqual({ ok: true, changed: true, text: '{\n  "entries": [\n    {\n      "path": "/lib"\n    }\n  ]\n}\n' });
  });

  it("appends to the user's own entries and keeps everything else", () => {
    const text = JSON.stringify({ inherits: [{ path: '/x.json' }], entries: [{ path: '~/mine' }] });
    const r = applySkillsManifest(text, ['entries'], entry);
    if (!r.ok) throw new Error(r.reason);
    expect(JSON.parse(r.text)).toEqual({
      inherits: [{ path: '/x.json' }],
      entries: [{ path: '~/mine' }, { path: '/lib' }],
    });
  });

  it('adds it once', () => {
    const first = applySkillsManifest('', ['entries'], entry);
    if (!first.ok) throw new Error(first.reason);
    expect(applySkillsManifest(first.text, ['entries'], entry)).toEqual({
      ok: true,
      changed: false,
      text: first.text,
    });
  });

  it('leaves a file it cannot read alone', () => {
    expect(applySkillsManifest('{nope', ['entries'], entry).ok).toBe(false);
    expect(applySkillsManifest('[]', ['entries'], entry).ok).toBe(false);
    expect(applySkillsManifest('{"entries":{}}', ['entries'], entry).ok).toBe(false);
  });
});

describe('the manifest injection on the wire', () => {
  it('is parsed from agents.list', () => {
    const d = parseAgentDescriptors(
      JSON.stringify({
        agents: [
          {
            id: 'antigravity',
            skills: { inject: agy },
            watch: [{ path: '/t', sync: 'fanout', shape: 'nonempty-json' }],
          },
        ],
      }),
      () => {},
    );
    expect(d?.skillManifests).toEqual([{ agent: 'antigravity', ...withoutKind(agy) }]);
    expect(d?.skillDirs).toEqual([]);
  });

  it('refuses a path that could point anywhere', () => {
    expect(parseSkillsManifest('a', { ...agy, file: 'rel/skills.json' })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, file: '~/../etc/x.json' })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, arrayPath: [] })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, arrayPath: ['__proto__'] })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, arrayPath: ['constructor'] })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, arrayPath: ['a.b'] })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, entry: { path: 1 } })).toBeNull();
    expect(parseSkillsManifest('a', { ...agy, kind: 'dir' })).toBeNull();
  });
});

describe('registerSkillsManifests', () => {
  it('names the library dir in the file under the box home', async () => {
    const home = await mkdtemp(join(tmpdir(), 'skills-manifest-'));
    await registerSkillsManifests([{ agent: 'antigravity', ...withoutKind(agy) }], { home });
    const file = join(home, '.gemini/config/skills.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      entries: [{ path: BOX_SKILLS_LIBRARY_DIR }],
    });
    expect(filledManifestEntry({ path: '{dir}/x' })).toEqual({ path: `${BOX_SKILLS_LIBRARY_DIR}/x` });
  });

  it('logs and skips a file that does not parse', async () => {
    const home = await mkdtemp(join(tmpdir(), 'skills-manifest-'));
    const lines: string[] = [];
    await registerSkillsManifests(
      [{ agent: 'antigravity', ...withoutKind(agy), file: `${home}/bad.json` }],
      { home, log: (l) => lines.push(l) },
    );
    await writeFile(`${home}/bad.json`, '{nope');
    await registerSkillsManifests(
      [{ agent: 'antigravity', ...withoutKind(agy), file: `${home}/bad.json` }],
      { home, log: (l) => lines.push(l) },
    );
    expect(await readFile(`${home}/bad.json`, 'utf8')).toBe('{nope');
    expect(lines.at(-1)).toMatch(/could not add the library .*not valid JSON/);
  });
});

function withoutKind<T extends { kind: string }>(v: T): Omit<T, 'kind'> {
  const rest: Partial<T> = { ...v };
  delete rest.kind;
  return rest as Omit<T, 'kind'>;
}
