import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  aliasCloneError,
  cloneRepoWithLfs,
  drainCreateJobs,
  drainOneCreateJob,
  makeControlPlaneCreateBox,
  type CreateBoxDeps,
} from '../src/create-worker.js';
import { handleRelayRequest, type ControlPlaneDeps } from '../src/core/handler.js';
import { MemoryStore } from '../src/store/memory-store.js';
import type { CreateJobRequest } from '../src/store/store.js';

const ADMIN = 'admin';

function deps(store: MemoryStore): ControlPlaneDeps {
  return { store, leaser: null, adminToken: ADMIN };
}
function r(method: string, path: string, init: { bearer?: string; body?: unknown } = {}) {
  return {
    method,
    path,
    query: new URLSearchParams(),
    bearer: init.bearer ?? '',
    bodyText: init.body !== undefined ? JSON.stringify(init.body) : '',
  };
}

describe('box-create flow', () => {
  it('POST /remote/boxes enqueues, GET reports status, worker runs it', async () => {
    const store = new MemoryStore();
    const d = deps(store);

    // Enqueue via the admin API.
    const enq = await handleRelayRequest(
      r('POST', '/remote/boxes', {
        bearer: ADMIN,
        body: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b', name: 'demo' },
      }),
      d,
    );
    expect(enq.status).toBe(202);
    const jobId = (enq.body as { jobId: string }).jobId;

    // Queued until a worker runs.
    const queued = await handleRelayRequest(
      r('GET', `/remote/boxes/${jobId}`, { bearer: ADMIN }),
      d,
    );
    expect((queued.body as { status: string }).status).toBe('queued');

    // Worker drains it with a fake create fn.
    const seen: CreateJobRequest[] = [];
    const processed = await drainCreateJobs(
      store,
      (req) => {
        seen.push(req);
        return Promise.resolve({ boxId: 'box-xyz' });
      },
      'worker-1',
    );
    expect(processed).toBe(1);
    expect(seen[0]?.repoUrl).toBe('https://github.com/acme/widgets.git');

    const done = await handleRelayRequest(r('GET', `/remote/boxes/${jobId}`, { bearer: ADMIN }), d);
    expect((done.body as { status: string; result: { boxId: string } }).status).toBe('done');
    expect((done.body as { result: { boxId: string } }).result.boxId).toBe('box-xyz');
  });

  it('requires the admin bearer', async () => {
    const store = new MemoryStore();
    const res = await handleRelayRequest(
      r('POST', '/remote/boxes', { body: { repoUrl: 'x', provider: 'e2b' } }),
      deps(store),
    );
    expect(res.status).toBe(401);
  });

  it('a failing create marks the job failed (worker never throws)', async () => {
    const store = new MemoryStore();
    await store.enqueueCreateJob({
      id: 'j1',
      status: 'queued',
      request: { repoUrl: 'x', provider: 'e2b' },
      createdAt: new Date().toISOString(),
    });
    const id = await drainOneCreateJob(
      store,
      () => Promise.reject(new Error('provider exploded')),
      'w1',
    );
    expect(id).toBe('j1');
    const job = await store.getCreateJob('j1');
    expect(job?.status).toBe('failed');
    expect(job?.result?.error).toMatch(/provider exploded/);
  });

  it('an agent-start failure fails the job but keeps the box id', async () => {
    // A background `-i` run: the box was created, but starting the agent in-box
    // failed (e.g. creds rejected). The job must fail (so it isn't masked as done)
    // while preserving the box id, so the box is adoptable/attachable to re-login.
    const store = new MemoryStore();
    await store.enqueueCreateJob({
      id: 'j2',
      status: 'queued',
      request: { repoUrl: 'x', provider: 'e2b', agent: 'claude', prompt: 'do a thing' },
      createdAt: new Date().toISOString(),
    });
    await drainOneCreateJob(
      store,
      () => Promise.resolve({ boxId: 'box-created', agentStartError: 'credentials were rejected' }),
      'w1',
    );
    const job = await store.getCreateJob('j2');
    expect(job?.status).toBe('failed');
    expect(job?.result?.boxId).toBe('box-created');
    expect(job?.result?.error).toMatch(/credentials were rejected/);
  });

  it("keeps the create's warnings on the job, done or failed (hub-checkpoints-plan)", async () => {
    const store = new MemoryStore();
    for (const id of ['w-ok', 'w-fail']) {
      await store.enqueueCreateJob({
        id,
        status: 'queued',
        request: { repoUrl: 'x', provider: 'e2b' },
        createdAt: new Date().toISOString(),
      });
    }
    const warnings = ["default checkpoint 'warm' not found for e2b in github.com/acme/widgets"];
    await drainOneCreateJob(store, () => Promise.resolve({ boxId: 'b1', warnings }), 'w1');
    await drainOneCreateJob(
      store,
      () => Promise.resolve({ boxId: 'b2', agentStartError: 'nope', warnings }),
      'w1',
    );
    expect((await store.getCreateJob('w-ok'))?.result?.warnings).toEqual(warnings);
    expect((await store.getCreateJob('w-fail'))?.result?.warnings).toEqual(warnings);
  });

  it('records the steps the create marked, and the failing step category', async () => {
    const store = new MemoryStore();
    for (const id of ['ok', 'bad']) {
      await store.enqueueCreateJob({
        id,
        status: 'queued',
        request: { repoUrl: 'x', provider: 'hetzner' },
        createdAt: new Date().toISOString(),
      });
    }
    await drainOneCreateJob(
      store,
      async (_req, _id, onStep) => {
        onStep?.('clone-repo');
        onStep?.('provision');
        return { boxId: 'b1' };
      },
      'w1',
    );
    await drainOneCreateJob(
      store,
      async (_req, _id, onStep) => {
        onStep?.('clone-repo');
        onStep?.('provision');
        throw new Error('hetzner 412 resource_unavailable: error during placement');
      },
      'w1',
    );
    const ok = await store.getCreateJob('ok');
    expect(ok?.result?.steps?.map((s) => [s.step, s.ok])).toEqual([
      ['clone-repo', true],
      ['provision', true],
    ]);
    expect(ok?.result?.errorCategory).toBeUndefined();
    const bad = await store.getCreateJob('bad');
    expect(bad?.result?.steps?.map((s) => [s.step, s.ok])).toEqual([
      ['clone-repo', true],
      ['provision', false],
    ]);
    expect(bad?.result?.errorCategory).toBe('capacity');
  });

  it('an agent-start failure is categorized against the agent step', async () => {
    const store = new MemoryStore();
    await store.enqueueCreateJob({
      id: 'j3',
      status: 'queued',
      request: { repoUrl: 'x', provider: 'e2b', agent: 'claude', prompt: 'p' },
      createdAt: new Date().toISOString(),
    });
    await drainOneCreateJob(
      store,
      async (_req, _id, onStep) => {
        onStep?.('agent-start');
        return { boxId: 'b', agentStartError: 'claude: API Error: 401 · Please run /login' };
      },
      'w1',
    );
    const job = await store.getCreateJob('j3');
    expect(job?.result?.errorCategory).toBe('agent-login');
    expect(job?.result?.steps).toEqual([
      { step: 'agent-start', ms: expect.any(Number), ok: false },
    ]);
  });

  it('a throw before any step still ends on a failed step', async () => {
    const store = new MemoryStore();
    await store.enqueueCreateJob({
      id: 'j4',
      status: 'queued',
      request: { repoUrl: 'x', provider: 'e2b' },
      createdAt: new Date().toISOString(),
    });
    await drainOneCreateJob(store, () => Promise.reject(new Error('boom')), 'w1');
    const job = await store.getCreateJob('j4');
    expect(job?.result?.steps).toEqual([{ step: 'preflight', ms: expect.any(Number), ok: false }]);
  });

  it('a store that throws while completing is not retried as a create failure', async () => {
    const store = new MemoryStore();
    await store.enqueueCreateJob({
      id: 'j5',
      status: 'queued',
      request: { repoUrl: 'x', provider: 'e2b' },
      createdAt: new Date().toISOString(),
    });
    const calls: unknown[] = [];
    store.completeCreateJob = async (...args: unknown[]) => {
      calls.push(args);
      throw new Error('db down');
    };
    await expect(
      drainOneCreateJob(store, () => Promise.resolve({ boxId: 'b5' }), 'w1'),
    ).rejects.toThrow('db down');
    expect(calls).toHaveLength(1);
  });

  it('drains nothing when the queue is empty', async () => {
    const store = new MemoryStore();
    expect(await drainOneCreateJob(store, () => Promise.resolve({ boxId: 'x' }), 'w1')).toBeNull();
  });
});

