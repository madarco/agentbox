import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkRepoUrl,
  createMultiRepoStore,
  defaultRepoPath,
  isMultiRepoProjectId,
  newMultiRepoProjectId,
  normalizeRepos,
  withStrictLock,
} from '../app/(projects)/lib/multi-repo-store';
import { createMultiRepoProjectsBackend } from '../app/(projects)/lib/multi-repo-projects';

const ORG_A = { organizationId: 'org_a', teamId: null };
const ORG_B = { organizationId: 'org_b', teamId: 'team_1' };
const API = 'git@github.com:acme/api.git';
const WEB = 'https://github.com/acme/web.git';
const M1 = '0f1e2d3c-4b5a-4968-8776-655443322110';
const M2 = '11111111-2222-4333-8444-555555555555';

function store() {
  return createMultiRepoStore({ dir: mkdtempSync(join(tmpdir(), 'mr-store-')) });
}

describe('multi-repo project ids', () => {
  it('are mr- plus 16 hex, never a folder hash', () => {
    const id = newMultiRepoProjectId();
    expect(id).toMatch(/^mr-[0-9a-f]{16}$/);
    expect(isMultiRepoProjectId(id)).toBe(true);
    expect(isMultiRepoProjectId('0123456789abcdef')).toBe(false);
    expect(isMultiRepoProjectId('mr-../../etc')).toBe(false);
    expect(new Set(Array.from({ length: 50 }, newMultiRepoProjectId)).size).toBe(50);
  });
});

describe('repo validation', () => {
  it('accepts ssh, scp and https URLs without credentials', () => {
    expect(checkRepoUrl(API).ok).toBe(true);
    expect(checkRepoUrl(WEB).ok).toBe(true);
    expect(checkRepoUrl('ssh://git@github.com/acme/api.git').ok).toBe(true);
  });

  it('refuses credentials, local paths and garbage', () => {
    expect(checkRepoUrl('https://user:tok@github.com/a/b.git')).toMatchObject({ ok: false });
    expect(checkRepoUrl('https://tok@github.com/a/b.git')).toMatchObject({ ok: false });
    expect(checkRepoUrl('ssh://git:pw@github.com/a/b.git')).toMatchObject({ ok: false });
    expect(checkRepoUrl('/srv/api')).toMatchObject({ ok: false });
    expect(checkRepoUrl('file:///srv/api')).toMatchObject({ ok: false });
    expect(checkRepoUrl('not a url')).toMatchObject({ ok: false });
    expect(checkRepoUrl('')).toMatchObject({ ok: false });
  });

  it('defaults folders to the repo name and the primary to the first', () => {
    expect(defaultRepoPath(API)).toBe('api');
    const res = normalizeRepos([{ url: API }, { url: WEB }]);
    expect(res).toEqual({
      ok: true,
      value: [
        { url: API, path: 'api', primary: true },
        { url: WEB, path: 'web' },
      ],
    });
  });

  it('refuses duplicates, two primaries, bad folders and an empty list', () => {
    expect(normalizeRepos([])).toMatchObject({ ok: false });
    expect(normalizeRepos([{ url: API }, { url: 'git@github.com:ACME/api' }])).toMatchObject({
      ok: false,
      error: /listed twice/,
    });
    expect(
      normalizeRepos([
        { url: API, primary: true },
        { url: WEB, primary: true },
      ]),
    ).toMatchObject({ ok: false });
    expect(normalizeRepos([{ url: API, path: '../x' }])).toMatchObject({ ok: false });
    expect(normalizeRepos([{ url: API, path: '.git' }])).toMatchObject({ ok: false });
  });
});

