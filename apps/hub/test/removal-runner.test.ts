// The removal runner on its own (fake steps, an in-memory store): what happens
// to a run in flight when the person is invited back, and to a job whose first
// save fails.
import { describe, expect, it } from 'vitest';
import type { Provider, BoxRecord } from '@agentbox/core';
import {
  createRemovalBackend,
  removalRefusal,
  type RemovalRecord,
  type RemovalStepDef,
  type RemovalStore,
  type RemovalTarget,
} from '../app/(iam)/lib/removal';
import { accessOnly } from '../app/(iam)/lib/removal-routes';
import { clearBoxLogin } from '../app/(boxes)/lib/box-login';

function memoryStore(opts: { failWrite?: (n: number) => boolean } = {}): RemovalStore & {
  files: Map<string, RemovalRecord>;
} {
  const files = new Map<string, RemovalRecord>();
  let writes = 0;
  const clone = (r: RemovalRecord) => JSON.parse(JSON.stringify(r)) as RemovalRecord;
  return {
    files,
    read: async (id) => (files.has(id) ? clone(files.get(id)!) : null),
    list: async () => [...files.values()].map(clone),
    write: async (r) => {
      writes++;
      if (opts.failWrite?.(writes)) throw new Error('disk full');
      files.set(r.target.userId, clone(r));
    },
    remove: async (id) => void files.delete(id),
  };
}

const target: RemovalTarget = {
  userId: 'u_b',
  memberId: 'm1',
  organizationId: 'org',
  name: 'bob',
  email: 'b@example.com',
  firstOwnerId: 'u_a',
};

const step = (name: string, order: number, run: RemovalStepDef['run']): RemovalStepDef => ({
  name,
  title: name,
  order,
  plan: async () => [{ id: `${name}:1`, label: name }],
  run,
});