describe('makeControlPlaneCreateBox', () => {
  const request: CreateJobRequest = {
    repoUrl: 'https://github.com/acme/widgets.git',
    provider: 'e2b',
  };

  function harness(over: Partial<CreateBoxDeps> = {}) {
    const created: Array<Parameters<CreateBoxDeps['createBox']>[0]> = [];
    const cleaned: string[] = [];
    const deps: CreateBoxDeps = {
      leaseRemoteUrl: (u) => Promise.resolve(`${u}?token`),
      cloneRepo: () => Promise.resolve(),
      createBox: (opts) => {
        created.push(opts);
        return Promise.resolve({ id: 'box-1' });
      },
      tmpDir: (jobId) => `/tmp/clone-${jobId}`,
      cleanup: (dir) => {
        cleaned.push(dir);
        return Promise.resolve();
      },
      ...over,
    };
    return { deps, created, cleaned };
  }

  it('routes every line to the per-job logger when one is supplied', async () => {
    const lines: string[] = [];
    const shared: string[] = [];
    const { deps } = harness({
      log: (l) => shared.push(l),
      logFor: (jobId) => (l) => lines.push(`${jobId}:${l}`),
    });
    await makeControlPlaneCreateBox(deps)(request, 'job-7');
    // The hub UI streams the per-job file; nothing may fall through to the
    // worker-wide log instead (the modal would sit blank).
    expect(shared).toEqual([]);
    expect(lines.every((l) => l.startsWith('job-7:'))).toBe(true);
    expect(lines.some((l) => l.includes('cloning'))).toBe(true);
  });

  it('a clone of an aliased origin fails by name, before any box is built', async () => {
    const { deps, created, cleaned } = harness({
      cloneRepo: () =>
        Promise.reject(new Error("remote: Repository not found.\nfatal: repository 'x' not found")),
    });
    const aliased: CreateJobRequest = {
      repoUrl: 'git@github.com:acme/private.git',
      repoUrlAsWritten: 'git@github-second:acme/private.git',
      provider: 'e2b',
    };
    const p = makeControlPlaneCreateBox(deps)(aliased, 'job-a');
    await expect(p).rejects.toThrow(/ssh alias `github-second` \(github\.com\)/);
    await expect(makeControlPlaneCreateBox(deps)(aliased, 'job-b')).rejects.toThrow(
      /agentbox create --local/,
    );
    expect(created).toEqual([]);
    expect(cleaned).toContain('/tmp/clone-job-a');
  });

  it('a lease failure on an aliased origin is named too', async () => {
    const { deps } = harness({
      leaseRemoteUrl: () => Promise.reject(new Error('App not installed on acme/private')),
    });
    await expect(
      makeControlPlaneCreateBox(deps)(
        {
          repoUrl: 'git@github.com:acme/private.git',
          repoUrlAsWritten: 'git@github-second:acme/private.git',
          provider: 'e2b',
        },
        'job-l',
      ),
    ).rejects.toThrow(/App not installed[\s\S]*github-second/);
  });

  it('a preflight refusal fails the job before anything is leased or cloned (#528 review)', async () => {
    const leased: string[] = [];
    const { deps, created } = harness({
      preflight: () => Promise.reject(new Error("no claude account 'x' on this hub")),
      leaseRemoteUrl: (u) => {
        leased.push(u);
        return Promise.resolve(u);
      },
    });
    await expect(makeControlPlaneCreateBox(deps)(request, 'job-p')).rejects.toThrow(/no claude/);
    expect(leased).toEqual([]);
    expect(created).toEqual([]);
  });

  it("hands the preflight's result to createBox, so the work is done once", async () => {
    const { deps, created } = harness({ preflight: () => Promise.resolve({ claude: 'work' }) });
    await makeControlPlaneCreateBox(deps)(request, 'job-q');
    expect(created[0]!.preflight).toEqual({ claude: 'work' });
  });

  it('falls back to the worker-wide log when no per-job logger exists', async () => {
    const shared: string[] = [];
    const { deps } = harness({ log: (l) => shared.push(l) });
    await makeControlPlaneCreateBox(deps)(request, 'job-8');
    expect(shared.some((l) => l.includes('cloning'))).toBe(true);
  });

  it('passes startAgent through so a hub UI create gets a live session', async () => {
    const { deps, created } = harness();
    await makeControlPlaneCreateBox(deps)({ ...request, startAgent: true }, 'job-9');
    expect(created[0]?.startAgent).toBe(true);
  });

  it("hands the requester's repo key to the seed fetch and the provider", async () => {
    const seen: Array<string | undefined> = [];
    const { deps, created } = harness({
      fetchSeedMaterial: (_url, _dest, repoKey) => {
        seen.push(repoKey);
        return Promise.resolve(null);
      },
    });
    await makeControlPlaneCreateBox(deps)(
      { ...request, repoKey: 'github.com/acme/widgets' },
      'job-11',
    );
    expect(seen).toEqual(['github.com/acme/widgets']);
    expect(created[0]?.repoKey).toBe('github.com/acme/widgets');
  });

  it('hands the requesting PC to the provider as the box origin (sign-off of #426)', async () => {
    const { deps, created } = harness();
    const requester = { machineId: 'pc-a', label: 'laptop', folder: '/Users/a/widgets' };
    await makeControlPlaneCreateBox(deps)({ ...request, requester }, 'job-12');
    expect(created[0]?.requester).toEqual(requester);
  });

  it('hands the project folder and the warnings through (hub-checkpoints-plan)', async () => {
    const { deps, created } = harness({
      createBox: (opts) => {
        created.push(opts);
        return Promise.resolve({ id: 'box-1', warnings: ['w'] });
      },
    });
    const out = await makeControlPlaneCreateBox(deps)(
      { ...request, projectSubdir: 'packages/api' },
      'job-13',
    );
    expect(created[0]?.projectSubdir).toBe('packages/api');
    expect(out.warnings).toEqual(['w']);
  });

  it('cleans up the per-job clone even when the create throws', async () => {
    const { deps, cleaned } = harness({
      createBox: () => Promise.reject(new Error('provider exploded')),
    });
    await expect(makeControlPlaneCreateBox(deps)(request, 'job-10')).rejects.toThrow(
      'provider exploded',
    );
    expect(cleaned).toEqual(['/tmp/clone-job-10']);
  });
});