describe('multi-repo store', () => {
  it('links a folder once per (machine, folder), across store instances (a hub restart)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-store-'));
    const repos = [{ url: API, path: 'api', primary: true as const }];
    const a = createMultiRepoStore({ dir });
    const first = await a.link({
      machineId: M1,
      folder: '/home/u/shop',
      tenant: ORG_A,
      make: () => ({ name: 'shop', repos }),
    });
    expect(first.created).toBe(true);
    const b = createMultiRepoStore({ dir });
    const again = await b.link({
      machineId: M1,
      folder: '/home/u/shop',
      label: 'laptop',
      tenant: ORG_A,
      make: () => {
        throw new Error('must not create twice');
      },
    });
    expect(again).toMatchObject({ created: false, record: { id: first.record.id } });
    expect(again.record.hosts[M1]).toMatchObject({ folder: '/home/u/shop', label: 'laptop' });
    // Another machine's folder with the same repos joins the same project.
    const second = await b.link({
      machineId: M2,
      folder: '/Users/x/src/shop',
      tenant: ORG_A,
      make: () => ({ name: 'shop', repos }),
    });
    expect(second).toMatchObject({ created: false, record: { id: first.record.id } });
    expect(Object.keys(second.record.hosts).sort()).toEqual([M1, M2].sort());
    // A second working copy on a machine that already has one is its own project.
    const copy = await b.link({
      machineId: M2,
      folder: '/Users/x/src/shop-2',
      tenant: ORG_A,
      make: () => ({ name: 'shop', repos }),
    });
    expect(copy.created).toBe(true);
    // Other repos: another project.
    const other = await b.link({
      machineId: M1,
      folder: '/home/u/other',
      tenant: ORG_A,
      make: () => ({ name: 'other', repos: [{ url: WEB, path: 'web', primary: true }] }),
    });
    expect(other.created).toBe(true);
    expect(readdirSync(dir).filter((f) => f.endsWith('.json'))).toHaveLength(3);
  });

  it('two concurrent links of one folder make one record', async () => {
    const s = store();
    const link = () =>
      s.link({
        machineId: M1,
        folder: '/f',
        tenant: ORG_A,
        make: () => ({ name: 'f', repos: [{ url: API, path: 'api', primary: true }] }),
      });
    const [x, y] = await Promise.all([link(), link()]);
    expect(x.record.id).toBe(y.record.id);
    expect(await s.list(ORG_A)).toHaveLength(1);
  });

  it("keeps each organization's records to itself", async () => {
    const s = store();
    const repos = [{ url: API, path: 'api', primary: true as const }];
    const a = await s.create({ name: 'a', repos, tenant: ORG_A });
    const b = await s.create({ name: 'b', repos, tenant: ORG_B });
    expect((await s.list(ORG_A)).map((r) => r.id)).toEqual([a.id]);
    expect((await s.list(ORG_B)).map((r) => r.id)).toEqual([b.id]);
    expect(await s.list('all-organizations')).toHaveLength(2);
    expect(await s.get(a.id, ORG_B)).toBeNull();
    expect(await s.update(a.id, ORG_B, (r) => ({ ...r, name: 'x' }))).toBeNull();
    expect(await s.remove(a.id, ORG_B)).toBe(false);
    expect((await s.get(a.id, ORG_A))?.name).toBe('a');
    expect(b.teamId).toBe('team_1');
    // Linking the same folder from another organization is that organization's own record.
    const la = await s.link({
      machineId: M1,
      folder: '/x',
      tenant: ORG_A,
      make: () => ({ name: 'x', repos }),
    });
    const lb = await s.link({
      machineId: M1,
      folder: '/x',
      tenant: ORG_B,
      make: () => ({ name: 'x', repos }),
    });
    expect(la.record.id).not.toBe(lb.record.id);
  });

  it('a delete wins over a later link: the folder gets a new record, the old one stays gone', async () => {
    const s = store();
    const repos = [{ url: API, path: 'api', primary: true as const }];
    const make = () => ({ name: 'f', repos });
    const first = await s.link({ machineId: M1, folder: '/f', tenant: ORG_A, make });
    expect(await s.remove(first.record.id, ORG_A)).toBe(true);
    expect(await s.update(first.record.id, ORG_A, (r) => r)).toBeNull();
    const again = await s.link({ machineId: M1, folder: '/f', tenant: ORG_A, make });
    expect(again.created).toBe(true);
    expect(again.record.id).not.toBe(first.record.id);
    expect(await s.get(first.record.id)).toBeNull();
  });

  it('ignores files that are not records', async () => {
    const s = store();
    expect(await s.get('../../etc/passwd')).toBeNull();
    expect(await s.list()).toEqual([]);
  });
});

