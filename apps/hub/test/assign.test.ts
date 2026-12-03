import { describe, expect, it } from 'vitest';
import type { BoxRecord } from '@agentbox/core';
import type { BoxRegistration } from '@agentbox/relay';
import {
  assignSteps,
  createAssignBackend,
  registerAssignStep,
  type AssignDeps,
} from '../app/(boxes)/lib/assign';

const TENANT = { organizationId: 'org_default', teamId: null };

function world(over: Partial<AssignDeps> = {}) {
  const calls: string[] = [];
  let reg: BoxRegistration | undefined = {
    boxId: 'b1',
    token: 't',
    name: 'b1',
    registeredAt: '2026-01-01T00:00:00.000Z',
    ownerUserId: 'u-a',
  };
  let recordOwner: string | undefined = 'u-a';
  const record = { id: 'b1', name: 'b1' } as BoxRecord;
  const deps: AssignDeps = {
    getRegistration: async () => reg,
    putRegistration: async (r) => {
      calls.push(`registration:${r.ownerUserId ?? ''}`);
      reg = r;
    },
    getRecord: async () => ({ ...record, ownerUserId: recordOwner }),
    setRecordOwner: async (_id, u) => {
      calls.push(`record:${u}`);
      recordOwner = u;
    },
    recordAssigned: async (ctx) => void calls.push(`activity:${ctx.from}->${ctx.to} by ${ctx.by}`),
    notify: () => void calls.push('notify'),
    detachClients: async () => {
      calls.push('detach');
      return 1;
    },
    isMember: async (u) => ['u-a', 'u-b'].includes(u),
    ...over,
  };
  return { deps, calls, reg: () => reg, recordOwner: () => recordOwner };
}

describe('reassign', () => {
  it('runs every step in order and moves both copies of the owner', async () => {
    const w = world();
    const backend = createAssignBackend(w.deps);
    const res = await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    expect(res).toMatchObject({ ok: true, job: { from: 'u-a', to: 'u-b', by: 'u-b' } });
    await backend.settled('b1');
    expect(w.calls).toEqual([
      'registration:u-b',
      'record:u-b',
      'activity:u-a->u-b by u-b',
      'notify',
      'detach',
    ]);
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('done');
    expect(job.steps.map((s) => [s.name, s.ok])).toEqual([
      ['owner', true],
      ['activity', true],
      ['notify', true],
      ['detach', true],
    ]);
    expect(job.steps.at(-1)?.note).toBe('detached 1 terminal(s)');
    expect(w.reg()?.ownerUserId).toBe('u-b');
    expect(w.recordOwner()).toBe('u-b');
  });

  it('holds attach off while it runs, and refuses a second one', async () => {
    let release: (() => void) | undefined;
    let first = true;
    const w = world({
      detachClients: () => {
        if (!first) return Promise.resolve(0);
        first = false;
        return new Promise<number>((r) => (release = () => r(0)));
      },
    });
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', { userId: 'u-b' }, { userId: 'u-a', tenant: TENANT });
    await new Promise((r) => setTimeout(r, 0));
    expect(backend.boxReassigning('b1')).toBe(true);
    const again = await backend.assignBox('b1', {}, { userId: 'u-a', tenant: TENANT });
    expect(again).toMatchObject({ ok: false, code: 'reassigning' });
    release!();
    await backend.settled('b1');
    expect(backend.boxReassigning('b1')).toBe(false);
    // Twice in a row: the second one moves it back.
    const back = await backend.assignBox('b1', {}, { userId: 'u-a', tenant: TENANT });
    await backend.settled('b1');
    expect(back).toMatchObject({ ok: true, job: { from: 'u-b', to: 'u-a' } });
    expect(w.reg()?.ownerUserId).toBe('u-a');
  });

  it('refuses a non-member and a caller that names nobody', async () => {
    const backend = createAssignBackend(world().deps);
    expect(
      await backend.assignBox('b1', { userId: 'u-x' }, { userId: 'u-a', tenant: TENANT }),
    ).toMatchObject({ ok: false, code: 'invalid_request' });
    expect(await backend.assignBox('b1', {}, { userId: null, tenant: TENANT })).toMatchObject({
      ok: false,
      code: 'invalid_request',
    });
  });

  it('does nothing for the current owner', async () => {
    const w = world();
    const backend = createAssignBackend(w.deps);
    const res = await backend.assignBox('b1', {}, { userId: 'u-a', tenant: TENANT });
    expect(res).toMatchObject({ ok: true, job: { status: 'done' } });
    expect(w.calls).toEqual([]);
  });

  it('stops at a failed step and says which', async () => {
    const w = world({
      recordAssigned: async () => {
        throw new Error('ledger down');
      },
    });
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job).toMatchObject({ status: 'failed', error: 'activity: ledger down' });
    expect(w.calls).not.toContain('detach');
    expect(backend.boxReassigning('b1')).toBe(false);
  });

  it("finishes when the box is not running or its terminals can't be reached", async () => {
    for (const [detach, note] of [
      [async () => null, /not running/],
      [
        async () => {
          throw new Error('container is not running');
        },
        /could not reach/,
      ],
    ] as const) {
      const backend = createAssignBackend(world({ detachClients: detach }).deps);
      await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
      await backend.settled('b1');
      const job = backend.assignStatus('b1')!;
      expect(job.status).toBe('done');
      expect(job.steps.at(-1)?.note).toMatch(note);
    }
  });

  it('runs one of two reassigns sent at once', async () => {
    const backend = createAssignBackend(world().deps);
    const [a, b] = await Promise.all([
      backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT }),
      backend.assignBox('b1', {}, { userId: 'u-a', tenant: TENANT }),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ code: 'reassigning' });
    await backend.settled('b1');
  });

  it('tells an operator key to name the member', async () => {
    const backend = createAssignBackend(world().deps);
    const res = await backend.assignBox('b1', {}, { userId: null, tenant: TENANT });
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/not a person/) });
  });

  it('leaves the terminals of a box it only knows by registration', async () => {
    const w = world({ getRecord: async () => undefined });
    const backend = createAssignBackend(w.deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    const job = backend.assignStatus('b1')!;
    expect(job.status).toBe('done');
    expect(job.steps.at(-1)?.note).toMatch(/no record/);
    expect(w.calls).not.toContain('detach');
  });

  it("takes a later phase's step with one registration", async () => {
    const before = assignSteps().length;
    const seen: string[] = [];
    registerAssignStep({
      name: 'test-login',
      run: async (ctx) => {
        seen.push(`${ctx.from}->${ctx.to}`);
        return 'switched';
      },
    });
    expect(() => registerAssignStep({ name: 'test-login', run: async () => {} })).toThrow();
    const backend = createAssignBackend(world().deps);
    await backend.assignBox('b1', {}, { userId: 'u-b', tenant: TENANT });
    await backend.settled('b1');
    expect(assignSteps()).toHaveLength(before + 1);
    expect(seen).toEqual(['u-a->u-b']);
    expect(backend.assignStatus('b1')!.steps.at(-1)).toMatchObject({
      name: 'test-login',
      note: 'switched',
    });
  });
});