describe('the removal runner', () => {
  it('a run in flight stops when the person is invited back, and never writes over it', async () => {
    const store = memoryStore();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ran: string[] = [];
    const steps = [
      step('access', 10, async () => void ran.push('access')),
      step('slow', 20, async () => {
        ran.push('slow');
        await gate;
      }),
      step('boxes', 50, async () => void ran.push('boxes')),
    ];
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    await b.start(target, { self: false });
    await new Promise((r) => setTimeout(r, 10));
    await b.supersede('u_b');
    release();
    await b.settled('u_b');
    expect(ran).toEqual(['access', 'slow']);
    expect(store.files.get('u_b')).toMatchObject({ status: 'done', superseded: true });
    // The sweep leaves a closed job alone.
    await b.sweep();
    await b.settled('u_b');
    expect(ran).toEqual(['access', 'slow']);
  });

  it('is on disk before the first step, so a failed save leaves a job the sweep finishes', async () => {
    // The first write (the record) works; the next (after the access item) fails.
    let failing = true;
    const store = memoryStore({ failWrite: (n) => failing && n === 2 });
    const ran: string[] = [];
    const steps = [
      step('access', 10, async () => void ran.push('access')),
      step('boxes', 50, async () => void ran.push('boxes')),
    ];
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    await expect(b.start(target, { self: false })).rejects.toThrow('disk full');
    expect(store.files.get('u_b')?.status).toBe('running');
    failing = false;
    await b.sweep();
    await b.settled('u_b');
    expect(store.files.get('u_b')?.status).toBe('done');
    expect(ran).toEqual(['access', 'access', 'boxes']);
  });

  it('a refusal of the access step keeps nothing', async () => {
    const store = memoryStore();
    const steps = [
      step('access', 10, async () => {
        throw removalRefusal("The organization's last owner can't be removed.");
      }),
    ];
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    await expect(b.start(target, { self: false })).rejects.toThrow(/last owner/);
    expect(store.files.size).toBe(0);
  });

  it('a stray running job whose access step is refused ends there, whoever resumes it', async () => {
    const store = memoryStore();
    const ran: string[] = [];
    const steps = [
      step('access', 10, async () => {
        throw removalRefusal("The organization's last owner can't be removed.");
      }),
      step('subscriptions', 20, async () => void ran.push('subscriptions')),
    ];
    // What a hub that stopped between saving the job and its first step leaves.
    await store.write({
      target,
      self: false,
      status: 'running',
      startedAt: 't0',
      updatedAt: 't0',
      keysAtStart: null,
      steps: [
        {
          name: 'access',
          title: 'access',
          status: 'pending',
          items: [{ id: 'access:1', label: '', status: 'pending' }],
        },
        {
          name: 'subscriptions',
          title: 's',
          status: 'pending',
          items: [{ id: 'subscriptions:1', label: '', status: 'pending' }],
        },
      ],
    });
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    await b.sweep();
    await b.settled('u_b');
    expect(ran).toEqual([]);
    expect(store.files.size).toBe(0);
  });

  it('later steps wait while the access step has something left', async () => {
    const store = memoryStore();
    const ran: string[] = [];
    let left = true;
    const steps = [
      step('access', 10, async () => (left ? { retry: 'sessions not ended yet' } : undefined)),
      step('subscriptions', 20, async () => void ran.push('subscriptions')),
    ];
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    await b.start(target, { self: false });
    await b.settled('u_b');
    expect(ran).toEqual([]);
    expect(store.files.get('u_b')?.status).toBe('retry');
    left = false;
    await b.sweep();
    await b.settled('u_b');
    expect(ran).toEqual(['subscriptions']);
  });

  it('a transient error in the access step is a retry, never the end of the job', async () => {
    const store = memoryStore();
    const ran: string[] = [];
    let busy = true;
    const steps = [
      step('access', 10, async () => {
        if (busy) throw new Error('SQLITE_BUSY: database is locked');
      }),
      step('subscriptions', 20, async () => void ran.push('subscriptions')),
    ];
    const b = createRemovalBackend({ store, keysFingerprint: () => null, steps: () => steps });
    const started = await b.start(target, { self: false });
    expect(started.steps[0]).toMatchObject({ status: 'retry' });
    await b.settled('u_b');
    expect(store.files.get('u_b')?.status).toBe('retry');
    expect(ran).toEqual([]);
    // The same on a sweep: still kept.
    await b.sweep();
    await b.settled('u_b');
    expect(store.files.has('u_b')).toBe(true);
    busy = false;
    await b.sweep();
    await b.settled('u_b');
    expect(ran).toEqual(['subscriptions']);
    expect(store.files.get('u_b')?.status).toBe('done');
  });

  it('with no backend, an access step that did not finish is an error, not ok', async () => {
    const half: RemovalStepDef = {
      name: 'access',
      title: 'Access',
      order: 10,
      plan: async () => [],
      run: async () => ({ retry: 'could not cancel the invitations' }),
    };
    await expect(accessOnly({} as never, target, half)).rejects.toThrow(/not all of it finished/);
  });
});

describe('clearing a login in a paused docker box', () => {
  it('deletes the file in the box too when it has no file of its own, then pauses it again', async () => {
    const calls: string[] = [];
    const provider = {
      probeState: async () => 'paused',
      resume: async () => void calls.push('resume'),
      pause: async () => void calls.push('pause'),
      exec: async (_b: BoxRecord, argv: string[]) => {
        calls.push(`exec ${argv.at(-1)!}`);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    } as unknown as Provider;
    const box = { id: 'b1', name: 'b1', provider: 'docker' } as unknown as BoxRecord;
    const r = await clearBoxLogin(provider, box, 'codex', {
      stopSession: async () => void calls.push('stop-session'),
    });
    expect(r).toBe('cleared');
    expect(calls[0]).toBe('resume');
    expect(calls[1]).toMatch(/^exec rm -f '.*auth\.json'$/);
    expect(calls.slice(2)).toEqual(['stop-session', 'pause']);
  });
});