describe('multi-repo projects slice', () => {
  it('stores the config, lets a differing repos: replace the list, and clears it', async () => {
    const s = store();
    const backend = createMultiRepoProjectsBackend({ notify: () => {} }, s);
    const made = await backend.createMultiRepoProject(
      { name: 'shop', repos: [{ url: API }] },
      ORG_A,
    );
    if (!made.ok) throw new Error(made.error);
    const id = made.project.id;
    expect(await backend.getProjectConfig(id, ORG_A)).toEqual({ config: null });
    expect(await backend.getProjectConfig(id, ORG_B)).toBeNull();
    const same = await backend.setProjectConfig(
      id,
      `repos:\n  - url: ${API}\n    path: api\n`,
      ORG_A,
    );
    expect(same).toMatchObject({ ok: true, warnings: [] });
    expect(same).not.toHaveProperty('repos');
    const more = await backend.setProjectConfig(
      id,
      `repos:\n  - url: ${API}\n  - url: ${WEB}\n    primary: true\n`,
      ORG_A,
    );
    expect(more).toMatchObject({
      ok: true,
      repos: [
        { url: API, path: 'api' },
        { url: WEB, path: 'web', primary: true },
      ],
    });
    const bad = await backend.setProjectConfig(id, 'repos:\n  - url: /local\n', ORG_A);
    expect(bad).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await backend.setProjectConfig(id, 'x: 1\n', ORG_B)).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    const cleared = await backend.setProjectConfig(id, '  \n', ORG_A);
    expect(cleared).toMatchObject({ ok: true, config: null });
    expect((await backend.getMultiRepoProject(id, ORG_A))?.repos).toHaveLength(2);
  });
});

describe('multi-repo store locks', () => {
  const repos = [{ url: API, path: 'api', primary: true as const }];

  it('a leftover record lock fails that link, never duplicates it, and never blocks other links', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-lock-'));
    const s = createMultiRepoStore({ dir, lock: { staleMs: 60_000, acquireTimeoutMs: 300 } });
    const first = await s.link({
      machineId: M1,
      folder: '/f',
      tenant: ORG_A,
      make: () => ({ name: 'f', repos }),
    });
    // Another process holds the record's lock (fresh, so not stale).
    writeFileSync(join(dir, `${first.record.id}.json.lock`), 'other:token');
    const stuck = s.link({
      machineId: M1,
      folder: '/f',
      tenant: ORG_A,
      make: () => ({ name: 'f', repos }),
    });
    // The store-wide lock is not held while it waits: another folder links at once.
    const other = await s.link({
      machineId: M1,
      folder: '/g',
      tenant: ORG_A,
      make: () => ({ name: 'g', repos: [{ url: WEB, path: 'web', primary: true }] }),
    });
    expect(other.created).toBe(true);
    await expect(stuck).rejects.toThrow(/timed out/);
    // Nothing was created for /f, and the other process's lock is still its own.
    expect((await s.list(ORG_A)).filter((r) => r.hosts[M1]?.folder === '/f')).toHaveLength(1);
    expect(readFileSync(join(dir, `${first.record.id}.json.lock`), 'utf8')).toBe('other:token');
  });

  it('breaks a stale lock left by a crashed holder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-lock-'));
    const s = createMultiRepoStore({ dir, lock: { staleMs: 1_000, acquireTimeoutMs: 2_000 } });
    const lock = join(dir, '_create.lock');
    writeFileSync(lock, 'dead:token');
    const old = new Date(Date.now() - 10_000);
    utimesSync(lock, old, old);
    const res = await s.link({
      machineId: M1,
      folder: '/f',
      tenant: ORG_A,
      make: () => ({ name: 'f', repos }),
    });
    expect(res.created).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('removes only its own lock file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mr-lock-'));
    const file = join(dir, 'x');
    await withStrictLock(
      file,
      async () => {
        // Broken as stale and taken by someone else while this holder ran.
        writeFileSync(`${file}.lock`, 'next:token');
      },
      { staleMs: 30_000, acquireTimeoutMs: 1_000 },
    );
    expect(readFileSync(`${file}.lock`, 'utf8')).toBe('next:token');
  });
});