describe('cloneRepoWithLfs', () => {
  interface Call {
    args: string[];
    env?: Record<string, string>;
  }

  it('clones with LFS smudge skipped, fetches LFS over forced HTTPS, then scrubs the token', async () => {
    const calls: Call[] = [];
    const runGit = (args: string[], env?: Record<string, string>): Promise<void> => {
      calls.push({ args, env });
      return Promise.resolve();
    };
    await cloneRepoWithLfs(
      runGit,
      'https://x-access-token:tok@github.com/o/r.git',
      'https://github.com/o/r.git',
      '/tmp/d',
      'main',
    );
    // 1) clone --branch with GIT_LFS_SKIP_SMUDGE so an LFS repo never hard-fails.
    expect(calls[0]!.args).toEqual([
      'clone',
      '--branch',
      'main',
      'https://x-access-token:tok@github.com/o/r.git',
      '/tmp/d',
    ]);
    expect(calls[0]!.env?.GIT_LFS_SKIP_SMUDGE).toBe('1');
    // 2) `lfs pull` with lfs.url FORCED to the authed HTTPS endpoint (the embedded
    //    token authenticates + dodges any insteadOf SSH rewrite).
    expect(calls[1]!.args).toEqual([
      '-C',
      '/tmp/d',
      '-c',
      'lfs.url=https://x-access-token:tok@github.com/o/r.git/info/lfs',
      'lfs',
      'pull',
    ]);
    // 3) scrub the leased token → bare origin.
    expect(calls[2]!.args).toEqual([
      '-C',
      '/tmp/d',
      'remote',
      'set-url',
      'origin',
      'https://github.com/o/r.git',
    ]);
  });

  it('still scrubs the token when the LFS pull fails (pointers left in place)', async () => {
    const calls: Call[] = [];
    const logs: string[] = [];
    const runGit = (args: string[]): Promise<void> => {
      calls.push({ args });
      // Fail only the LFS pull (e.g. the control box can't auth the LFS transport).
      if (args.includes('lfs')) return Promise.reject(new Error('smudge error: ssh_askpass'));
      return Promise.resolve();
    };
    await cloneRepoWithLfs(runGit, 'authed', 'bare', '/tmp/d', undefined, (l) => logs.push(l));
    // clone (no --branch), lfs pull (failed), set-url still ran.
    expect(calls[0]!.args).toEqual(['clone', 'authed', '/tmp/d']);
    expect(calls[2]!.args).toEqual(['-C', '/tmp/d', 'remote', 'set-url', 'origin', 'bare']);
    expect(logs.join('\n')).toMatch(/pointers/i);
  });
});

