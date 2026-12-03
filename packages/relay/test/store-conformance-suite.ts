import { beforeEach, describe, expect, it } from 'vitest';
import { ALL_ORGANIZATIONS, DEFAULT_TENANT_SCOPE, type TenantScope } from '@agentbox/core';
import type { Store } from '../src/store/store.js';
import type { BoxRegistration } from '../src/types.js';

/**
 * Behavioral conformance suite for the {@link Store} seam. Every backend
 * (MemoryStore, PostgresStore, RemoteStore) runs the SAME assertions so they
 * stay drop-in interchangeable. `setup` returns a fresh-state store before each
 * test (a new MemoryStore, or a truncated PostgresStore). Pure — no docker,
 * no network — unless the injected store reaches one (the Postgres run is
 * gated behind an opt-in env var).
 */
export function makeBox(
  boxId: string,
  token: string,
  over: Partial<BoxRegistration> = {},
): BoxRegistration {
  return {
    boxId,
    token,
    name: over.name ?? boxId,
    registeredAt: new Date().toISOString(),
    ...over,
  };
}

const OTHER_ORG: TenantScope = { organizationId: 'org_other', teamId: null };

export function runStoreConformance(name: string, setup: () => Promise<Store>): void {
  describe(`Store conformance: ${name}`, () => {
    let store: Store;
    beforeEach(async () => {
      store = await setup();
    });

    describe('boxes', () => {
      it('registers, gets, lists, and counts boxes', async () => {
        expect(await store.countBoxes()).toBe(0);
        await store.registerBox(makeBox('b1', 'tok-1'));
        await store.registerBox(makeBox('b2', 'tok-2'));
        expect(await store.countBoxes()).toBe(2);
        expect((await store.getBox('b1'))?.token).toBe('tok-1');
        expect(await store.getBox('missing')).toBeUndefined();
        const ids = (await store.listBoxes()).map((b) => b.boxId).sort();
        expect(ids).toEqual(['b1', 'b2']);
      });

      it('authenticates by token, rejecting empty/unknown tokens', async () => {
        await store.registerBox(makeBox('b1', 'secret'));
        expect((await store.authenticateBox('secret'))?.boxId).toBe('b1');
        expect(await store.authenticateBox('')).toBeNull();
        expect(await store.authenticateBox('nope')).toBeNull();
      });

      it('re-registering the same id overwrites', async () => {
        await store.registerBox(makeBox('b1', 'tok-1', { name: 'first' }));
        await store.registerBox(makeBox('b1', 'tok-1b', { name: 'second' }));
        expect(await store.countBoxes()).toBe(1);
        expect((await store.getBox('b1'))?.name).toBe('second');
        expect((await store.authenticateBox('tok-1b'))?.boxId).toBe('b1');
        expect(await store.authenticateBox('tok-1')).toBeNull();
      });

      it('forgets boxes idempotently', async () => {
        await store.registerBox(makeBox('b1', 'tok-1'));
        expect(await store.forgetBox('b1')).toBe(true);
        expect(await store.forgetBox('b1')).toBe(false);
        expect(await store.getBox('b1')).toBeUndefined();
      });

      it('round-trips optional registration fields', async () => {
        await store.registerBox(
          makeBox('b1', 'tok-1', {
            kind: 'cloud',
            backend: 'daytona',
            projectIndex: 3,
            worktrees: [
              { containerPath: '/workspace', hostMainRepo: '/repo', branch: 'agentbox/b1' },
            ],
            autoApproveHostActions: true,
          }),
        );
        const got = await store.getBox('b1');
        expect(got?.kind).toBe('cloud');
        expect(got?.backend).toBe('daytona');
        expect(got?.projectIndex).toBe(3);
        expect(got?.worktrees?.[0]?.branch).toBe('agentbox/b1');
        expect(got?.autoApproveHostActions).toBe(true);
      });
    });

    describe('events', () => {
      it('appends with monotonic ids + receivedAt, filters by since/box', async () => {
        expect(await store.countEvents()).toBe(0);
        const e1 = await store.appendEvent({ boxId: 'b1', type: 'a' });
        const e2 = await store.appendEvent({ boxId: 'b2', type: 'b' });
        const e3 = await store.appendEvent({ boxId: 'b1', type: 'c', payload: { n: 1 } });
        expect(e2.id).toBeGreaterThan(e1.id);
        expect(e3.id).toBeGreaterThan(e2.id);
        expect(typeof e1.receivedAt).toBe('string');
        expect(await store.countEvents()).toBe(3);

        const sinceE1 = await store.listEvents(e1.id);
        expect(sinceE1.map((e) => e.id)).toEqual([e2.id, e3.id]);

        const b1Only = await store.listEvents(0, 'b1');
        expect(b1Only.map((e) => e.type)).toEqual(['a', 'c']);
        expect(b1Only[1]?.payload).toEqual({ n: 1 });
      });
    });

    describe('status', () => {
      it('sets, gets, and deletes the latest snapshot per box', async () => {
        expect(await store.getStatus('b1')).toBeUndefined();
        await store.setStatus('b1', 'box-one', 1, { schema: 1, boxId: 'b1', phase: 'ready' });
        expect(await store.getStatus('b1')).toMatchObject({ phase: 'ready' });
        await store.setStatus('b1', 'box-one', 1, { schema: 1, boxId: 'b1', phase: 'busy' });
        expect(await store.getStatus('b1')).toMatchObject({ phase: 'busy' });
        await store.deleteStatus('b1');
        expect(await store.getStatus('b1')).toBeUndefined();
      });

      it('lists every box status in one call', async () => {
        expect(await store.listStatuses()).toEqual([]);
        await store.setStatus('b1', 'box-one', 1, { schema: 1, boxId: 'b1', phase: 'ready' });
        await store.setStatus('b2', 'box-two', 2, { schema: 1, boxId: 'b2', phase: 'busy' });
        const all = await store.listStatuses();
        const byBox = new Map(all.map((s) => [s.boxId, s.status]));
        expect(byBox.get('b1')).toMatchObject({ phase: 'ready' });
        expect(byBox.get('b2')).toMatchObject({ phase: 'busy' });
        await store.deleteStatus('b1');
        expect((await store.listStatuses()).map((s) => s.boxId)).toEqual(['b2']);
      });
    });

    describe('prompt mailbox', () => {
      const baseRow = (id: string) => ({
        id,
        boxId: 'b1',
        ev: { id, kind: 'confirm' as const, message: 'go?', context: { command: 'git push' } },
        method: 'git.lease-token',
        params: { path: '/workspace' },
        status: 'pending' as const,
        createdAt: new Date().toISOString(),
      });

      it('creates, lists pending, answers (idempotent), and caches a result', async () => {
        expect(await store.getPrompt('p1')).toBeNull();
        await store.createPrompt(baseRow('p1'));
        await store.createPrompt(baseRow('p2'));

        const pending = await store.listPendingPrompts('b1');
        expect(pending.map((p) => p.id).sort()).toEqual(['p1', 'p2']);
        expect((await store.getPrompt('p1'))?.ev.context?.command).toBe('git push');
        expect((await store.getPrompt('p1'))?.params).toEqual({ path: '/workspace' });

        // First answer transitions; a second is a no-op (idempotent).
        expect(await store.answerPrompt('p1', 'y')).toBe(true);
        expect(await store.answerPrompt('p1', 'n')).toBe(false);
        const p1 = await store.getPrompt('p1');
        expect(p1?.status).toBe('answered');
        expect(p1?.answer).toBe('y');

        // Answered prompts drop out of the pending list.
        expect((await store.listPendingPrompts('b1')).map((p) => p.id)).toEqual(['p2']);

        // Result caching round-trips.
        await store.setPromptResult('p1', { exitCode: 0, stdout: 'ok', stderr: '' });
        expect((await store.getPrompt('p1'))?.result).toEqual({
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
        });
      });

      it('records a cancelled denial', async () => {
        await store.createPrompt(baseRow('p3'));
        expect(await store.answerPrompt('p3', 'n', true)).toBe(true);
        const p3 = await store.getPrompt('p3');
        expect(p3?.answer).toBe('n');
        expect(p3?.cancelled).toBe(true);
      });
    });

    describe('create-job queue', () => {
      const job = (id: string) => ({
        id,
        status: 'queued' as const,
        request: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
        createdAt: new Date(Date.now() + Number(id.slice(1))).toISOString(),
      });

      it('enqueues, claims atomically (oldest first, once), and completes', async () => {
        if (
          !store.enqueueCreateJob ||
          !store.claimNextCreateJob ||
          !store.completeCreateJob ||
          !store.getCreateJob
        ) {
          return; // store without create-job support (e.g. RemoteStore)
        }
        await store.enqueueCreateJob(job('j1'));
        await store.enqueueCreateJob(job('j2'));

        const first = await store.claimNextCreateJob('w1');
        expect(first?.id).toBe('j1');
        expect(first?.status).toBe('running');
        expect(first?.claimedBy).toBe('w1');

        // The same job is not handed to a second claimer.
        const second = await store.claimNextCreateJob('w2');
        expect(second?.id).toBe('j2');

        // Queue now empty.
        expect(await store.claimNextCreateJob('w3')).toBeNull();

        await store.completeCreateJob('j1', 'done', { boxId: 'box-123' });
        const done = await store.getCreateJob('j1');
        expect(done?.status).toBe('done');
        expect(done?.result?.boxId).toBe('box-123');

        await store.completeCreateJob('j2', 'failed', { error: 'boom' });
        expect((await store.getCreateJob('j2'))?.status).toBe('failed');
      });

      it('lists jobs newest-first, filtered by status and capped by limit', async () => {
        if (!store.enqueueCreateJob || !store.listCreateJobs || !store.completeCreateJob) return;
        await store.enqueueCreateJob(job('j1'));
        await store.enqueueCreateJob(job('j2'));
        await store.enqueueCreateJob(job('j3'));

        // `job(id)` stamps createdAt from the numeric suffix, so j3 is newest.
        const all = await store.listCreateJobs();
        expect(all.map((j) => j.id)).toEqual(['j3', 'j2', 'j1']);

        expect((await store.listCreateJobs({ limit: 2 })).map((j) => j.id)).toEqual(['j3', 'j2']);

        await store.completeCreateJob('j1', 'done', { boxId: 'box-1' });
        const queued = await store.listCreateJobs({ status: ['queued'] });
        expect(queued.map((j) => j.id)).toEqual(['j3', 'j2']);
        const finished = await store.listCreateJobs({ status: ['done', 'failed'] });
        expect(finished.map((j) => j.id)).toEqual(['j1']);
        expect(finished[0]?.result?.boxId).toBe('box-1');
      });
    });

    describe('organizations', () => {
      it('a row written for one organization is invisible to another', async () => {
        await store.registerBox(makeBox('b1', 'tok-1'));
        await store.registerBox(makeBox('b2', 'tok-2'), OTHER_ORG);
        expect((await store.listBoxes()).map((b) => b.boxId)).toEqual(['b1']);
        expect((await store.listBoxes(OTHER_ORG)).map((b) => b.boxId)).toEqual(['b2']);
        expect((await store.listBoxes(ALL_ORGANIZATIONS)).map((b) => b.boxId).sort()).toEqual([
          'b1',
          'b2',
        ]);
        expect(await store.getBox('b2')).toBeUndefined();
        expect((await store.getBox('b2', OTHER_ORG))?.boxId).toBe('b2');
        expect(await store.authenticateBox('tok-2')).toBeNull();
        expect((await store.authenticateBox('tok-2', ALL_ORGANIZATIONS))?.boxId).toBe('b2');
        expect(await store.countBoxes()).toBe(1);
        expect(await store.countBoxes(ALL_ORGANIZATIONS)).toBe(2);
        // A forget of another organization's box is a no-op.
        expect(await store.forgetBox('b2')).toBe(false);
        expect(await store.forgetBox('b2', OTHER_ORG)).toBe(true);
      });

      it('a re-registration keeps the box in its organization', async () => {
        await store.registerBox(makeBox('b1', 'tok-1'), OTHER_ORG);
        await store.registerBox(makeBox('b1', 'tok-1b'));
        expect(await store.getBox('b1')).toBeUndefined();
        expect((await store.getBox('b1', OTHER_ORG))?.token).toBe('tok-1b');
      });

      it('names the organization a box is registered under', async () => {
        await store.registerBox(makeBox('b1', 'tok-1'));
        await store.registerBox(makeBox('b2', 'tok-2'), OTHER_ORG);
        expect(await store.boxTenant?.('b1')).toEqual(DEFAULT_TENANT_SCOPE);
        expect(await store.boxTenant?.('b2')).toEqual(OTHER_ORG);
        expect(await store.boxTenant?.('missing')).toBeUndefined();
      });

      it('scopes events and statuses', async () => {
        await store.appendEvent({ boxId: 'b1', type: 'a' });
        await store.appendEvent({ boxId: 'b2', type: 'b' }, OTHER_ORG);
        expect((await store.listEvents(0)).map((e) => e.type)).toEqual(['a']);
        expect((await store.listEvents(0, undefined, OTHER_ORG)).map((e) => e.type)).toEqual(['b']);
        expect((await store.listEvents(0, 'b2', ALL_ORGANIZATIONS)).map((e) => e.type)).toEqual([
          'b',
        ]);
        expect(await store.countEvents(ALL_ORGANIZATIONS)).toBe(2);

        const snap = { ts: new Date().toISOString(), agents: {} } as never;
        await store.setStatus('b2', 'b2', undefined, snap, OTHER_ORG);
        expect(await store.getStatus('b2')).toBeUndefined();
        expect(await store.listStatuses()).toEqual([]);
        expect((await store.listStatuses(OTHER_ORG)).map((s) => s.boxId)).toEqual(['b2']);
        await store.deleteStatus('b2');
        expect(await store.getStatus('b2', OTHER_ORG)).toBeDefined();
        await store.deleteStatus('b2', OTHER_ORG);
        expect(await store.getStatus('b2', OTHER_ORG)).toBeUndefined();
      });

      it('scopes the prompt mailbox', async () => {
        const row = {
          id: 'p1',
          boxId: 'b1',
          ev: { id: 'p1', message: 'push?' },
          method: 'git.push',
          params: {},
          status: 'pending' as const,
          createdAt: new Date().toISOString(),
        } as never;
        await store.createPrompt(row, OTHER_ORG);
        expect(await store.getPrompt('p1')).toBeNull();
        expect(await store.listPendingPrompts('b1')).toEqual([]);
        expect(await store.answerPrompt('p1', 'y')).toBe(false);
        expect(await store.answerPrompt('p1', 'y', undefined, OTHER_ORG)).toBe(true);
        expect((await store.getPrompt('p1', OTHER_ORG))?.answer).toBe('y');
      });

      it('scopes the create queue; the worker claims across organizations', async () => {
        if (!store.enqueueCreateJob || !store.claimNextCreateJob || !store.completeCreateJob)
          return;
        const job = {
          id: 'jx',
          status: 'queued' as const,
          request: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
          createdAt: new Date().toISOString(),
        };
        await store.enqueueCreateJob(job, OTHER_ORG);
        expect(await store.getCreateJob?.('jx')).toBeNull();
        expect(await store.listCreateJobs?.()).toEqual([]);
        expect(await store.claimNextCreateJob('w', DEFAULT_TENANT_SCOPE)).toBeNull();
        const claimed = await store.claimNextCreateJob('w', ALL_ORGANIZATIONS);
        expect(claimed?.id).toBe('jx');
        // The worker registers the box where the job was asked for.
        expect(claimed?.tenant).toEqual(OTHER_ORG);
        await store.completeCreateJob('jx', 'done', { boxId: 'b' }, ALL_ORGANIZATIONS);
        expect((await store.getCreateJob?.('jx', OTHER_ORG))?.status).toBe('done');
      });
    });

    describe('owners', () => {
      it("keeps a box registration's owner and creator", async () => {
        await store.registerBox(
          makeBox('b1', 't1', { ownerUserId: 'u-a', createdByUserId: 'u-b' }),
        );
        const reg = await store.getBox('b1');
        expect(reg?.ownerUserId).toBe('u-a');
        expect(reg?.createdByUserId).toBe('u-b');
        expect((await store.listBoxes())[0]?.ownerUserId).toBe('u-a');
      });

      it("keeps a create job's owner and creator through a claim", async () => {
        if (!store.enqueueCreateJob || !store.claimNextCreateJob || !store.getCreateJob) return;
        await store.enqueueCreateJob({
          id: 'jo',
          status: 'queued',
          request: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
          createdAt: new Date().toISOString(),
          ownerUserId: 'u-a',
          createdByUserId: 'u-b',
        });
        const got = await store.getCreateJob('jo');
        expect(got?.ownerUserId).toBe('u-a');
        expect(got?.createdByUserId).toBe('u-b');
        const claimed = await store.claimNextCreateJob('w', ALL_ORGANIZATIONS);
        expect(claimed?.ownerUserId).toBe('u-a');
      });

      it("keeps a create job's trigger, which the worker registers the box with", async () => {
        if (!store.enqueueCreateJob || !store.claimNextCreateJob) return;
        await store.enqueueCreateJob({
          id: 'jt',
          status: 'queued',
          request: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
          createdAt: new Date().toISOString(),
          ownerUserId: 'u-a',
          createdByUserId: 'u-a',
          triggeredByUserId: 'u-b',
        });
        const claimed = await store.claimNextCreateJob('w', ALL_ORGANIZATIONS);
        expect(claimed?.triggeredByUserId).toBe('u-b');
        await store.registerBox(
          makeBox('bt', 't1', { ownerUserId: 'u-a', triggeredByUserId: 'u-b' }),
        );
        expect((await store.getBox('bt'))?.triggeredByUserId).toBe('u-b');
      });

      it("keeps a prompt's owner", async () => {
        await store.createPrompt({
          id: 'po',
          boxId: 'b1',
          ev: { id: 'po', kind: 'confirm', message: 'go?' },
          method: 'git.push',
          params: {},
          status: 'pending',
          createdAt: new Date().toISOString(),
          ownerUserId: 'u-a',
        });
        expect((await store.getPrompt('po'))?.ownerUserId).toBe('u-a');
      });

      it('gives every unowned row to one user, and leaves owned ones alone', async () => {
        if (!store.assignUnowned) return;
        await store.registerBox(makeBox('mine', 't1', { ownerUserId: 'u-b' }));
        await store.registerBox(makeBox('old', 't2'));
        await store.registerBox(makeBox('other-org', 't3'), OTHER_ORG);
        await store.enqueueCreateJob?.({
          id: 'j-old',
          status: 'queued',
          request: { repoUrl: 'https://github.com/acme/widgets.git', provider: 'e2b' },
          createdAt: new Date().toISOString(),
        });
        const done = await store.assignUnowned('u-first');
        expect(done.boxes).toBe(2);
        expect((await store.getBox('mine'))?.ownerUserId).toBe('u-b');
        expect((await store.getBox('old'))?.ownerUserId).toBe('u-first');
        expect((await store.getBox('other-org', OTHER_ORG))?.ownerUserId).toBe('u-first');
        // The token still authenticates the box after the rewrite.
        expect((await store.authenticateBox('t2'))?.ownerUserId).toBe('u-first');
        if (store.getCreateJob) {
          expect((await store.getCreateJob('j-old'))?.ownerUserId).toBe('u-first');
        }
        expect((await store.assignUnowned('u-other')).boxes).toBe(0);
      });
    });
  });
}
