import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { browseDirHost } from '../app/(projects)/lib/browse-dir';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'browse-dir-')));
const home = join(root, 'home');
const srv = join(root, 'srv');
for (const d of [
  join(home, 'code', 'web', '.git'),
  join(home, 'code', '.hidden', 'deep'),
  join(home, '.ssh', 'keys'),
  join(home, '.agentbox'),
  join(srv, 'app'),
  join(srv, '.secret', 'x'),
  join(root, 'homely'),
]) {
  mkdirSync(d, { recursive: true });
}
writeFileSync(join(home, 'file.txt'), '');
symlinkSync(srv, join(home, 'out'));
symlinkSync(join(home, '.ssh'), join(home, 'keys'));
symlinkSync(join(home, 'code'), join(home, 'projects'));
symlinkSync(home, join(root, 'home-link'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const admin = (dir?: string) => browseDirHost(dir, { outsideHome: false, home });
const owner = (dir?: string) => browseDirHost(dir, { outsideHome: true, home });
const refused = { ok: false, forbidden: true };

describe('an admin', () => {
  it('starts at the home, with no way up and no hidden or escaping entry', async () => {
    const res = await admin();
    expect(res).toMatchObject({ ok: true, path: home, parent: null });
    expect(res.ok && res.entries.map((e) => e.name)).toEqual(['code', 'projects']);
  });

  it('lists inside the home, and up to it', async () => {
    const res = await admin(join(home, 'code'));
    expect(res).toMatchObject({
      ok: true,
      parent: home,
      entries: [{ name: 'web', path: join(home, 'code', 'web'), isProject: true }],
    });
  });

  it('follows a symlink that stays in the home', async () => {
    const res = await admin(join(home, 'projects'));
    expect(res.ok && res.entries.map((e) => e.name)).toEqual(['web']);
  });

  it.each([
    ['the filesystem root', '/'],
    ['a folder outside', srv],
    ["the home's parent", root],
    ['a sibling whose name starts with the home', join(root, 'homely')],
    ['`..` out of the home', `${home}/code/../../srv`],
    ['a symlink out of the home', join(home, 'out')],
    ['a folder under that symlink', join(home, 'out', 'app')],
    ['a missing folder outside (no existence oracle)', join(root, 'nope', 'x')],
    ['a missing folder under that symlink', join(home, 'out', 'nope')],
    ['~/.ssh', join(home, '.ssh')],
    ['~/.agentbox', join(home, '.agentbox')],
    ['a missing dot folder', join(home, '.nope')],
    ['a folder inside a dot folder', join(home, 'code', '.hidden', 'deep')],
    ['a symlink to a dot folder', join(home, 'keys')],
  ])('is refused %s', async (_what, dir) => {
    expect(await admin(dir)).toMatchObject(refused);
  });

  it('is told a missing or plain file in the home is not a directory', async () => {
    for (const d of ['nope', 'file.txt']) {
      const res = await admin(join(home, d));
      expect(res).toEqual({ ok: false, error: `not a directory: ${join(home, d)}` });
    }
  });

  it('may use a home reached through a symlink, or one under a dot folder', async () => {
    const link = join(root, 'home-link');
    const viaLink = await browseDirHost(join(link, 'code'), { outsideHome: false, home: link });
    expect(viaLink).toMatchObject({ ok: true, parent: link });
    const dotted = join(srv, '.secret');
    const res = await browseDirHost(undefined, { outsideHome: false, home: dotted });
    expect(res.ok && res.entries.map((e) => e.name)).toEqual(['x']);
  });
});

describe('an owner', () => {
  it('lists outside the home', async () => {
    expect(await owner(srv)).toMatchObject({ ok: true, parent: root, entries: [{ name: 'app' }] });
    expect(await owner(home)).toMatchObject({ ok: true, parent: root });
    expect(await owner(join(home, 'out'))).toMatchObject({ ok: true });
  });

  it.each([
    ['~/.ssh', join(home, '.ssh')],
    ['a symlink to it', join(home, 'keys')],
    ['a dot folder outside the home', join(srv, '.secret', 'x')],
  ])('is refused %s', async (_what, dir) => {
    expect(await owner(dir)).toMatchObject(refused);
  });
});

it('needs an absolute path', async () => {
  expect(await owner('code')).toEqual({ ok: false, error: 'an absolute path is required' });
});