describe('aliasCloneError', () => {
  it('leaves a plain failure alone', () => {
    expect(
      aliasCloneError({ repoUrl: 'https://github.com/acme/w.git' }, new Error('network down')),
    ).toBeNull();
  });

  it('does not blame the alias for a failure that is not about access', () => {
    expect(
      aliasCloneError(
        { repoUrl: 'git@github.com:acme/w.git', repoUrlAsWritten: 'git@github-second:acme/w.git' },
        new Error(
          'Command failed: git clone --branch nope x\nwarning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin',
        ),
      ),
    ).toBeNull();
    expect(
      aliasCloneError(
        { repoUrl: 'git@github.com:acme/w.git', repoUrlAsWritten: 'git@github-second:acme/w.git' },
        new Error('Command failed: git clone x\nfatal: unable to access: Connection timed out'),
      ),
    ).toBeNull();
  });

  it("shows git's own reason, with a credential in a URL masked", () => {
    const e = aliasCloneError(
      { repoUrl: 'git@github.com:acme/w.git', repoUrlAsWritten: 'git@github-second:acme/w.git' },
      new Error(
        "Command failed: git clone https://x-access-token:ghs_secret@github.com/acme/w x\nremote: Repository not found.\nfatal: repository 'https://x-access-token:ghs_secret@github.com/acme/w/' not found",
      ),
    );
    expect(e?.message).toContain('remote: Repository not found.');
    expect(e?.message).not.toContain('ghs_secret');
    expect(e?.cause).toBeInstanceOf(Error);
  });

  it('guesses an alias when the host does not resolve and the PC sent no expansion', () => {
    const e = aliasCloneError(
      { repoUrl: 'git@github-second:acme/w.git' },
      new Error(
        "fatal: unable to access 'https://github-second/acme/w/': Could not resolve host: github-second",
      ),
    );
    expect(e?.message).toMatch(/`github-second` does not resolve here/);
    expect(e?.message).toMatch(/--local/);
  });

  it('ignores an as-written form equal to the url', () => {
    const url = 'git@github.com:acme/w.git';
    expect(aliasCloneError({ repoUrl: url, repoUrlAsWritten: url }, new Error('x'))).toBeNull();
  });

  describe('on a hub with per-owner GitHub accounts', () => {
    const saved = process.env.AGENTBOX_GIT_ACCOUNTS_FILE;
    beforeEach(() => {
      process.env.AGENTBOX_GIT_ACCOUNTS_FILE = '/nonexistent/git-accounts.json';
    });
    afterEach(() => {
      if (saved === undefined) delete process.env.AGENTBOX_GIT_ACCOUNTS_FILE;
      else process.env.AGENTBOX_GIT_ACCOUNTS_FILE = saved;
    });

    it('names the owner and the git-account command on an access failure, next to --local', () => {
      const e = aliasCloneError(
        { repoUrl: 'https://github.com/acme/widgets.git' },
        new Error(
          "Command failed: git clone x\nfatal: repository 'https://github.com/acme/widgets.git/' not found",
        ),
      );
      expect(e?.message).toContain('repos of `acme`');
      expect(e?.message).toContain('agentbox hub git-account add --owner acme');
      expect(e?.message).toContain('agentbox create --local');
    });

    it('adds the command to the alias message too', () => {
      const e = aliasCloneError(
        { repoUrl: 'git@github.com:acme/w.git', repoUrlAsWritten: 'git@github-second:acme/w.git' },
        new Error('fatal: Authentication failed'),
      );
      expect(e?.message).toContain('github-second');
      expect(e?.message).toContain('git-account add --owner acme');
    });

    it('points at the existing account when the owner already has one', async () => {
      const { mkdtempSync, writeFileSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const file = join(mkdtempSync(join(tmpdir(), 'cw-')), 'git-accounts.json');
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          accounts: [
            {
              host: 'github.com',
              login: 'second-user',
              owners: ['acme'],
              token: 't',
              source: 'token',
              addedAt: 'x',
            },
          ],
        }),
      );
      process.env.AGENTBOX_GIT_ACCOUNTS_FILE = file;
      const e = aliasCloneError(
        { repoUrl: 'https://github.com/acme/secret.git' },
        new Error('fatal: repository not found'),
      );
      expect(e?.message).toContain("already use the hub's account @second-user");
      expect(e?.message).toContain('--owner acme --replace');
    });

    it('still leaves a network failure alone', () => {
      expect(
        aliasCloneError({ repoUrl: 'https://github.com/acme/w.git' }, new Error('network down')),
      ).toBeNull();
    });
  });
});
