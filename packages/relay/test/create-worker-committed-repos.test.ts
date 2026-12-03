import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeControlPlaneCreateBox, type CreateBoxDeps } from '../src/create-worker.js';
import type { CreateJobRequest } from '../src/store/store.js';

const API = 'https://github.com/acme/api.git';
const WEB = 'https://github.com/acme/web.git';
const DOCS = 'https://github.com/acme/docs.git';

const single: CreateJobRequest = { repoUrl: API, provider: 'hetzner', repoKey: 'pc-key' };

describe('a committed repos: on a hub create (multi-repo plan §4.1)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-committed-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function harness(over: Partial<CreateBoxDeps> = {}) {
    const cloned: Array<{ url: string; dest: string; ref?: string }> = [];
    const seeds: Array<{ url: string; repoKey?: string }> = [];
    const asked: Array<{ jobId: string; urls: string[]; tenant: unknown }> = [];
    const created: Array<Parameters<CreateBoxDeps['createBox']>[0]> = [];
    const deps: CreateBoxDeps = {
      leaseRemoteUrl: (u) => Promise.resolve(`${u}?token`),
      cloneRepo: (_authed, url, dest, ref) => {
        cloned.push({ url, dest, ...(ref ? { ref } : {}) });
        return Promise.resolve();
      },
      fetchSeedMaterial: (url, _dest, repoKey) => {
        seeds.push({ url, ...(repoKey ? { repoKey } : {}) });
        return Promise.resolve(null);
      },
      committedRepos: () =>
        Promise.resolve([
          { url: WEB, path: 'web', base: 'develop' },
          { url: DOCS, path: 'docs' },
        ]),
      knownRepo: (url) => Promise.resolve(url === WEB),
      approveRepos: ({ jobId, urls, tenant }) => {
        asked.push({ jobId, urls, tenant });
        return Promise.resolve(true);
      },
      createBox: (opts) => {
        created.push(opts);
        return Promise.resolve({ id: 'box-1' });
      },
      tmpDir: () => dir,
      cleanup: () => Promise.resolve(),
      ...over,
    };
    return { deps, cloned, seeds, asked, created };
  }

  it('asks for the URLs the organization does not have, then clones every extra', async () => {
    const h = harness();
    const tenant = { organizationId: 'org_a', teamId: null };
    await makeControlPlaneCreateBox(h.deps)(single, 'job-1', undefined, tenant);
    // WEB is already a repo of a project the caller sees: only DOCS asks.
    expect(h.asked).toEqual([{ jobId: 'job-1', urls: [DOCS], tenant }]);
    expect(h.cloned).toEqual([
      { url: API, dest: dir },
      { url: WEB, dest: join(dir, 'web'), ref: 'develop' },
      { url: DOCS, dest: join(dir, 'docs') },
    ]);
    // The requester's key stays the root's; the hub keys each extra itself.
    expect(h.seeds).toEqual([{ url: API, repoKey: 'pc-key' }, { url: WEB }, { url: DOCS }]);
    // Root layout: the provider scans the clone (root + nested), no `repos`.
    expect(h.created[0]?.repos).toBeUndefined();
  });

  it('asks nothing when every extra is known', async () => {
    const h = harness({ knownRepo: () => Promise.resolve(true) });
    await makeControlPlaneCreateBox(h.deps)(single, 'job-2');
    expect(h.asked).toEqual([]);
    expect(h.cloned).toHaveLength(3);
  });

  it('a denied (or expired) approval fails the create naming the URLs, and builds nothing', async () => {
    const h = harness({ approveRepos: () => Promise.resolve(false) });
    await expect(makeControlPlaneCreateBox(h.deps)(single, 'job-3')).rejects.toThrow(
      `not creating the box: the repos in ${API}'s agentbox.yaml were not approved (${DOCS})`,
    );
    expect(h.cloned).toEqual([{ url: API, dest: dir }]);
    expect(h.created).toEqual([]);
  });

  it('with no way to ask, a new URL fails the create', async () => {
    const h = harness({ approveRepos: undefined });
    await expect(makeControlPlaneCreateBox(h.deps)(single, 'job-4')).rejects.toThrow(
      /were not approved/,
    );
  });

  it("a several-repo job never reads a committed list (its list is the caller's)", async () => {
    const h = harness();
    await makeControlPlaneCreateBox(h.deps)(
      { ...single, repos: [{ url: API, path: 'api', primary: true }] },
      'job-5',
    );
    expect(h.asked).toEqual([]);
    expect(h.cloned).toEqual([{ url: API, dest: join(dir, 'api') }]);
  });

  it("writes the sender's top file, which wins over the project's stored one", async () => {
    const h = harness({ projectConfig: () => Promise.resolve('services: {}\n# stored\n') });
    await makeControlPlaneCreateBox(h.deps)(
      {
        ...single,
        projectId: 'mr-00000000000000aa',
        repos: [{ url: API, path: 'api', primary: true }],
        config: 'services: {}\n# folder\n',
      },
      'job-6',
    );
    expect(await readFile(join(dir, 'agentbox.yaml'), 'utf8')).toContain('# folder');
  });
});
