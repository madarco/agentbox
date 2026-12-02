import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  carryIntoRepo,
  clonePlan,
  makeControlPlaneCreateBox,
  type CreateBoxDeps,
} from '../src/create-worker.js';
import { mergeRegistrationOrigin } from '../src/registration-origin.js';
import type { CreateJobRequest } from '../src/store/store.js';

const API = 'https://github.com/acme/api.git';
const WEB = 'https://github.com/acme/web.git';

const several: CreateJobRequest = {
  repoUrl: WEB,
  provider: 'hetzner',
  branch: 'release',
  projectId: 'mr-00000000000000aa',
  repos: [
    { url: API, path: 'api', base: 'dev' },
    { url: WEB, path: 'web', primary: true },
  ],
};

describe('clonePlan (multi-repo plan §4.3)', () => {
  it('clones a single repo at the job dir root, as before', () => {
    expect(clonePlan({ repoUrl: API, branch: 'main' }, '/tmp/j')).toEqual([
      { url: API, dest: '/tmp/j', path: '', ref: 'main', carryStageDir: '/tmp/j.carry' },
    ]);
    expect(
      clonePlan({ repoUrl: API, branch: 'main', opts: { useBranch: 'u' } }, '/tmp/j')[0]?.ref,
    ).toBe('u');
  });

  it('clones each repo into its folder, primary first, base per repo', () => {
    expect(clonePlan(several, '/tmp/j')).toEqual([
      // The job's own base is the primary's.
      {
        url: WEB,
        dest: '/tmp/j/web',
        path: 'web',
        ref: 'release',
        carryStageDir: '/tmp/j.carry/web',
      },
      { url: API, dest: '/tmp/j/api', path: 'api', ref: 'dev', carryStageDir: '/tmp/j.carry/api' },
    ]);
  });

  it('stages carry entries outside the workspace', () => {
    for (const c of clonePlan(several, '/tmp/j')) {
      expect(c.carryStageDir.startsWith('/tmp/j/')).toBe(false);
    }
  });
});

describe('makeControlPlaneCreateBox with several repos', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cw-repos-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function harness(over: Partial<CreateBoxDeps> = {}) {
    const cloned: Array<{ authed: string; url: string; dest: string; ref?: string }> = [];
    const seeds: Array<{ url: string; dest: string; repoKey?: string; stage?: string }> = [];
    const created: Array<Parameters<CreateBoxDeps['createBox']>[0]> = [];
    const configAsked: Array<{ id: string; tenant: unknown }> = [];
    const deps: CreateBoxDeps = {
      leaseRemoteUrl: (u) => Promise.resolve(`${u}?token`),
      cloneRepo: (authed, url, dest, ref) => {
        cloned.push({ authed, url, dest, ...(ref ? { ref } : {}) });
        return Promise.resolve();
      },
      fetchSeedMaterial: (url, dest, repoKey, stage) => {
        seeds.push({ url, dest, ...(repoKey ? { repoKey } : {}), ...(stage ? { stage } : {}) });
        return Promise.resolve(null);
      },
      projectConfig: (id, tenant) => {
        configAsked.push({ id, tenant });
        return Promise.resolve('services:\n  api:\n    command: npm start\n');
      },
      createBox: (opts) => {
        created.push(opts);
        return Promise.resolve({ id: 'box-1' });
      },
      tmpDir: () => dir,
      cleanup: () => Promise.resolve(),
      ...over,
    };
    return { deps, cloned, seeds, created, configAsked };
  }

  it('leases and clones every repo with its own URL, writes the config, seeds each repo', async () => {
    const h = harness();
    const tenant = { organizationId: 'org_a', teamId: null };
    await makeControlPlaneCreateBox(h.deps)(
      { ...several, repoKey: 'pc-key' },
      'job-1',
      undefined,
      tenant,
    );
    // One lease per URL: the token (and the hub's git account) is per repo.
    expect(h.cloned).toEqual([
      { authed: `${WEB}?token`, url: WEB, dest: join(dir, 'web'), ref: 'release' },
      { authed: `${API}?token`, url: API, dest: join(dir, 'api'), ref: 'dev' },
    ]);
    expect(h.configAsked).toEqual([{ id: 'mr-00000000000000aa', tenant }]);
    expect(await readFile(join(dir, 'agentbox.yaml'), 'utf8')).toContain('npm start');
    // The requester's key names one repo; a several-repo job sends none.
    expect(h.seeds).toEqual([
      { url: WEB, dest: join(dir, 'web'), stage: `${dir}.carry/web` },
      { url: API, dest: join(dir, 'api'), stage: `${dir}.carry/api` },
    ]);
    expect(h.created[0]).toMatchObject({
      workspacePath: dir,
      repoUrl: WEB,
      projectId: 'mr-00000000000000aa',
      repos: several.repos,
    });
  });

  it('writes no config when the project has none', async () => {
    const h = harness({ projectConfig: () => Promise.resolve(null) });
    await makeControlPlaneCreateBox(h.deps)(several, 'job-2');
    await expect(readFile(join(dir, 'agentbox.yaml'), 'utf8')).rejects.toThrow();
  });

  it('a failed clone names the repo and builds nothing', async () => {
    const h = harness({
      cloneRepo: (_a, url) =>
        url === API
          ? Promise.reject(
              new Error("remote: Repository not found.\nfatal: repository 'x' not found"),
            )
          : Promise.resolve(),
    });
    await expect(makeControlPlaneCreateBox(h.deps)(several, 'job-3')).rejects.toThrow(
      /could not clone https:\/\/github.com\/acme\/api.git \(\/workspace\/api\)/,
    );
    expect(h.created).toEqual([]);
  });

  it('merges the carry entries of every repo', async () => {
    const entry = (n: string) => ({
      rawSrc: n,
      rawDest: n,
      absSrc: `/s/${n}`,
      absDest: `/d/${n}`,
      kind: 'file' as const,
      optional: false,
    });
    const h = harness({
      fetchSeedMaterial: (url) =>
        Promise.resolve({ files: 1, carry: [entry(url === API ? 'a' : 'w')] }),
    });
    await makeControlPlaneCreateBox(h.deps)(several, 'job-4');
    expect(h.created[0]?.carry?.map((c) => c.rawSrc)).toEqual(['w', 'a']);
  });
});

