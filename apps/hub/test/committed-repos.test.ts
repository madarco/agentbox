// A repo's committed `repos:` on a hub create (multi-repo plan §4.1): the
// checks on its URLs, which ones count as already known, and the approval the
// worker raises for the rest, which only the job's organization sees.
import { describe, expect, it } from 'vitest';
import { ALL_ORGANIZATIONS, DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import { MemoryStore, PendingPrompts, type RelayServerHandle } from '@agentbox/relay';
import { checkCommittedRepos, isKnownRepo } from '../app/(projects)/lib/committed-repos';
import { answerApproval, listApprovals } from '../app/(approvals)/lib/approvals';
import { askRepoApproval, parkingDrainer } from '../lib/hub-worker';

const API = 'https://github.com/acme/api.git';
const OTHER: TenantScope = { organizationId: 'org_other', teamId: null };

describe('checkCommittedRepos', () => {
  const none = () => false;

  it('takes network URLs at new folders', () => {
    const r = checkCommittedRepos(
      [
        { url: 'git@github.com:acme/web.git', path: 'web', base: 'develop' },
        { url: 'https://github.com/acme/docs', path: 'docs' },
      ],
      API,
      none,
    );
    expect(r).toEqual({
      ok: true,
      value: [
        { url: 'git@github.com:acme/web.git', path: 'web', base: 'develop' },
        { url: 'https://github.com/acme/docs', path: 'docs' },
      ],
    });
  });

  it.each([
    ['/srv/git/web.git', /not a network URL/],
    ['file:///srv/git/web.git', /not a network URL/],
    ['ext::sh -c x', /not a network URL/],
    ['https://user:pw@github.com/acme/web.git', /credentials/],
    ['git@github.com:acme/api.git', /is the repo itself/],
  ])('refuses %s', (url, why) => {
    const r = checkCommittedRepos([{ url, path: 'web' }], API, none);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).toMatch(why);
  });

  it('refuses a primary entry, a repeated repo and a folder the clone has', () => {
    const web = 'https://github.com/acme/web.git';
    expect(checkCommittedRepos([{ url: web, path: 'web', primary: true }], API, none).ok).toBe(
      false,
    );
    expect(
      checkCommittedRepos(
        [
          { url: web, path: 'a' },
          { url: 'git@github.com:acme/web.git', path: 'b' },
        ],
        API,
        none,
      ).ok,
    ).toBe(false);
    const r = checkCommittedRepos([{ url: web, path: 'src' }], API, (p) => p === 'src');
    expect(r.ok ? '' : r.error).toMatch(/already a path of the repo/);
  });
});

describe('isKnownRepo', () => {
  const sources = {
    projects: () => Promise.resolve([{ repos: [{ url: 'git@github.com:acme/web.git' }] }]),
    boxes: () =>
      Promise.resolve([
        { originUrl: 'https://github.com/acme/api' },
        { worktrees: [{ originUrl: 'https://github.com/acme/lib.git' }] },
      ]),
  };

  it("matches a project's repo, a box's origin or one of its repos, in any spelling", async () => {
    expect(await isKnownRepo('https://github.com/acme/web', sources)).toBe(true);
    expect(await isKnownRepo('git@github.com:acme/api.git', sources)).toBe(true);
    expect(await isKnownRepo('git@github.com:acme/lib', sources)).toBe(true);
    expect(await isKnownRepo('https://github.com/evil/web.git', sources)).toBe(false);
  });
});

describe('the approval a create job raises', () => {
  function hub() {
    const prompts = new PendingPrompts();
    const handle = {
      prompts,
      store: new MemoryStore(),
      subscribers: { broadcast: () => {} },
    } as unknown as RelayServerHandle;
    return { prompts, handle };
  }

  it("is keyed by the job, names every URL, and only the job's organization sees it", async () => {
    const { prompts, handle } = hub();
    const lines: string[] = [];
    const answer = askRepoApproval(prompts, {
      jobId: 'job-1',
      repoUrl: API,
      urls: ['https://github.com/x/a', 'https://github.com/x/b'],
      organizationId: OTHER.organizationId,
      log: (l) => lines.push(l),
    });
    const mine = await listApprovals(handle, DEFAULT_TENANT_SCOPE);
    expect(mine).toEqual([]);
    const theirs = await listApprovals(handle, OTHER);
    expect(theirs).toHaveLength(1);
    expect(theirs[0]).toMatchObject({ boxId: 'job-1', kind: 'confirm', defaultAnswer: 'n' });
    expect(theirs[0]?.detail).toBe('repos: https://github.com/x/a, https://github.com/x/b');
    expect(lines.join('\n')).toContain(theirs[0]!.id);
    // Another organization cannot answer it.
    expect(
      (await answerApproval(handle, theirs[0]!.id, 'y', false, false, DEFAULT_TENANT_SCOPE)).ok,
    ).toBe(false);
    expect((await answerApproval(handle, theirs[0]!.id, 'y', false, false, OTHER)).ok).toBe(true);
    expect(await answer).toBe(true);
  });

  it('a no is a no, and an unanswered one expires as denied', async () => {
    const { prompts, handle } = hub();
    const denied = askRepoApproval(prompts, {
      jobId: 'job-2',
      repoUrl: API,
      urls: ['https://github.com/x/a'],
      log: () => {},
    });
    const [p] = await listApprovals(handle, DEFAULT_TENANT_SCOPE);
    await answerApproval(handle, p!.id, 'n');
    expect(await denied).toBe(false);

    const lines: string[] = [];
    const expired = askRepoApproval(prompts, {
      jobId: 'job-3',
      repoUrl: API,
      urls: ['https://github.com/x/a'],
      timeoutMs: 10,
      log: (l) => lines.push(l),
    });
    expect(await expired).toBe(false);
    expect(lines.some((l) => l.endsWith('expired'))).toBe(true);
    expect(prompts.size()).toBe(0);
  });
});

describe('a job waiting for an approval does not hold the queue', () => {
  it('parks it and runs the next job; it finishes once answered', async () => {
    const store = new MemoryStore();
    const job = (id: string) => ({
      id,
      status: 'queued' as const,
      request: { repoUrl: API, provider: 'hetzner' },
      createdAt: new Date().toISOString(),
    });
    await store.enqueueCreateJob(job('j1'));
    await store.enqueueCreateJob(job('j2'));
    const drainer = parkingDrainer(store, 'w', () => {});
    let answer!: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const order: string[] = [];
    const createBox = async (_req: unknown, jobId: string) => {
      if (jobId === 'j1') {
        drainer.onApprovalWait();
        await answered;
      }
      order.push(jobId);
      return { boxId: `box-${jobId}` };
    };
    expect(await drainer.drain(createBox)).toBe(2);
    // j2 ran while j1 waited.
    expect(order).toEqual(['j2']);
    expect((await store.getCreateJob('j1', ALL_ORGANIZATIONS))?.status).toBe('running');
    answer();
    await Promise.all([...drainer.parked]);
    expect(order).toEqual(['j2', 'j1']);
    expect((await store.getCreateJob('j1', ALL_ORGANIZATIONS))?.status).toBe('done');
  });
});