describe('the project id on a registration', () => {
  it('is taken from the first registration that names one, and kept', () => {
    const first = mergeRegistrationOrigin({ projectId: 'mr-00000000000000aa' }, undefined);
    expect(first.projectId).toBe('mr-00000000000000aa');
    // A later re-register (a PC resuming the box) cannot move it.
    expect(mergeRegistrationOrigin({ projectId: 'mr-00000000000000bb' }, first).projectId).toBe(
      'mr-00000000000000aa',
    );
    expect(mergeRegistrationOrigin({}, first).projectId).toBe('mr-00000000000000aa');
  });

  it('never stamps a box that registered without one (no move into a project later)', () => {
    const plain = mergeRegistrationOrigin({ repoKey: 'github.com/a/b' }, undefined);
    expect(plain.projectId).toBeUndefined();
    expect(
      mergeRegistrationOrigin({ projectId: 'mr-00000000000000aa' }, plain).projectId,
    ).toBeUndefined();
  });

  it('refuses a value that is not a short token', () => {
    expect(mergeRegistrationOrigin({ projectId: '../x' }, undefined).projectId).toBeUndefined();
    expect(mergeRegistrationOrigin({ projectId: 7 }, undefined).projectId).toBeUndefined();
  });
});

describe('carryIntoRepo', () => {
  it("moves a repo's /workspace destinations under its folder, nothing else", () => {
    expect(carryIntoRepo({ absDest: '/workspace/.env' }, 'web').absDest).toBe(
      '/workspace/web/.env',
    );
    expect(carryIntoRepo({ absDest: '/workspace' }, 'web').absDest).toBe('/workspace/web');
    expect(carryIntoRepo({ absDest: '/home/vscode/.npmrc' }, 'web').absDest).toBe(
      '/home/vscode/.npmrc',
    );
    expect(carryIntoRepo({ absDest: '/workspacex/a' }, 'web').absDest).toBe('/workspacex/a');
    expect(carryIntoRepo({ absDest: '/workspace/.env' }, '').absDest).toBe('/workspace/.env');
  });
});
